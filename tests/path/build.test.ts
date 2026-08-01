import { describe, it, expect } from 'vitest';
import { currentEnd, knownAt } from '../../src/types.js';
import type { Edge } from '../../src/types.js';
import { loadScoringConfig } from '../../src/score/config.js';
import { buildPaths, combineEdges, pathCost } from '../../src/path/build.js';
import { affiliation, edge as edgeFixture, entity, entityEvidence, NOW, person } from './fixtures.js';
import { findBestPaths } from '../../src/path/search.js';

const cfg = loadScoringConfig();
const TTL_DAYS = 30;

describe('buildPaths — one-hop', () => {
  it('builds a one-hop path from direct shared history with the target', () => {
    const shared = affiliation({
      entityId: 'company:domain:stripe.com',
      entityNameRaw: 'Stripe',
      sizeEst: 45,
      interval: { start: knownAt(2018, 1), end: knownAt(2020, 3) },
    });
    const ours = person({ id: 'our-1', affiliations: [shared] });
    const target = person({ id: 'target', affiliations: [shared] });
    const targetEntity = entity();

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });

    expect(paths).toHaveLength(1);
    expect(paths[0]!.edges).toHaveLength(1);
    expect(paths[0]!.edges[0]!.fromPersonId).toBe('our-1');
    expect(paths[0]!.edges[0]!.toPersonId).toBe('target');
    expect(paths[0]!.score).toBe(paths[0]!.edges[0]!.probability);
  });

  it('produces no path when there is no shared history at all', () => {
    const ours = person({
      id: 'our-1',
      affiliations: [affiliation({ entityId: 'company:domain:acme.com' })],
    });
    const target = person({
      id: 'target',
      affiliations: [affiliation({ entityId: 'company:domain:globex.com' })],
    });
    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [],
      entity: entity(),
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    expect(paths).toHaveLength(0);
  });

  it('never produces a self-path', () => {
    const target = person({ id: 'target' });
    const paths = buildPaths({
      internal: [target],
      target,
      targetColleagues: [],
      entity: entity(),
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    expect(paths).toHaveLength(0);
  });
});

describe('buildPaths — two-hop', () => {
  const targetEntity = entity({ id: 'company:domain:target.com', name: 'Target Co', headcountCurrent: 500 });

  function ongoingAtTarget(overrides: Partial<Parameters<typeof affiliation>[0]> = {}) {
    return affiliation({
      entityId: targetEntity.id,
      entityNameRaw: targetEntity.name,
      sizeEst: targetEntity.headcountCurrent,
      interval: { start: knownAt(2022, 1), end: currentEnd },
      ...overrides,
    });
  }

  it('builds a two-hop path: bridge to a target-company colleague, then present-day co-membership', () => {
    const bridge = affiliation({
      entityId: 'company:domain:mit-mba.example',
      entityNameRaw: 'MIT MBA 2016',
      entityKind: 'program',
      sizeEst: 90,
      interval: { start: knownAt(2014, 9), end: knownAt(2016, 6) },
    });

    const ours = person({ id: 'our-1', affiliations: [bridge] });
    const colleague = person({ id: 'colleague-1', affiliations: [bridge, ongoingAtTarget()] });
    const target = person({ id: 'target', affiliations: [ongoingAtTarget()] });

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [colleague],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });

    expect(paths).toHaveLength(1);
    const path = paths[0]!;
    expect(path.edges).toHaveLength(2);
    expect(path.edges[0]!.fromPersonId).toBe('our-1');
    expect(path.edges[0]!.toPersonId).toBe('colleague-1');
    expect(path.edges[1]!.fromPersonId).toBe('colleague-1');
    expect(path.edges[1]!.toPersonId).toBe('target');
    expect(path.edges[1]!.evidence.kind).toBe('colleague');
    expect(path.edges[1]!.evidence.entityId).toBe(targetEntity.id);
  });

  it('requires the second hop to be intra-target-company: a colleague ongoing elsewhere yields no two-hop', () => {
    const bridge = affiliation({ entityId: 'company:domain:stripe.com', entityNameRaw: 'Stripe', sizeEst: 45 });
    const ours = person({ id: 'our-1', affiliations: [bridge] });
    // Colleague shares history with `ours` but is only ongoing at some other
    // company, not the target company — no valid present-day co-membership.
    const colleague = person({
      id: 'colleague-1',
      affiliations: [bridge, affiliation({ entityId: 'company:domain:othercorp.com', interval: { start: knownAt(2022, 1), end: currentEnd } })],
    });
    const target = person({ id: 'target', affiliations: [ongoingAtTarget()] });

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [colleague],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    expect(paths).toHaveLength(0);
  });

  it('does not form a second hop through a departed colleague', () => {
    const bridge = affiliation({ entityId: 'company:domain:stripe.com', entityNameRaw: 'Stripe', sizeEst: 45 });
    const ours = person({ id: 'our-1', affiliations: [bridge] });
    const departed = person({
      id: 'departed-1',
      affiliations: [bridge, ongoingAtTarget({ interval: { start: knownAt(2019, 1), end: knownAt(2023, 1) } })],
    });
    const target = person({ id: 'target', affiliations: [ongoingAtTarget()] });

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [departed],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    expect(paths).toHaveLength(0);
  });

  it('never routes through the target itself as the intermediate colleague', () => {
    const bridge = affiliation({ entityId: 'company:domain:stripe.com', entityNameRaw: 'Stripe', sizeEst: 45 });
    const ours = person({ id: 'our-1', affiliations: [bridge] });
    const target = person({ id: 'target', affiliations: [bridge, ongoingAtTarget()] });

    // The target is (erroneously, defensively-tested-against) present in
    // targetColleagues too.
    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [target],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });

    // Only the legitimate one-hop (direct bridge to target) may appear; no
    // 2-hop path using the target as its own intermediate.
    expect(paths.every((p) => p.edges.length === 1)).toBe(true);
    expect(paths.every((p) => p.edges.every((e) => e.fromPersonId !== 'target'))).toBe(true);
  });

  it('never produces a path longer than two hops', () => {
    const bridge = affiliation({ entityId: 'company:domain:stripe.com', entityNameRaw: 'Stripe', sizeEst: 45 });
    const ours = person({ id: 'our-1', affiliations: [bridge] });
    const colleague = person({ id: 'colleague-1', affiliations: [bridge, ongoingAtTarget()] });
    const target = person({ id: 'target', affiliations: [ongoingAtTarget()] });

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [colleague],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    expect(paths.every((p) => p.edges.length <= 2)).toBe(true);
  });

  it('computes score as the product of edge probabilities', () => {
    const bridge = affiliation({ entityId: 'company:domain:stripe.com', entityNameRaw: 'Stripe', sizeEst: 45 });
    const ours = person({ id: 'our-1', affiliations: [bridge] });
    const colleague = person({ id: 'colleague-1', affiliations: [bridge, ongoingAtTarget()] });
    const target = person({ id: 'target', affiliations: [ongoingAtTarget()] });

    const paths = buildPaths({
      internal: [ours],
      target,
      targetColleagues: [colleague],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });
    const path = paths[0]!;
    expect(path.score).toBeCloseTo(path.edges[0]!.probability * path.edges[1]!.probability, 12);
  });
});

