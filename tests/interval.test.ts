import { describe, it, expect } from 'vitest';
import { overlapMonths, gapMonths, endedYearsAgo, startYear, toMonthIndex } from '../src/interval.js';
import { knownAt, currentEnd, unknownEndpoint, type Interval } from '../src/types.js';

const NOW = { year: 2026, month: 7 };

const iv = (s: Interval['start'], e: Interval['end']): Interval => ({ start: s, end: e });

describe('toMonthIndex', () => {
  it('treats a missing month as January', () => {
    expect(toMonthIndex({ year: 2020 })).toBe(2020 * 12 + 1);
  });

  it('is monotonic across a year boundary', () => {
    expect(toMonthIndex({ year: 2021, month: 1 })).toBeGreaterThan(toMonthIndex({ year: 2020, month: 12 }));
  });
});

describe('overlapMonths — fully known intervals', () => {
  it('computes a partial overlap', () => {
    const a = iv(knownAt(2018, 1), knownAt(2020, 3));
    const b = iv(knownAt(2019, 1), knownAt(2022, 1));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(14);
    expect(r.confidence).toBe(1);
  });

  it('computes containment as the inner span', () => {
    const a = iv(knownAt(2015, 1), knownAt(2025, 1));
    const b = iv(knownAt(2019, 6), knownAt(2020, 6));
    expect(overlapMonths(a, b, NOW).months).toBe(12);
  });

  it('returns zero for disjoint intervals', () => {
    const a = iv(knownAt(2010, 1), knownAt(2012, 1));
    const b = iv(knownAt(2015, 1), knownAt(2017, 1));
    expect(overlapMonths(a, b, NOW).months).toBe(0);
  });

  it('returns zero for adjacent, non-overlapping intervals', () => {
    const a = iv(knownAt(2018, 1), knownAt(2020, 1));
    const b = iv(knownAt(2020, 1), knownAt(2022, 1));
    expect(overlapMonths(a, b, NOW).months).toBe(0);
  });
});

describe('overlapMonths — current end', () => {
  it('resolves a current end to now without penalty', () => {
    const a = iv(knownAt(2024, 1), currentEnd);
    const b = iv(knownAt(2025, 1), currentEnd);
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(18);
    expect(r.confidence).toBe(1);
  });
});

describe('overlapMonths — year-only endpoints resolve pessimistically', () => {
  it('treats a year-only start as December and penalises confidence', () => {
    const a = iv(knownAt(2018), knownAt(2020, 12));
    const b = iv(knownAt(2018, 1), knownAt(2020, 12));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(24);
    expect(r.confidence).toBeCloseTo(0.9, 5);
  });

  it('treats a year-only end as January and penalises confidence', () => {
    const a = iv(knownAt(2018, 1), knownAt(2020));
    const b = iv(knownAt(2018, 1), knownAt(2020, 12));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(24);
    expect(r.confidence).toBeCloseTo(0.9, 5);
  });
});

describe('overlapMonths — unknown endpoints degrade confidence, never invent certainty', () => {
  it('resolves an unknown end to start + 24 months at 0.55 confidence', () => {
    const a = iv(knownAt(2018, 1), unknownEndpoint);
    const b = iv(knownAt(2018, 1), knownAt(2021, 1));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(24);
    expect(r.confidence).toBeCloseTo(0.55, 5);
  });

  it('resolves an unknown start to the other interval start at 0.60 confidence', () => {
    const a = iv(unknownEndpoint, knownAt(2020, 1));
    const b = iv(knownAt(2019, 1), knownAt(2021, 1));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(12);
    expect(r.confidence).toBeCloseTo(0.6, 5);
  });

  it('compounds penalties multiplicatively across both intervals', () => {
    const a = iv(knownAt(2018), unknownEndpoint);
    const b = iv(knownAt(2018, 1), knownAt(2024, 1));
    const r = overlapMonths(a, b, NOW);
    expect(r.confidence).toBeCloseTo(0.9 * 0.55, 5);
  });

  it('reports an untimed interval as zero months, never as an assumed window', () => {
    const a = iv(unknownEndpoint, unknownEndpoint);
    const b = iv(knownAt(2019, 1), knownAt(2021, 1));
    const r = overlapMonths(a, b, NOW);
    expect(r.months).toBe(0);
    expect(r.confidence).toBeLessThan(0.4);
  });

  it('reports an untimed interval as zero months even against an ongoing counterpart', () => {
    const a = iv(unknownEndpoint, unknownEndpoint);
    const b = iv(knownAt(2015, 1), currentEnd);
    expect(overlapMonths(a, b, NOW).months).toBe(0);
  });
});

describe('overlapMonths — never inflates', () => {
  it('never reports more overlap than the shorter fully-known interval', () => {
    const a = iv(knownAt(2019, 1), knownAt(2019, 7));
    const b = iv(knownAt(2010, 1), currentEnd);
    expect(overlapMonths(a, b, NOW).months).toBeLessThanOrEqual(6);
  });
});

