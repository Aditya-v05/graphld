import { describe, it, expect } from 'vitest';
import type { Path } from '../../src/types.js';
import { rankPaths } from '../../src/path/rank.js';
import { edge, entityEvidence } from './fixtures.js';

function onePath(score: number, from: string, to: string, entityId = 'company:domain:acme.com', entityName = 'Acme Corp'): Path {
  return {
    score,
    edges: [edge({ fromPersonId: from, toPersonId: to, probability: score, evidence: entityEvidence({ entityId, entityName }) })],
  };
}

const FLOOR = 0.15;

describe('rankPaths — floor', () => {
  it('shows nothing when every path is below the floor', () => {
    const paths = [onePath(0.1, 'a', 'target'), onePath(0.05, 'b', 'target')];
    const result = rankPaths(paths, { floor: FLOOR });
    expect(result.shown).toHaveLength(0);
    expect(result.collapsed.length).toBeGreaterThan(0);
    expect(result.totalConsidered).toBe(2);
  });

  it('keeps paths at or above the floor', () => {
    const paths = [onePath(0.15, 'a', 'target'), onePath(0.5, 'b', 'target')];
    const result = rankPaths(paths, { floor: FLOOR });
    expect(result.shown).toHaveLength(2);
    expect(result.collapsed).toHaveLength(0);
  });
});

describe('rankPaths — collapsing combinatorial noise', () => {
  it('groups below-floor paths by source entity and reports a count, not the individual rows', () => {
    const paths = [
      ...Array.from({ length: 40 }, (_, i) => onePath(0.05, `weak-${i}`, 'target', 'company:domain:accenture.com', 'Accenture')),
      onePath(0.6, 'real-1', 'target'),
      onePath(0.5, 'real-2', 'target'),
    ];
    const result = rankPaths(paths, { floor: FLOOR });
    expect(result.shown).toHaveLength(2);
    expect(result.collapsed).toHaveLength(1);
    expect(result.collapsed[0]!.entityName).toBe('Accenture');
    expect(result.collapsed[0]!.count).toBe(40);
    expect(result.totalConsidered).toBe(42);
  });

  it('keeps separate collapsed groups for separate source entities', () => {
    const paths = [
      onePath(0.05, 'a', 'target', 'company:domain:accenture.com', 'Accenture'),
      onePath(0.06, 'b', 'target', 'company:domain:accenture.com', 'Accenture'),
      onePath(0.07, 'c', 'target', 'company:domain:deloitte.com', 'Deloitte'),
    ];
    const result = rankPaths(paths, { floor: FLOOR });
    expect(result.collapsed).toHaveLength(2);
    const accenture = result.collapsed.find((g) => g.entityName === 'Accenture')!;
    expect(accenture.count).toBe(2);
    expect(accenture.topScore).toBeCloseTo(0.06, 12);
  });
});

describe('rankPaths — champion cap', () => {
  it('caps paths per champion, keeping the strongest routes, before the display limit', () => {
    const paths = [
      onePath(0.8, 'champion-1', 'target', 'e1', 'E1'),
      onePath(0.7, 'champion-1', 'target', 'e2', 'E2'),
      onePath(0.6, 'champion-1', 'target', 'e3', 'E3'),
      onePath(0.5, 'champion-2', 'target', 'e4', 'E4'),
    ];
    const result = rankPaths(paths, { floor: FLOOR, maxPerChampion: 2 });
    const champion1Paths = result.shown.filter((p) => p.edges[0]!.fromPersonId === 'champion-1');
    expect(champion1Paths).toHaveLength(2);
    // The strongest two are kept, not e3 (the weakest of champion-1's routes).
    expect(champion1Paths.map((p) => p.score).sort((a, b) => b - a)).toEqual([0.8, 0.7]);
    expect(result.shown).toHaveLength(3);
  });

  it('reports championCount as the number of distinct people among shown paths', () => {
    const paths = [
      onePath(0.8, 'champion-1', 'target', 'e1', 'E1'),
      onePath(0.7, 'champion-1', 'target', 'e2', 'E2'),
      onePath(0.6, 'champion-2', 'target', 'e3', 'E3'),
      onePath(0.5, 'champion-3', 'target', 'e4', 'E4'),
    ];
    const result = rankPaths(paths, { floor: FLOOR, maxPerChampion: 2 });
    expect(result.championCount).toBe(3);
  });

  it('applies the champion cap before the display limit', () => {
    const paths = [
      onePath(0.9, 'champion-1', 'target', 'e1', 'E1'),
      onePath(0.85, 'champion-1', 'target', 'e2', 'E2'),
      onePath(0.8, 'champion-1', 'target', 'e3', 'E3'),
      onePath(0.7, 'champion-2', 'target', 'e4', 'E4'),
      onePath(0.6, 'champion-3', 'target', 'e5', 'E5'),
    ];
    // Without the cap, a limit of 3 would show champion-1 three times.
    // With the cap of 1 applied first, champion-1 contributes only its best,
    // so the limit-of-3 result surfaces three distinct champions.
    const result = rankPaths(paths, { floor: FLOOR, maxPerChampion: 1, limit: 3 });
    expect(result.shown).toHaveLength(3);
    expect(result.championCount).toBe(3);
  });
});

describe('rankPaths — limit', () => {
  it('caps the shown list at the limit', () => {
    const paths = [onePath(0.9, 'a', 'target'), onePath(0.8, 'b', 'target'), onePath(0.7, 'c', 'target')];
    const result = rankPaths(paths, { floor: FLOOR, limit: 2 });
    expect(result.shown).toHaveLength(2);
    expect(result.shown[0]!.score).toBe(0.9);
    expect(result.shown[1]!.score).toBe(0.8);
  });
});

describe('rankPaths — twin suppression', () => {
  it('drops the weaker of a possible-duplicate pair when both appear as champions', () => {
    const paths = [onePath(0.4, 'twin-a', 'target'), onePath(0.7, 'twin-b', 'target')];
    const suppress = new Map([['twin-a', 'twin-b']]);
    const result = rankPaths(paths, { floor: FLOOR, suppress });
    expect(result.shown).toHaveLength(1);
    expect(result.shown[0]!.edges[0]!.fromPersonId).toBe('twin-b');
  });

  it('does nothing when only one twin is actually present', () => {
    const paths = [onePath(0.4, 'twin-a', 'target')];
    const suppress = new Map([['twin-a', 'twin-b']]);
    const result = rankPaths(paths, { floor: FLOOR, suppress });
    expect(result.shown).toHaveLength(1);
  });

  it('leaves unrelated champions alone', () => {
    const paths = [onePath(0.4, 'twin-a', 'target'), onePath(0.7, 'twin-b', 'target'), onePath(0.6, 'unrelated', 'target')];
    const suppress = new Map([['twin-a', 'twin-b']]);
    const result = rankPaths(paths, { floor: FLOOR, suppress });
    expect(result.shown.map((p) => p.edges[0]!.fromPersonId).sort()).toEqual(['twin-b', 'unrelated']);
  });
});

describe('rankPaths — totalConsidered', () => {
  it('counts every input path, including suppressed and collapsed ones', () => {
    const paths = [onePath(0.4, 'twin-a', 'target'), onePath(0.7, 'twin-b', 'target'), onePath(0.05, 'weak', 'target')];
    const suppress = new Map([['twin-a', 'twin-b']]);
    const result = rankPaths(paths, { floor: FLOOR, suppress });
    expect(result.totalConsidered).toBe(3);
  });
});