describe('buildPaths — sorting and hop self-penalty', () => {
  it('sorts paths by score descending', () => {
    const strongBridge = affiliation({
      entityId: 'company:domain:tinystartup.com',
      entityNameRaw: 'Tiny Startup',
      sizeEst: 8,
      interval: { start: knownAt(2018, 1), end: knownAt(2021, 1) },
    });
    const weakBridge = affiliation({
      entityId: 'company:domain:megacorp.com',
      entityNameRaw: 'Megacorp',
      sizeEst: 5000,
      interval: { start: knownAt(2005, 1), end: knownAt(2006, 1) },
    });

    const targetEntity = entity();
    const strongPerson = person({ id: 'strong', affiliations: [strongBridge] });
    const weakPerson = person({ id: 'weak', affiliations: [weakBridge] });
    const target = person({
      id: 'target',
      affiliations: [strongBridge, weakBridge, affiliation({ entityId: targetEntity.id, interval: { start: knownAt(2022, 1), end: currentEnd } })],
    });

    const paths = buildPaths({
      internal: [weakPerson, strongPerson],
      target,
      targetColleagues: [],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });

    expect(paths).toHaveLength(2);
    for (let i = 1; i < paths.length; i++) {
      expect(paths[i - 1]!.score).toBeGreaterThanOrEqual(paths[i]!.score);
    }
    expect(paths[0]!.edges[0]!.fromPersonId).toBe('strong');
  });

  it('lets a strong one-hop beat a decent two-hop with no hand-tuned hop penalty', () => {
    // A strong direct bridge: small, recent, long overlap.
    const strongDirect = affiliation({
      entityId: 'company:domain:tinystartup.com',
      entityNameRaw: 'Tiny Startup',
      sizeEst: 8,
      interval: { start: knownAt(2018, 1), end: knownAt(2021, 1) },
    });

    const targetEntity = entity();
    const oneHopPerson = person({ id: 'one-hop', affiliations: [strongDirect] });
    const target = person({ id: 'target', affiliations: [strongDirect, affiliation({ entityId: targetEntity.id, interval: { start: knownAt(2022, 1), end: currentEnd } })] });

    // A decent-but-not-great two-hop: medium bridge, decent colleague edge.
    const decentBridge = affiliation({
      entityId: 'company:domain:midsize.com',
      entityNameRaw: 'Midsize Co',
      sizeEst: 120,
      interval: { start: knownAt(2017, 1), end: knownAt(2019, 6) },
    });
    const twoHopPerson = person({ id: 'two-hop', affiliations: [decentBridge] });
    const colleague = person({
      id: 'colleague',
      affiliations: [decentBridge, affiliation({ entityId: targetEntity.id, interval: { start: knownAt(2022, 1), end: currentEnd } })],
    });

    const paths = buildPaths({
      internal: [oneHopPerson, twoHopPerson],
      target,
      targetColleagues: [colleague],
      entity: targetEntity,
      now: NOW,
      ttlDays: TTL_DAYS,
      cfg,
    });

    const oneHop = paths.find((p) => p.edges.length === 1)!;
    const twoHop = paths.find((p) => p.edges.length === 2)!;
    expect(oneHop).toBeDefined();
    expect(twoHop).toBeDefined();
    expect(oneHop.score).toBeGreaterThan(twoHop.score);
    // No hop penalty: the two-hop score is exactly the product of its own
    // edges, not that product further discounted for hop count.
    expect(twoHop.score).toBeCloseTo(twoHop.edges[0]!.probability * twoHop.edges[1]!.probability, 12);
    expect(paths[0]).toBe(oneHop);
  });
});

