import { describe, it, expect } from 'vitest';
import { findBestPaths } from '../../src/path/search.js';
import { loadScoringConfig } from '../../src/score/config.js';
import { currentEnd, knownAt, type Affiliation, type Person } from '../../src/types.js';

const cfg = loadScoringConfig();
const now = { year: 2026, month: 7 };

function aff(entityId: string, name: string): Affiliation {
  return {
    entityId, entityKind: 'company', entityNameRaw: name, roleRaw: 'Engineer',
    function: { value: 'engineering', confidence: 0.9 },
    seniority: { value: 'senior_ic', confidence: 0.9 },
    location: null, sizeEst: 20, sizeBasis: 'provider', artifactKind: null,
    interval: { start: knownAt(2020, 1), end: currentEnd },
  };
}
function person(id: string, affs: Affiliation[]): Person {
  return {
    id, linkedinId: null, linkedinSlug: id, linkedinUrlRaw: null, name: id,
    side: 'internal', sources: [], fetchedAt: '2026-07-31T00:00:00.000Z',
    possibleDuplicate: null, affiliations: affs, recommendations: [],
  };
}

describe('findBestPaths', () => {
  it('finds a three-hop chain that buildPaths cannot express', () => {
    // The Samaipata shape. Champion and bridge1 share Enginy; bridge1 and bridge2
    // share the fund; bridge2 and the target share Nory. Two hops cannot reach it,
    // and the middle company is neither ours nor the target's.
    const champion = person('champ', [aff('company:enginy', 'Enginy')]);
    const b1 = person('inigo', [aff('company:enginy', 'Enginy'), aff('company:samaipata', 'Samaipata')]);
    const b2 = person('luis', [aff('company:samaipata', 'Samaipata'), aff('company:nory', 'Nory')]);
    const target = person('conor', [aff('company:nory', 'Nory')]);

    const paths = findBestPaths({ internal: [champion], intermediates: [b1, b2], target, cfg, now, maxHops: 4 });
    expect(paths).toHaveLength(1);
    expect(paths[0]!.edges).toHaveLength(3);
    expect(paths[0]!.edges[0]!.fromPersonId).toBe('champ');
    expect(paths[0]!.edges[2]!.toPersonId).toBe('conor');
  });

  it('orients every edge along the direction of travel', () => {
    const champion = person('champ', [aff('company:a', 'A')]);
    const bridge = person('mid', [aff('company:a', 'A'), aff('company:b', 'B')]);
    const target = person('t', [aff('company:b', 'B')]);
    const p = findBestPaths({ internal: [champion], intermediates: [bridge], target, cfg, now, maxHops: 4 })[0]!;
    // Each hop must start where the previous one ended.
    for (let i = 1; i < p.edges.length; i += 1) {
      expect(p.edges[i]!.fromPersonId).toBe(p.edges[i - 1]!.toPersonId);
    }
  });

  it('prefers the warmest route, not the shortest', () => {
    // A direct edge at a huge employer against a two-hop through tiny ones. The
    // product of probabilities decides, which is the whole point of -log(p) costs.
    const huge = (id: string): Affiliation => ({ ...aff('company:huge', 'Huge'), sizeEst: 200000 });
    const champion = person('champ', [huge('champ'), aff('company:tiny1', 'Tiny1')]);
    const bridge = person('mid', [aff('company:tiny1', 'Tiny1'), aff('company:tiny2', 'Tiny2')]);
    const target = person('t', [huge('t'), aff('company:tiny2', 'Tiny2')]);
    const p = findBestPaths({ internal: [champion], intermediates: [bridge], target, cfg, now, maxHops: 4 })[0]!;
    expect(p.edges).toHaveLength(2);
  });

  it('returns at most one path per champion, the warmest', () => {
    const champion = person('champ', [aff('company:a', 'A'), aff('company:b', 'B')]);
    const target = person('t', [aff('company:a', 'A'), aff('company:b', 'B')]);
    const paths = findBestPaths({ internal: [champion], intermediates: [], target, cfg, now, maxHops: 4 });
    expect(paths).toHaveLength(1);
  });

  it('respects maxHops', () => {
    const champion = person('champ', [aff('company:a', 'A')]);
    const b1 = person('b1', [aff('company:a', 'A'), aff('company:b', 'B')]);
    const b2 = person('b2', [aff('company:b', 'B'), aff('company:c', 'C')]);
    const target = person('t', [aff('company:c', 'C')]);
    const args = { internal: [champion], intermediates: [b1, b2], target, cfg, now };
    expect(findBestPaths({ ...args, maxHops: 3 })).toHaveLength(1);
    expect(findBestPaths({ ...args, maxHops: 2 })).toHaveLength(0);
  });

  it('never routes through the target, and never returns a self-path', () => {
    const champion = person('champ', [aff('company:a', 'A')]);
    const target = person('t', [aff('company:a', 'A'), aff('company:b', 'B')]);
    const other = person('other', [aff('company:b', 'B')]);
    const paths = findBestPaths({ internal: [champion, target], intermediates: [other], target, cfg, now, maxHops: 4 });
    for (const p of paths) {
      const ids = [p.edges[0]!.fromPersonId, ...p.edges.map((e) => e.toPersonId)];
      expect(ids.filter((i) => i === 't')).toHaveLength(1);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('finds nothing when there is no shared history at all', () => {
    const champion = person('champ', [aff('company:a', 'A')]);
    const target = person('t', [aff('company:z', 'Z')]);
    expect(findBestPaths({ internal: [champion], intermediates: [], target, cfg, now, maxHops: 4 })).toEqual([]);
  });
});
