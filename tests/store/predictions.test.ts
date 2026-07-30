import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db.js';
import {
  logPrediction,
  countPredictions,
  loadPredictions,
  predictionRowsFor,
} from '../../src/store/predictions.js';
import type { Edge, Path } from '../../src/types.js';

let root: string;
let db: ReturnType<typeof openDb>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-pred-'));
  db = openDb(join(root, 'test.db'));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const entityEdge: Edge = {
  kind: 'entity',
  fromPersonId: 'dev',
  toPersonId: 'priya',
  probability: 0.71,
  factors: { base: 0.35, unitSize: 1.5, overlapMonths: 1.25 },
  evidence: {
    kind: 'entity',
    entityId: 'company:domain:stripe.com',
    entityName: 'Stripe',
    entityKind: 'company',
    sizeEst: 45,
    sizeBasis: 'title_cohort',
    city: 'SF',
    months: 26,
    gapMonths: 0,
    intervalConfidence: 1,
    fromRole: 'Senior Engineer',
    toRole: 'Engineering Manager',
    fromYear: 2018,
    toYear: 2018,
  },
};

const colleagueEdge: Edge = {
  kind: 'colleague',
  fromPersonId: 'priya',
  toPersonId: 'sarah',
  probability: 0.86,
  factors: { base: 0.3, headcount: 2.2 },
  evidence: {
    kind: 'colleague',
    entityId: 'company:domain:acme.com',
    entityName: 'Acme Corp',
    headcount: 310,
    fromRole: 'VP Marketing',
    toRole: 'VP Sales',
    rosterFetchedAt: '2026-07-28T00:00:00.000Z',
    stale: false,
  },
};

const twoHop: Path = { score: 0.61, edges: [entityEdge, colleagueEdge] };
const oneHop: Path = { score: 0.44, edges: [{ ...entityEdge, toPersonId: 'sarah' }] };

const ctx = {
  createdAt: '2026-07-30T12:00:00.000Z',
  configVersion: '2026-07-30.1',
  targetPersonId: 'sarah',
  targetEntityId: 'company:domain:acme.com',
};

describe('predictionRowsFor', () => {
  it('derives champion and via from a two-hop path', () => {
    const [row] = predictionRowsFor([twoHop], ctx);
    expect(row!.championId).toBe('dev');
    expect(row!.viaId).toBe('priya');
    expect(row!.hops).toBe(2);
  });

  it('leaves via null for a one-hop path', () => {
    const [row] = predictionRowsFor([oneHop], ctx);
    expect(row!.championId).toBe('dev');
    expect(row!.viaId).toBeNull();
    expect(row!.hops).toBe(1);
  });

  it('serialises every edge with its factors, so features are snapshotted', () => {
    const [row] = predictionRowsFor([twoHop], ctx);
    const edges = JSON.parse(row!.edgesJson) as Edge[];
    expect(edges).toHaveLength(2);
    expect(edges[0]!.factors['unitSize']).toBeCloseTo(1.5, 10);
    expect(edges[0]!.factors['overlapMonths']).toBeCloseTo(1.25, 10);
    expect(edges[1]!.factors['headcount']).toBeCloseTo(2.2, 10);
    expect(edges[0]!.evidence).toEqual(entityEdge.evidence);
    expect(edges[1]!.evidence).toEqual(colleagueEdge.evidence);
  });

  it('carries the config version and target ids through', () => {
    const [row] = predictionRowsFor([twoHop], ctx);
    expect(row!.configVersion).toBe('2026-07-30.1');
    expect(row!.targetPersonId).toBe('sarah');
    expect(row!.targetEntityId).toBe('company:domain:acme.com');
    expect(row!.createdAt).toBe('2026-07-30T12:00:00.000Z');
  });

  it('returns one row per path', () => {
    expect(predictionRowsFor([twoHop, oneHop], ctx)).toHaveLength(2);
  });
});

describe('logPrediction', () => {
  it('persists a row', () => {
    for (const row of predictionRowsFor([twoHop], ctx)) logPrediction(db, row);
    expect(countPredictions(db)).toBe(1);
  });

  it('appends rather than upserting, so history accumulates', () => {
    for (const row of predictionRowsFor([twoHop], ctx)) logPrediction(db, row);
    for (const row of predictionRowsFor([twoHop], ctx)) logPrediction(db, row);
    expect(countPredictions(db)).toBe(2);
  });

  it('round-trips rows by target, including champion/via/hops', () => {
    for (const row of predictionRowsFor([twoHop, oneHop], ctx)) logPrediction(db, row);
    const rows = loadPredictions(db, 'sarah');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.hops).sort()).toEqual([1, 2]);
    const two = rows.find((r) => r.hops === 2)!;
    expect(two.championId).toBe('dev');
    expect(two.viaId).toBe('priya');
    const one = rows.find((r) => r.hops === 1)!;
    expect(one.viaId).toBeNull();
  });

  it('returns nothing for an unknown target', () => {
    expect(loadPredictions(db, 'nobody')).toEqual([]);
  });

  it('preserves the exact score', () => {
    for (const row of predictionRowsFor([twoHop], ctx)) logPrediction(db, row);
    expect(loadPredictions(db, 'sarah')[0]!.score).toBe(0.61);
  });

  it('preserves every factor value in edgesJson through a full log/load round trip', () => {
    for (const row of predictionRowsFor([twoHop], ctx)) logPrediction(db, row);
    const [loaded] = loadPredictions(db, 'sarah');
    const edges = JSON.parse(loaded!.edgesJson) as Edge[];
    expect(edges[0]!.factors).toEqual(entityEdge.factors);
    expect(edges[1]!.factors).toEqual(colleagueEdge.factors);
  });
});