describe('gapMonths', () => {
  it('returns zero for overlapping intervals', () => {
    const a = iv(knownAt(2018, 1), knownAt(2020, 3));
    const b = iv(knownAt(2019, 1), knownAt(2022, 1));
    expect(gapMonths(a, b, NOW)).toBe(0);
  });

  it('returns zero for containment', () => {
    const a = iv(knownAt(2015, 1), knownAt(2025, 1));
    const b = iv(knownAt(2019, 6), knownAt(2020, 6));
    expect(gapMonths(a, b, NOW)).toBe(0);
  });

  it('measures the gap when a ends before b starts', () => {
    // A leaves Mar 2019, B joins Mar 2020: never met, twelve months apart.
    const a = iv(knownAt(2016, 1), knownAt(2019, 3));
    const b = iv(knownAt(2020, 3), knownAt(2022, 1));
    expect(gapMonths(a, b, NOW)).toBe(12);
  });

  it('is symmetric', () => {
    const a = iv(knownAt(2016, 1), knownAt(2019, 3));
    const b = iv(knownAt(2020, 3), knownAt(2022, 1));
    expect(gapMonths(a, b, NOW)).toBe(gapMonths(b, a, NOW));
  });

  it('returns zero for adjacent intervals', () => {
    const a = iv(knownAt(2018, 1), knownAt(2020, 1));
    const b = iv(knownAt(2020, 1), knownAt(2022, 1));
    expect(gapMonths(a, b, NOW)).toBe(0);
  });

  it('measures a long gap across many years', () => {
    const a = iv(knownAt(2005, 1), knownAt(2007, 1));
    const b = iv(knownAt(2020, 1), knownAt(2022, 1));
    expect(gapMonths(a, b, NOW)).toBe(156);
  });

  it('uses the same pessimistic endpoint resolution as overlapMonths', () => {
    // Year-only start resolves to December, so the gap shrinks rather than grows.
    const a = iv(knownAt(2016, 1), knownAt(2019, 3));
    const yearOnly = iv(knownAt(2020), knownAt(2022, 1));
    const explicit = iv(knownAt(2020, 12), knownAt(2022, 1));
    expect(gapMonths(a, yearOnly, NOW)).toBe(gapMonths(a, explicit, NOW));
  });

  it('returns null when either side is untimed', () => {
    const a = iv(unknownEndpoint, unknownEndpoint);
    const b = iv(knownAt(2019, 1), knownAt(2021, 1));
    expect(gapMonths(a, b, NOW)).toBeNull();
    expect(gapMonths(b, a, NOW)).toBeNull();
  });

  it('does not invent a gap from an unknown start', () => {
    // A's start is simply unrecorded; they plausibly overlapped with B.
    const a = iv(unknownEndpoint, knownAt(2015, 1));
    const b = iv(knownAt(2010, 1), knownAt(2020, 1));
    expect(gapMonths(a, b, NOW)).toBe(0);
  });

  it('still measures a real gap when one side has an unknown start', () => {
    const a = iv(unknownEndpoint, knownAt(2015, 1));
    const b = iv(knownAt(2019, 1), knownAt(2021, 1));
    expect(gapMonths(a, b, NOW)).toBe(48);
  });

  it('measures a gap from two known facts even when one start is unknown', () => {
    // B left Jan 2016, A arrived Jan 2018. B's start is unrecorded and irrelevant:
    // you do not need to know when B joined to know they had left 24 months earlier.
    const a = iv(knownAt(2018, 1), unknownEndpoint);
    const b = iv(unknownEndpoint, knownAt(2016, 1));
    expect(gapMonths(a, b, NOW)).toBe(24);
  });

  it('returns null when neither direction is computable', () => {
    // Both starts known, both ends unrecorded: there is no way to tell who left
    // first, so no separation can be established in either direction.
    const a = iv(knownAt(2018, 1), unknownEndpoint);
    const b = iv(knownAt(2016, 1), unknownEndpoint);
    expect(gapMonths(a, b, NOW)).toBeNull();
  });
});

describe('endedYearsAgo', () => {
  it('returns zero for an ongoing stint', () => {
    expect(endedYearsAgo(iv(knownAt(2020, 1), currentEnd), NOW)).toBe(0);
  });

  it('returns whole years since a known end', () => {
    expect(endedYearsAgo(iv(knownAt(2010, 1), knownAt(2020, 7)), NOW)).toBe(6);
  });

  it('returns null when the end is unknown', () => {
    expect(endedYearsAgo(iv(knownAt(2010, 1), unknownEndpoint), NOW)).toBeNull();
  });
});

describe('startYear', () => {
  it('returns the year of a known start', () => {
    expect(startYear(iv(knownAt(2018, 4), currentEnd))).toBe(2018);
  });

  it('returns null for an unknown start', () => {
    expect(startYear(iv(unknownEndpoint, currentEnd))).toBeNull();
  });
});
