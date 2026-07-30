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

describe('parseEndpoint — a month name in the structured object', () => {
  it('reads the English month name HarvestAPI actually sends', () => {
    // The exact live shape, from Mohan Sundar's Layerup position. Accepting only
    // a numeric month discarded this, and because overlapMonths squeezes a
    // year-only interval to its shortest span, a real 15-month shared stint was
    // reported as a 1-month one.
    expect(parseEndpoint({ month: 'May', year: 2022, text: 'May 2022' })).toEqual({
      kind: 'known', at: { year: 2022, month: 5 },
    });
    expect(parseEndpoint({ month: 'Aug', year: 2023, text: 'Aug 2023' })).toEqual({
      kind: 'known', at: { year: 2023, month: 8 },
    });
  });

  it('accepts full names and mixed case', () => {
    expect(parseEndpoint({ month: 'September', year: 2019 })).toEqual({
      kind: 'known', at: { year: 2019, month: 9 },
    });
    expect(parseEndpoint({ month: 'jAnUaRy', year: 2019 })).toEqual({
      kind: 'known', at: { year: 2019, month: 1 },
    });
  });

  it('accepts a numeric string month', () => {
    expect(parseEndpoint({ month: '05', year: 2022 })).toEqual({
      kind: 'known', at: { year: 2022, month: 5 },
    });
    expect(parseEndpoint({ month: '12', year: 2022 })).toEqual({
      kind: 'known', at: { year: 2022, month: 12 },
    });
  });

  it('accepts a four-digit string year', () => {
    expect(parseEndpoint({ month: 'Mar', year: '2021' })).toEqual({
      kind: 'known', at: { year: 2021, month: 3 },
    });
  });

  it('degrades an unusable month to year-only rather than inventing one', () => {
    // Year-only is the honest answer here; a wrong month would be scored as if
    // it were known, which is strictly worse than a penalised unknown.
    expect(parseEndpoint({ month: 'Smarch', year: 2022 })).toEqual({ kind: 'known', at: { year: 2022 } });
    expect(parseEndpoint({ month: 13, year: 2022 })).toEqual({ kind: 'known', at: { year: 2022 } });
    expect(parseEndpoint({ month: 0, year: 2022 })).toEqual({ kind: 'known', at: { year: 2022 } });
    expect(parseEndpoint({ month: null, year: 2022 })).toEqual({ kind: 'known', at: { year: 2022 } });
  });
});
