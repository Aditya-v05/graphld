import { describe, it, expect } from 'vitest';
import { knownAt, currentEnd, unknownEndpoint, type Interval, type Person } from '../src/types.js';

describe('endpoint constructors', () => {
  it('builds a known endpoint from year and month', () => {
    expect(knownAt(2018, 3)).toEqual({ kind: 'known', at: { year: 2018, month: 3 } });
  });

  it('builds a known endpoint from year alone', () => {
    expect(knownAt(2018)).toEqual({ kind: 'known', at: { year: 2018 } });
  });

  it('exposes singleton current and unknown endpoints', () => {
    expect(currentEnd).toEqual({ kind: 'current' });
    expect(unknownEndpoint).toEqual({ kind: 'unknown' });
  });

  it('composes an interval with mixed endpoint kinds', () => {
    const i: Interval = { start: knownAt(2018, 1), end: unknownEndpoint };
    expect(i.start.kind).toBe('known');
    expect(i.end.kind).toBe('unknown');
  });

  it('accepts a minimal person with no stints or educations', () => {
    const p: Person = {
      id: 'p1',
      linkedinId: null,
      linkedinSlug: 'jane-doe',
      linkedinUrlRaw: 'https://www.linkedin.com/in/jane-doe/',
      name: 'Jane Doe',
      side: 'internal',
      sources: [],
      fetchedAt: '2026-07-30T00:00:00.000Z',
      possibleDuplicate: null,
      stints: [],
      educations: [],
    };
    expect(p.side).toBe('internal');
  });
});
