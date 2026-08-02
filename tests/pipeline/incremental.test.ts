import { describe, it, expect } from 'vitest';
import { planReuse, profileIsFresh, rosterFingerprint, scoreKey } from '../../src/pipeline/incremental.js';
import { currentEnd, knownAt, type Person } from '../../src/types.js';

const NOW = { year: 2026, month: 8 };
const TTL = 30;

function person(id: string, fetchedAt: string): Person {
  return {
    id, linkedinId: null, linkedinSlug: id, linkedinUrlRaw: null, name: id,
    side: 'external', sources: [], fetchedAt, possibleDuplicate: null,
    affiliations: [{
      entityId: 'x', entityKind: 'company', entityNameRaw: 'X', roleRaw: 'Eng',
      function: null, seniority: null, location: null, sizeEst: null, sizeBasis: null,
      artifactKind: null, interval: { start: knownAt(2020), end: currentEnd },
    }],
    recommendations: [],
  };
}

const FRESH = '2026-08-01T00:00:00.000Z';
const OLD = '2025-01-01T00:00:00.000Z';

describe('rosterFingerprint', () => {
  it('is stable regardless of order', () => {
    const a = [person('a', FRESH), person('b', FRESH)];
    expect(rosterFingerprint(a)).toBe(rosterFingerprint([...a].reverse()));
  });

  it('changes when somebody joins', () => {
    const a = [person('a', FRESH)];
    expect(rosterFingerprint([...a, person('b', FRESH)])).not.toBe(rosterFingerprint(a));
  });

  /** A refetched champion can have new history, which can change every score. */
  it('changes when somebody is refetched', () => {
    expect(rosterFingerprint([person('a', FRESH)]))
      .not.toBe(rosterFingerprint([person('a', '2026-08-02T00:00:00.000Z')]));
  });

  it('cannot be confused by ids that concatenate the same way', () => {
    expect(rosterFingerprint([person('ab', FRESH), person('c', FRESH)]))
      .not.toBe(rosterFingerprint([person('a', FRESH), person('bc', FRESH)]));
  });
});

describe('scoreKey', () => {
  const base = { targetId: 't', targetFetchedAt: FRESH, configVersion: 'v1', rosterFingerprint: 'r1' };

  it('is stable for identical inputs', () => {
    expect(scoreKey(base)).toBe(scoreKey({ ...base }));
  });

  it.each([
    ['a different target', { targetId: 't2' }],
    ['a refetched target', { targetFetchedAt: OLD }],
    ['a retuned model', { configVersion: 'v2' }],
    ['a changed roster', { rosterFingerprint: 'r2' }],
  ])('changes for %s', (_label, over) => {
    expect(scoreKey({ ...base, ...over })).not.toBe(scoreKey(base));
  });
});

describe('profileIsFresh', () => {
  it('accepts a recent profile and rejects an old one', () => {
    expect(profileIsFresh(person('a', FRESH), NOW, TTL)).toBe(true);
    expect(profileIsFresh(person('a', OLD), NOW, TTL)).toBe(false);
  });
});

describe('planReuse', () => {
  const stored = new Map([
    ['known', person('known', FRESH)],
    ['stale', person('stale', OLD)],
  ]);
  const opts = {
    idOf: (t: string) => t,
    storedProfile: (id: string) => stored.get(id),
    configVersion: 'v1',
    rosterFingerprint: 'r1',
    now: NOW,
    ttlDays: TTL,
  };
  const keyFor = (id: string) => scoreKey({
    targetId: id, targetFetchedAt: FRESH, configVersion: 'v1', rosterFingerprint: 'r1',
  });

  it('reuses a target that is stored, fresh and already scored', () => {
    const p = planReuse(['known'], { ...opts, scoredKeys: new Set([keyFor('known')]) });
    expect(p.reuse).toEqual(['known']);
    expect(p.rescore).toEqual([]);
    expect(p.skipFetch.has('known')).toBe(true);
  });

  it('rescores a stored target that was never scored under these inputs', () => {
    const p = planReuse(['known'], { ...opts, scoredKeys: new Set() });
    expect(p.rescore).toEqual(['known']);
    // ...but still does not refetch it, since the profile itself is fine.
    expect(p.skipFetch.has('known')).toBe(true);
  });

  it('refetches and rescores a profile past its ttl', () => {
    const p = planReuse(['stale'], { ...opts, scoredKeys: new Set([keyFor('stale')]) });
    expect(p.rescore).toEqual(['stale']);
    expect(p.skipFetch.has('stale')).toBe(false);
  });

  it('fetches and scores somebody never seen', () => {
    const p = planReuse(['brand-new'], { ...opts, scoredKeys: new Set() });
    expect(p.rescore).toEqual(['brand-new']);
    expect(p.skipFetch.size).toBe(0);
  });

  /** Retuning the model must invalidate everything, or the run silently mixes two models. */
  it('rescores everything when the config version moves', () => {
    const p = planReuse(['known'], {
      ...opts, configVersion: 'v2', scoredKeys: new Set([keyFor('known')]),
    });
    expect(p.rescore).toEqual(['known']);
  });

  it('rescores everything when the roster changes', () => {
    const p = planReuse(['known'], {
      ...opts, rosterFingerprint: 'r2', scoredKeys: new Set([keyFor('known')]),
    });
    expect(p.rescore).toEqual(['known']);
  });

  it('honours --rescore without giving up the fetch saving', () => {
    const p = planReuse(['known'], {
      ...opts, force: true, scoredKeys: new Set([keyFor('known')]),
    });
    expect(p.rescore).toEqual(['known']);
    expect(p.skipFetch.has('known')).toBe(true);
  });
});
