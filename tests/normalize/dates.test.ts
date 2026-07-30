import { describe, it, expect } from 'vitest';
import { parseEndpoint, parseInterval, parseYearRange } from '../../src/normalize/dates.js';

describe('parseEndpoint — structured objects', () => {
  it('reads a year and month object', () => {
    expect(parseEndpoint({ year: 2018, month: 3 })).toEqual({ kind: 'known', at: { year: 2018, month: 3 } });
  });

  it('reads a year-only object', () => {
    expect(parseEndpoint({ year: 2018 })).toEqual({ kind: 'known', at: { year: 2018 } });
  });

  it('ignores a zero or null month', () => {
    expect(parseEndpoint({ year: 2018, month: 0 })).toEqual({ kind: 'known', at: { year: 2018 } });
    expect(parseEndpoint({ year: 2018, month: null })).toEqual({ kind: 'known', at: { year: 2018 } });
  });
});

describe('parseEndpoint — strings', () => {
  it('reads "Jan 2018" and "January 2018"', () => {
    expect(parseEndpoint('Jan 2018')).toEqual({ kind: 'known', at: { year: 2018, month: 1 } });
    expect(parseEndpoint('January 2018')).toEqual({ kind: 'known', at: { year: 2018, month: 1 } });
  });

  it('reads every month abbreviation', () => {
    expect(parseEndpoint('Dec 2020')).toEqual({ kind: 'known', at: { year: 2020, month: 12 } });
    expect(parseEndpoint('Sep 2020')).toEqual({ kind: 'known', at: { year: 2020, month: 9 } });
    expect(parseEndpoint('Sept 2020')).toEqual({ kind: 'known', at: { year: 2020, month: 9 } });
  });

  it('reads a bare year', () => {
    expect(parseEndpoint('2018')).toEqual({ kind: 'known', at: { year: 2018 } });
  });

  it('reads iso-like strings', () => {
    expect(parseEndpoint('2018-03')).toEqual({ kind: 'known', at: { year: 2018, month: 3 } });
    expect(parseEndpoint('2018-03-15')).toEqual({ kind: 'known', at: { year: 2018, month: 3 } });
  });

  it('reads present markers as current', () => {
    expect(parseEndpoint('Present')).toEqual({ kind: 'current' });
    expect(parseEndpoint('present')).toEqual({ kind: 'current' });
    expect(parseEndpoint('Current')).toEqual({ kind: 'current' });
    expect(parseEndpoint('Now')).toEqual({ kind: 'current' });
  });
});

describe('parseEndpoint — unknown', () => {
  it('returns unknown for null, undefined, and empty', () => {
    expect(parseEndpoint(null)).toEqual({ kind: 'unknown' });
    expect(parseEndpoint(undefined)).toEqual({ kind: 'unknown' });
    expect(parseEndpoint('')).toEqual({ kind: 'unknown' });
    expect(parseEndpoint('   ')).toEqual({ kind: 'unknown' });
  });

  it('returns unknown for unparseable text rather than guessing', () => {
    expect(parseEndpoint('sometime around then')).toEqual({ kind: 'unknown' });
    expect(parseEndpoint({ nope: true })).toEqual({ kind: 'unknown' });
  });

  it('rejects implausible years', () => {
    expect(parseEndpoint('1492')).toEqual({ kind: 'unknown' });
    expect(parseEndpoint('3021')).toEqual({ kind: 'unknown' });
  });
});

describe('parseInterval', () => {
  it('combines both endpoints', () => {
    expect(parseInterval('Jan 2018', 'Mar 2020')).toEqual({
      start: { kind: 'known', at: { year: 2018, month: 1 } },
      end: { kind: 'known', at: { year: 2020, month: 3 } },
    });
  });

  it('treats a missing end as unknown, not as current', () => {
    expect(parseInterval('Jan 2018', null).end).toEqual({ kind: 'unknown' });
  });

  it('reads an explicit present end as current', () => {
    expect(parseInterval('Jan 2018', 'Present').end).toEqual({ kind: 'current' });
  });
});

describe('parseYearRange', () => {
  it('splits a hyphenated year range', () => {
    expect(parseYearRange('2014 - 2018')).toEqual({
      start: { kind: 'known', at: { year: 2014 } },
      end: { kind: 'known', at: { year: 2018 } },
    });
  });

  it('handles an en dash and missing spaces', () => {
    expect(parseYearRange('2014–2018')).toEqual({
      start: { kind: 'known', at: { year: 2014 } },
      end: { kind: 'known', at: { year: 2018 } },
    });
  });

  it('handles a single year as both endpoints unknown-ended', () => {
    const r = parseYearRange('2018');
    expect(r.start).toEqual({ kind: 'known', at: { year: 2018 } });
    expect(r.end).toEqual({ kind: 'unknown' });
  });

  it('returns both unknown for unusable input', () => {
    expect(parseYearRange(null)).toEqual({ start: { kind: 'unknown' }, end: { kind: 'unknown' } });
    expect(parseYearRange('no dates here')).toEqual({ start: { kind: 'unknown' }, end: { kind: 'unknown' } });
  });
});

describe('parseEndpoint — HarvestAPI object shapes, confirmed from a live probe', () => {
  it('reads a year-bearing object and ignores its text field', () => {
    expect(parseEndpoint({ year: 2000, text: '2000' })).toEqual({
      kind: 'known', at: { year: 2000 },
    });
    expect(parseEndpoint({ year: 2018, month: 3, text: 'Mar 2018' })).toEqual({
      kind: 'known', at: { year: 2018, month: 3 },
    });
  });

  it('reads an ongoing role expressed as { text: Present } with no year', () => {
    // Harvest's real shape for a current position. Returning unknown here would
    // mean no affiliation is ever current, which disables the colleague edge and
    // every two-hop path along with it.
    expect(parseEndpoint({ text: 'Present' })).toEqual({ kind: 'current' });
    expect(parseEndpoint({ text: 'present' })).toEqual({ kind: 'current' });
  });

  it('reads a date carried only in the text field', () => {
    expect(parseEndpoint({ text: 'Mar 2020' })).toEqual({
      kind: 'known', at: { year: 2020, month: 3 },
    });
    expect(parseEndpoint({ text: '2016' })).toEqual({ kind: 'known', at: { year: 2016 } });
  });

  it('still returns unknown for an object with neither year nor usable text', () => {
    expect(parseEndpoint({ text: 'sometime' })).toEqual({ kind: 'unknown' });
    expect(parseEndpoint({ nope: true })).toEqual({ kind: 'unknown' });
    expect(parseEndpoint({})).toEqual({ kind: 'unknown' });
  });
});
