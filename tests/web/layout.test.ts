import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { buildRenderModel } from '../../src/web/graph-data.js';
import { computeLayout, DEFAULT_LAYOUT, dustPositions, spherePoint, type Vec3 } from '../../src/web/layout.js';
import type { GraphPayload } from '../../src/web/payload.js';

const FIXTURE = 'fixtures/web/graph.json';

function payload(): GraphPayload {
  return {
    version: 1,
    run: { id: 'r', orgName: 'B', orgLinkedinUrl: '', targetsTotal: 50, reachable: 3, status: 'complete', startedAt: '', finishedAt: null },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    dustCount: 47,
    nodes: [
      { id: 'p:hao', type: 'champion', name: 'Hao', url: null, role: null },
      { id: 'p:jon', type: 'champion', name: 'Jon', url: null, role: null },
      { id: 'e:a', type: 'entity', name: 'A', kind: 'company', size: 150, sizeBasis: null },
      { id: 'e:b', type: 'entity', name: 'B', kind: 'company', size: 900, sizeBasis: null },
      { id: 'p:t1', type: 'target', name: 'T1', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:t2', type: 'target', name: 'T2', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:t3', type: 'target', name: 'T3', url: null, title: null, company: null, companyHeadcount: null },
    ],
    links: [
      { source: 'p:hao', target: 'e:a', leadIds: ['l1', 'l2'], hop: 1 },
      { source: 'e:a', target: 'p:t1', leadIds: ['l1'], hop: 1 },
      { source: 'e:a', target: 'p:t2', leadIds: ['l2'], hop: 1 },
      { source: 'p:jon', target: 'e:b', leadIds: ['l3'], hop: 1 },
      { source: 'e:b', target: 'p:t3', leadIds: ['l3'], hop: 1 },
    ],
    leads: [
      { id: 'l1', rank: 1, score: 0.7, band: 'very strong', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:t1', edges: [], flags: [] },
      { id: 'l2', rank: 2, score: 0.5, band: 'strong', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:t2', edges: [], flags: [] },
      { id: 'l3', rank: 3, score: 0.3, band: 'medium', hops: 1, championId: 'p:jon', bridgeId: null, targetId: 'p:t3', edges: [], flags: [] },
    ],
  };
}

const dist = (a: Vec3, b: Vec3): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe('spherePoint', () => {
  it('is on the sphere it was asked for', () => {
    for (let i = 0; i < 12; i += 1) {
      const p = spherePoint(i, 12, 50);
      expect(Math.hypot(p.x, p.y, p.z)).toBeCloseTo(50, 6);
    }
  });

  it('handles a single point without dividing by zero', () => {
    const p = spherePoint(0, 1, 10);
    expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
  });
});

describe('computeLayout', () => {
  const pay = payload();
  const model = buildRenderModel(pay);
  const pos = computeLayout(pay, model);

  /**
   * The guarantee the whole design leans on. Determinism here comes from the seed we
   * supply, not from the simulation, so it is a real risk rather than a formality — and a
   * constellation that reshuffles between reloads is not a map of anything.
   */
  it('produces identical positions for identical input', () => {
    const again = computeLayout(payload(), buildRenderModel(payload()));
    for (const [id, p] of pos) {
      const q = again.get(id);
      expect(q, id).toBeDefined();
      expect(q!.x).toBe(p.x);
      expect(q!.y).toBe(p.y);
      expect(q!.z).toBe(p.z);
    }
  });

  it('positions every node exactly once', () => {
    expect(pos.size).toBe(pay.nodes.length);
    for (const n of pay.nodes) expect(pos.has(n.id), n.id).toBe(true);
  });

  it('never emits NaN or Infinity', () => {
    for (const [id, p] of pos) {
      for (const v of [p.x, p.y, p.z]) expect(Number.isFinite(v), id).toBe(true);
    }
  });

  it('places each target on the shell around its own entity', () => {
    const a = pos.get('e:a')!;
    const b = pos.get('e:b')!;
    // two targets on e:a, so the shell has grown slightly
    const rA = DEFAULT_LAYOUT.shellRadius * (1 + 0.08);
    expect(dist(pos.get('p:t1')!, a)).toBeCloseTo(rA, 4);
    expect(dist(pos.get('p:t2')!, a)).toBeCloseTo(rA, 4);
    expect(dist(pos.get('p:t3')!, b)).toBeCloseTo(DEFAULT_LAYOUT.shellRadius, 4);
  });

  it('keeps a target nearer its own entity than the other one', () => {
    expect(dist(pos.get('p:t1')!, pos.get('e:a')!))
      .toBeLessThan(dist(pos.get('p:t1')!, pos.get('e:b')!));
  });

  it('separates the two structural clusters rather than piling them at the origin', () => {
    expect(dist(pos.get('e:a')!, pos.get('e:b')!)).toBeGreaterThan(20);
  });
});

describe.runIf(existsSync(FIXTURE))('against the generated fixture', () => {
  const real = JSON.parse(readFileSync(FIXTURE, 'utf8')) as GraphPayload;
  const model = buildRenderModel(real);
  const pos = computeLayout(real, model);

  it('lays out the real run deterministically and finitely', () => {
    expect(pos.size).toBe(real.nodes.length);
    for (const [id, p] of pos) {
      for (const v of [p.x, p.y, p.z]) expect(Number.isFinite(v), id).toBe(true);
    }
    const again = computeLayout(real, buildRenderModel(real));
    for (const [id, p] of pos) expect(again.get(id)!.x).toBe(p.x);
  });

  it('does not stack distinct nodes on the same point', () => {
    const seen = new Set<string>();
    let collisions = 0;
    for (const p of pos.values()) {
      const key = `${p.x.toFixed(2)}|${p.y.toFixed(2)}|${p.z.toFixed(2)}`;
      if (seen.has(key)) collisions += 1;
      seen.add(key);
    }
    expect(collisions).toBe(0);
  });

  /** A constellation is only legible if it has actual extent. */
  it('spreads the constellation over a usable volume', () => {
    const xs = [...pos.values()].map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(100);
  });
});

describe('dustPositions', () => {
  it('is deterministic', () => {
    expect(Array.from(dustPositions(500))).toEqual(Array.from(dustPositions(500)));
  });

  it('emits three finite coordinates per point', () => {
    const d = dustPositions(1000);
    expect(d.length).toBe(3000);
    for (const v of d) expect(Number.isFinite(v)).toBe(true);
  });

  it('keeps every point inside the shell it was given', () => {
    const inner = 240;
    const outer = 430;
    const d = dustPositions(2000, inner, outer);
    for (let i = 0; i < 2000; i += 1) {
      const r = Math.hypot(d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!);
      expect(r).toBeGreaterThanOrEqual(inner - 1e-6);
      expect(r).toBeLessThanOrEqual(outer + 1e-6);
    }
  });

  /** The reachable constellation must sit inside the dust, not among it. */
  it('sits outside the constellation it surrounds', () => {
    const d = dustPositions(500);
    let min = Infinity;
    for (let i = 0; i < 500; i += 1) {
      min = Math.min(min, Math.hypot(d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!));
    }
    expect(min).toBeGreaterThan(DEFAULT_LAYOUT.seedRadius);
  });

  it('does not band the shell into rings', () => {
    // Radius must not be a simple function of index order.
    const d = dustPositions(400);
    const radii: number[] = [];
    for (let i = 0; i < 400; i += 1) radii.push(Math.hypot(d[i * 3]!, d[i * 3 + 1]!, d[i * 3 + 2]!));
    const ascending = radii.every((r, i) => i === 0 || r >= radii[i - 1]!);
    expect(ascending).toBe(false);
  });

  it('handles zero and negative counts', () => {
    expect(dustPositions(0).length).toBe(0);
    expect(dustPositions(-5).length).toBe(0);
  });
});