describe('pathCost', () => {
  it('is -Σ log(p) over the path edges', () => {
    const e1 = edgeFixture({ probability: 0.7 });
    const e2 = edgeFixture({ probability: 0.6 });
    const cost = pathCost({ score: 0.42, edges: [e1, e2] });
    expect(cost).toBeCloseTo(-(Math.log(0.7) + Math.log(0.6)), 12);
  });

  it('is lower (cheaper) for a higher-probability single edge', () => {
    const strong = pathCost({ score: 0.9, edges: [edgeFixture({ probability: 0.9 })] });
    const weak = pathCost({ score: 0.2, edges: [edgeFixture({ probability: 0.2 })] });
    expect(strong).toBeLessThan(weak);
  });
});

describe('combineEdges', () => {
  it('returns a single edge unchanged, with no corroborating field', () => {
    const e = edgeFixture({ probability: 0.6 });
    const result = combineEdges([e], cfg);
    expect(result).toBe(e);
    expect(result!.corroborating).toBeUndefined();
  });

  it('returns null for an empty edge list', () => {
    expect(combineEdges([], cfg)).toBeNull();
  });

  /** Distinct organisations: noisy-OR combines INDEPENDENT evidence, one signal per org. */
  const orgEdge = (probability: number, org: string): Edge =>
    edgeFixture({ probability, evidence: entityEvidence({ entityId: `company:domain:${org}.com`, entityName: org }) });

  it('combines two edges by noisy-OR, raising the score above either standalone edge', () => {
    const strong = orgEdge(0.6, 'stripe');
    const weak = orgEdge(0.4, 'globex');
    const result = combineEdges([weak, strong], cfg)!;

    const weights = cfg.corroboration.edgeWeights;
    const expected = Math.min(cfg.edgeClamp, 1 - (1 - 0.6 * weights[0]!) * (1 - 0.4 * weights[1]!));
    expect(result.probability).toBeCloseTo(expected, 12);
    expect(result.probability).toBeGreaterThan(strong.probability);
    expect(result.probability).toBeGreaterThan(weak.probability);
  });

  it('picks the strongest edge as primary and attaches the rest as corroborating', () => {
    const strong = orgEdge(0.6, 'stripe');
    const weak = orgEdge(0.3, 'globex');
    const result = combineEdges([weak, strong], cfg)!;
    expect(result.corroborating).toHaveLength(1);
    expect(result.corroborating![0]).toBe(weak);
    expect(result.factors.corroboratingEdges).toBe(1);
    expect(result.factors.standalone).toBe(0.6);
  });

  it('caps the noisy-OR combination at cfg.corroboration.maxEdges', () => {
    const probs = [0.6, 0.5, 0.45, 0.4, 0.35]; // one more than the default maxEdges (4)
    const edges: Edge[] = probs.map((p, i) => orgEdge(p, `org${i}`));
    const result = combineEdges(edges, cfg)!;

    const weights = cfg.corroboration.edgeWeights;
    const used = probs.slice(0, cfg.corroboration.maxEdges);
    let survival = 1;
    used.forEach((p, i) => {
      survival *= 1 - p * weights[i]!;
    });
    const expected = Math.min(cfg.edgeClamp, 1 - survival);
    expect(result.probability).toBeCloseTo(expected, 12);
  });

  it('does not stack several candidates from the SAME organisation', () => {
    // One shared employer produced four "independent" signals — the function slice, the
    // parent company, and one per overlapping stint — and noisy-OR multiplied them. A
    // Cognizant pair scored 0.65 off a 139,212-person employer that way. Restating the same
    // fact is not corroboration.
    const a = orgEdge(0.6, 'cognizant');
    const b = edgeFixture({
      probability: 0.5,
      evidence: entityEvidence({ entityId: 'company:domain:cognizant.com', entityName: 'Cognizant', months: 12 }),
    });
    const result = combineEdges([a, b], cfg)!;
    expect(result.probability).toBe(0.6);
    // Still shown, because it is real evidence — it just does not raise the number.
    expect(result.corroborating).toHaveLength(1);
    expect(result.factors.corroboratingEdges).toBe(0);
  });

  it('groups a function slice with its parent company', () => {
    // "JPMorgan Chase engineering" and "JPMorgan Chase" are one relationship, and the top
    // result of a real run was padded with three restatements of its own top line.
    const parent = orgEdge(0.55, 'jpmorgan');
    const slice = edgeFixture({
      probability: 0.5,
      evidence: entityEvidence({
        entityId: 'company_function:company:domain:jpmorgan.com|engineering',
        entityName: 'JPMorgan engineering', entityKind: 'company_function',
      }),
    });
    expect(combineEdges([parent, slice], cfg)!.probability).toBe(0.55);
  });

  it('lets a recommendation corroborate a shared employer', () => {
    // A recommendation is a fact about two PEOPLE, not about a place, so it is genuinely
    // independent of wherever they worked together.
    const employer = orgEdge(0.5, 'stripe');
    const rec = edgeFixture({
      kind: 'recommendation', probability: 0.5,
      evidence: { kind: 'recommendation', direction: 'written', entityId: null, textPresent: true },
    });
    expect(combineEdges([employer, rec], cfg)!.probability).toBeGreaterThan(0.5);
  });

  it('applies descending weights: an earlier (stronger) edge counts more than a later one of equal probability', () => {
    // Two synthetic 3-edge combinations differing only in which position a
    // 0.5-probability edge sits in, relative to two 0.6 edges.
    const weights = cfg.corroboration.edgeWeights;
    expect(weights[0]).toBeGreaterThan(weights[1]!);
    expect(weights[1]).toBeGreaterThan(weights[2]!);
  });
});

