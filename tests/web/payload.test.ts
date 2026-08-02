import { describe, it, expect } from 'vitest';
import { buildGraphPayload, personNodeId, type BuildInput, type LeadInput } from '../../src/web/payload.js';
import { currentEnd, knownAt, type Edge, type Entity, type Person } from '../../src/types.js';

const FETCHED = '2026-08-03T00:00:00.000Z';

function person(id: string, name: string, side: 'internal' | 'external', role: string, at: string): Person {
  return {
    id,
    linkedinId: null,
    linkedinSlug: id,
    linkedinUrlRaw: `https://www.linkedin.com/in/${id}`,
    name,
    side,
    sources: [{ provider: 'harvest', fields: ['name'], fetchedAt: FETCHED }],
    fetchedAt: FETCHED,
    possibleDuplicate: null,
    affiliations: [{
      entityId: at,
      entityKind: 'company',
      entityNameRaw: at,
      roleRaw: role,
      function: null,
      seniority: null,
      location: null,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval: { start: knownAt(2020), end: currentEnd },
    }],
    recommendations: [],
  };
}

function entity(id: string, headcount: number | null): Entity {
  return { id, kind: 'company', name: id, domain: null, headcountCurrent: headcount, parentEntityId: null, aliases: [] };
}

function entityEdge(from: string, to: string, ent: string, size: number, p: number): Edge {
  return {
    kind: 'entity',
    fromPersonId: from,
    toPersonId: to,
    probability: p,
    factors: { base: 0.28, size: 2.4, duration: 1, intervalConfidence: 0.85 },
    evidence: {
      kind: 'entity',
      entityId: ent,
      entityName: ent,
      entityKind: 'company',
      sizeEst: size,
      sizeBasis: 'headcount_aged',
      months: 9,
      gapMonths: 0,
      intervalConfidence: 0.85,
      fromRole: 'Engineer',
      toRole: 'Architect',
      fromYear: 2012,
      toYear: 2012,
    },
  };
}

/**
 * One champion reaches two targets through one entity, because that is the case a single
 * `leadId` per link would get wrong — `p:hao → e:intralinks` belongs to both leads, and a
 * link claiming one owner would be drawn twice or vanish when the other lead is filtered.
 *
 * This mirrors real output: Neeraj Deshmukh reaches both Srinivas Putlam and Bikram Mishra
 * through Cognizant, at 0.4406 each.
 *
 * Note it is NOT enough for two leads to touch the same entity from different champions —
 * that shares the entity NODE but no link. The first draft of this fixture made exactly
 * that mistake and the test correctly rejected it.
 */
function fixture(): BuildInput & { unreachableNames: string[] } {
  const people = new Map<string, Person>([
    ['hao', person('hao', 'Hao Xu', 'internal', 'Founding engineer', 'blitzy')],
    ['jon', person('jon', 'Jonathan Thom', 'internal', 'AI Consultant', 'blitzy')],
    ['andy', person('andy', 'Andy Tang', 'external', 'Partner', 'draper')],
    ['anirudh', person('anirudh', 'Anirudh Kanukuntla', 'external', 'VP Software Dev', 'goldman')],
    ['vineela', person('vineela', 'Vineela Pentyala', 'external', 'AVP Eng', 'citi')],
    ['rajan', person('rajan', 'Rajan Annadurai', 'external', 'Head of Eng', 'intuit')],
  ]);
  const entities = new Map<string, Entity>([
    ['goldman', entity('goldman', 47000)],
    ['citi', entity('citi', 226000)],
    ['intuit', entity('intuit', 19000)],
    ['intralinks', entity('intralinks', 600)],
    ['draper', entity('draper', 40)],
  ]);

  const leads: LeadInput[] = [
    { championId: 'hao', viaId: null, targetId: 'anirudh', hops: 1, score: 0.708,
      edges: [entityEdge('hao', 'anirudh', 'intralinks', 150, 0.708)] },
    // same champion, same entity, different target — this is what shares a link
    { championId: 'hao', viaId: null, targetId: 'vineela', hops: 1, score: 0.5666,
      edges: [entityEdge('hao', 'vineela', 'intralinks', 150, 0.5666)] },
    { championId: 'hao', viaId: 'andy', targetId: 'rajan', hops: 2, score: 0.6072,
      edges: [entityEdge('hao', 'andy', 'draper', 12, 0.8), entityEdge('andy', 'rajan', 'intuit', 900, 0.76)] },
  ];

  return {
    run: {
      id: 'run1', orgName: 'Blitzy', orgLinkedinUrl: 'https://www.linkedin.com/company/blitzy',
      targetsTotal: 4405, status: 'complete', startedAt: FETCHED, finishedAt: FETCHED,
    },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    leads,
    people,
    entities,
    unreachableNames: ['Erica Rao', 'Mohammed Makhzomi'],
  };
}

describe('buildGraphPayload', () => {
  const input = fixture();
  const p = buildGraphPayload(input);

  it('ranks by score and numbers from one', () => {
    expect(p.leads.map((l) => l.rank)).toEqual([1, 2, 3]);
    expect(p.leads[0]!.score).toBeGreaterThan(p.leads[1]!.score);
    expect(p.leads[0]!.targetId).toBe(personNodeId('anirudh'));
  });

  it('gives every lead one edge per hop, factors intact', () => {
    for (const l of p.leads) {
      expect(l.edges.length).toBe(l.hops);
      for (const e of l.edges) expect(Object.keys(e.factors).length).toBeGreaterThan(0);
    }
  });

  it('routes each hop through its shared entity', () => {
    const ids = new Set(p.nodes.map((n) => n.id));
    expect(ids.has('e:intralinks')).toBe(true);
    // champion → entity → target, so a one-hop lead contributes two links
    const forLead1 = p.links.filter((l) => l.leadIds.includes('l1'));
    expect(forLead1.length).toBe(2);
  });

  it('shares a link between every lead that traverses it', () => {
    const shared = p.links.filter((l) => l.leadIds.length > 1);
    expect(shared.length, 'hao->intralinks carries two leads').toBe(1);
    // ids are assigned after ranking, so the two intralinks leads (0.708, 0.5666) are
    // l1 and l3 — the 0.6072 Draper lead sorts between them.
    expect(shared[0]!.leadIds.sort()).toEqual(['l1', 'l3']);
    expect(shared[0]!.source).toBe(personNodeId('hao'));
  });

  it('emits one link per endpoint pair, never a duplicate', () => {
    const keys = p.links.map((l) => `${l.source}|${l.target}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('bands come from the supplied thresholds', () => {
    expect(p.leads.find((l) => l.score === 0.708)!.band).toBe('very strong');
    expect(p.leads.find((l) => l.score === 0.5666)!.band).toBe('strong');
  });

  it('counts dust rather than naming it', () => {
    expect(p.run.reachable).toBe(3);
    expect(p.dustCount).toBe(4405 - 3);
    const json = JSON.stringify(p);
    for (const name of input.unreachableNames) expect(json).not.toContain(name);
  });

  /** Mirrors the assertion in tests/pipeline/targets-csv.test.ts. graphld never reads emails. */
  it('carries no email address anywhere', () => {
    expect(JSON.stringify(p)).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it('namespaces node ids so people and entities cannot collide', () => {
    for (const n of p.nodes) expect(n.id).toMatch(/^[pe]:/);
  });

  it('is stable across repeated builds', () => {
    expect(JSON.stringify(buildGraphPayload(fixture()))).toBe(JSON.stringify(p));
  });
});
