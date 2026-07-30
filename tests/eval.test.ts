import { describe, it, expect } from 'vitest';
import { evaluateCase, scoreEval, type EvalCase, type EvalOutcome } from '../src/cli/eval.js';
import type { Edge, Path } from '../src/types.js';
import type { RankedResult } from '../src/path/rank.js';

const CASE: EvalCase = {
  label: 'acme-vp-sales',
  targetUrl: 'https://www.linkedin.com/in/sarah/',
  targetDomain: 'acme.com',
  expectedChampionSlugs: ['dev-sharma-12'],
  note: 'rep confirmed',
};

function pathFrom(championId: string, score: number): Path {
  const e: Edge = {
    kind: 'colleague',
    fromPersonId: championId,
    toPersonId: 'target',
    probability: score,
    factors: {},
    evidence: {
      kind: 'colleague',
      entityId: 'company:domain:acme.com',
      entityName: 'Acme Corp',
      headcount: 300,
      fromRole: 'VP Marketing',
      toRole: 'VP Sales',
      rosterFetchedAt: '2026-07-20T00:00:00.000Z',
      stale: false,
    },
  };
  return { score, edges: [e] };
}

function result(championIds: string[]): RankedResult {
  const shown = championIds.map((id, i) => pathFrom(id, 0.9 - i * 0.1));
  return { shown, collapsed: [], totalConsidered: shown.length, championCount: new Set(championIds).size };
}

const slugs: Record<string, string> = {
  'li:DEV': 'dev-sharma-12',
  'li:OTHER': 'other-person-1',
  'li:THIRD': 'third-person-2',
  'li:FOURTH': 'fourth-person-3',
};
const slugOf = (id: string): string | null => slugs[id] ?? null;

describe('evaluateCase', () => {
  it('reports rank 1 when the known champion is first', () => {
    const o = evaluateCase(CASE, result(['li:DEV', 'li:OTHER']), slugOf);
    expect(o.found).toBe(true);
    expect(o.rank).toBe(1);
  });

  it('reports the true rank when the known champion is buried', () => {
    const o = evaluateCase(CASE, result(['li:OTHER', 'li:THIRD', 'li:FOURTH', 'li:DEV']), slugOf);
    expect(o.found).toBe(true);
    expect(o.rank).toBe(4);
  });

  it('reports not found when the known champion is absent', () => {
    const o = evaluateCase(CASE, result(['li:OTHER']), slugOf);
    expect(o.found).toBe(false);
    expect(o.rank).toBeNull();
  });

  it('reports champions the humans did not know about', () => {
    const o = evaluateCase(CASE, result(['li:DEV', 'li:OTHER']), slugOf);
    expect(o.newChampions).toEqual(['other-person-1']);
  });

  it('reports the top score', () => {
    const o = evaluateCase(CASE, result(['li:DEV']), slugOf);
    expect(o.topScore).toBeCloseTo(0.9, 5);
  });

  it('handles an empty result honestly', () => {
    const o = evaluateCase(CASE, { shown: [], collapsed: [], totalConsidered: 0, championCount: 0 }, slugOf);
    expect(o.found).toBe(false);
    expect(o.rank).toBeNull();
    expect(o.topScore).toBeNull();
    expect(o.newChampions).toEqual([]);
  });

  it('counts a case with several expected champions as found when any appears', () => {
    const many: EvalCase = { ...CASE, expectedChampionSlugs: ['dev-sharma-12', 'third-person-2'] };
    expect(evaluateCase(many, result(['li:THIRD']), slugOf).found).toBe(true);
  });

  it('never double-counts the same champion across multiple paths', () => {
    const o = evaluateCase(CASE, result(['li:DEV', 'li:DEV']), slugOf);
    expect(o.newChampions).toEqual([]);
  });

  it('reports the champion count straight from the ranked result', () => {
    const o = evaluateCase(CASE, result(['li:DEV', 'li:OTHER']), slugOf);
    expect(o.championCount).toBe(2);
  });

  it('a path whose champion has no resolvable slug is skipped, not a false new champion', () => {
    const o = evaluateCase(CASE, result(['li:UNKNOWN']), slugOf);
    expect(o.newChampions).toEqual([]);
    expect(o.found).toBe(false);
  });
});

describe('scoreEval', () => {
  const outcomes: EvalOutcome[] = [
    { label: 'a', found: true, rank: 1, championCount: 2, topScore: 0.8, newChampions: [] },
    { label: 'b', found: true, rank: 5, championCount: 5, topScore: 0.7, newChampions: [] },
    { label: 'c', found: false, rank: null, championCount: 0, topScore: null, newChampions: [] },
  ];
  const cases: EvalCase[] = [
    { ...CASE, label: 'a' },
    { ...CASE, label: 'b' },
    { ...CASE, label: 'c' },
  ];

  it('counts top-3 hits', () => {
    expect(scoreEval(cases, outcomes).hitTop3).toBe(1);
  });

  it('counts hits at any rank', () => {
    expect(scoreEval(cases, outcomes).hitAny).toBe(2);
  });

  it('names the misses so the failure is actionable', () => {
    expect(scoreEval(cases, outcomes).missed).toEqual(['c']);
  });

  it('handles no cases', () => {
    expect(scoreEval([], [])).toEqual({ hitTop3: 0, hitAny: 0, missed: [] });
  });

  it('treats a case missing from the outcomes as a miss', () => {
    expect(scoreEval(cases, outcomes.slice(0, 2)).missed).toEqual(['c']);
  });
});