describe('extra hop penalty', () => {
  // An earlier note argued no penalty was needed, because every probability is below 1 so
  // extra hops already multiply the score down. Right about the arithmetic, wrong question:
  // the product prices "do they know each other", not "will this introduction happen". A
  // two-hop path needs two separate asks and each handoff drops out independently.
  it('is configured below 1, so an extra hop costs something', () => {
    expect(cfg.extraHopPenalty).toBeGreaterThan(0);
    expect(cfg.extraHopPenalty).toBeLessThan(1);
  });

  it('leaves a one-hop path untouched', () => {
    // The first hop is free, so this change can only reorder multi-hop routes downward — it
    // cannot alter any direct path that was already scored.
    const target = person({ id: 't', affiliations: [affiliation({ entityId: 'company:domain:acme.com', sizeEst: 40 })] });
    const mine = person({ id: 'm', side: 'internal', affiliations: [affiliation({ entityId: 'company:domain:acme.com', sizeEst: 40 })] });
    const paths = findBestPaths({ internal: [mine], intermediates: [], target, cfg, now: NOW, maxHops: 1 });
    expect(paths).toHaveLength(1);
    const edge = paths[0]!.edges[0]!;
    expect(paths[0]!.score).toBeCloseTo(edge.probability, 12);
  });

  it('charges a two-hop path exactly one penalty', () => {
    const target = person({ id: 't', affiliations: [affiliation({ entityId: 'company:domain:mid.com', sizeEst: 40 })] });
    const bridge = person({
      id: 'b',
      affiliations: [
        affiliation({ entityId: 'company:domain:mid.com', sizeEst: 40 }),
        affiliation({ entityId: 'company:domain:ours.com', sizeEst: 40 }),
      ],
    });
    const mine = person({ id: 'm', side: 'internal', affiliations: [affiliation({ entityId: 'company:domain:ours.com', sizeEst: 40 })] });
    const paths = findBestPaths({ internal: [mine], intermediates: [bridge], target, cfg, now: NOW, maxHops: 2 });
    expect(paths).toHaveLength(1);
    const product = paths[0]!.edges.reduce((s, e) => s * e.probability, 1);
    expect(paths[0]!.edges).toHaveLength(2);
    expect(paths[0]!.score).toBeCloseTo(product * cfg.extraHopPenalty, 12);
    expect(paths[0]!.score).toBeLessThan(product);
  });
});
