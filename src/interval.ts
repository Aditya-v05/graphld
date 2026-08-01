import type { Endpoint, Interval, Overlap, YearMonth } from './types.js';

const YEAR_ONLY_PENALTY = 0.9;
const UNKNOWN_START_PENALTY = 0.6;
const UNKNOWN_END_PENALTY = 0.55;
/** Median tenure assumed for an unknown end. Explicit, penalised, never silent. */
const ASSUMED_TENURE_MONTHS = 24;

/** Inverse of `toMonthIndex`, for reporting a computed window back as a date. */
export function fromMonthIndex(idx: number): YearMonth {
  const month = ((idx - 1) % 12) + 1;
  return { year: Math.floor((idx - month) / 12), month };
}

export function toMonthIndex(ym: YearMonth): number {
  return ym.year * 12 + (ym.month ?? 1);
}

type Resolved = { at: number; penalty: number };

function resolveStartEndpoint(e: Endpoint, fallbackStart: number): Resolved {
  if (e.kind === 'known') {
    if (e.at.month === undefined) {
      // Year only: assume December — the latest possible start, minimising overlap.
      return { at: e.at.year * 12 + 12, penalty: YEAR_ONLY_PENALTY };
    }
    return { at: toMonthIndex(e.at), penalty: 1 };
  }
  // A `current` start is nonsensical; treat as unknown.
  return { at: fallbackStart, penalty: UNKNOWN_START_PENALTY };
}

function resolveEndEndpoint(e: Endpoint, start: number, now: YearMonth): Resolved {
  if (e.kind === 'current') return { at: toMonthIndex(now), penalty: 1 };
  if (e.kind === 'known') {
    if (e.at.month === undefined) {
      // Year only: assume January — the earliest possible end, minimising overlap.
      return { at: e.at.year * 12 + 1, penalty: YEAR_ONLY_PENALTY };
    }
    return { at: toMonthIndex(e.at), penalty: 1 };
  }
  return { at: start + ASSUMED_TENURE_MONTHS, penalty: UNKNOWN_END_PENALTY };
}

/**
 * An affiliation with neither a known start nor a known end carries no evidence
 * of temporal co-presence. It must never be resolved into a concrete window:
 * doing so manufactures a shared-employment overlap that never happened. Callers
 * report it as untimed and let the size-gated gap factor decide its worth.
 */
function isUntimed(i: Interval): boolean {
  return i.start.kind === 'unknown' && i.end.kind === 'unknown';
}

/**
 * Intersect two intervals. Returns whole months of overlap plus a confidence in
 * (0,1] reflecting how much of the input was actually known. Endpoint ambiguity
 * always shortens the intersection — the failure mode being guarded against is
 * inflated overlap, never missed overlap.
 */
export function overlapMonths(a: Interval, b: Interval, now: YearMonth): Overlap {
  // Untimed on either side: no evidence of co-presence. Zero months, and the
  // confidence records how little we knew.
  if (isUntimed(a) || isUntimed(b)) {
    return { months: 0, confidence: UNKNOWN_START_PENALTY * UNKNOWN_END_PENALTY, from: null, to: null };
  }

  // Resolve the interval with the more certain start first, so an unknown start
  // has a concrete fallback to borrow.
  const aStartKnown = a.start.kind === 'known';
  const bStartKnown = b.start.kind === 'known';

  const nowIdx = toMonthIndex(now);
  const seedA = aStartKnown ? resolveStartEndpoint(a.start, nowIdx).at : null;
  const seedB = bStartKnown ? resolveStartEndpoint(b.start, nowIdx).at : null;

  const aStart = resolveStartEndpoint(a.start, seedB ?? nowIdx);
  const bStart = resolveStartEndpoint(b.start, seedA ?? nowIdx);
  const aEnd = resolveEndEndpoint(a.end, aStart.at, now);
  const bEnd = resolveEndEndpoint(b.end, bStart.at, now);

  const confidence =
    aStart.penalty * aEnd.penalty * bStart.penalty * bEnd.penalty;

  const lo = Math.max(aStart.at, bStart.at);
  const hi = Math.min(aEnd.at, bEnd.at);
  const months = Math.max(0, hi - lo);

  return {
    months,
    confidence,
    // The window only exists when the intervals actually meet.
    from: months > 0 ? fromMonthIndex(lo) : null,
    to: months > 0 ? fromMonthIndex(hi) : null,
  };
}

/**
 * Whole months separating two intervals that do not intersect; `0` when they do;
 * `null` when the endpoints needed to establish separation are unknown.
 *
 * This is what makes sequential affiliations usable: A left a 30-person startup
 * in 2019 and X joined in 2020, so they never met — but alumni of tiny entities
 * know *of* each other and an introduction still lands. Scoring applies a
 * size-gated penalty to this number; matching does not filter on it.
 *
 * Returning `null` rather than a number is the correctness-critical part. A
 * separation is only computable from endpoints we actually have: to know A ended
 * before B began we need A's end and B's start. Substituting the current date or
 * the counterpart's dates for a missing endpoint invents a gap, and an invented
 * gap is as damaging as an invented overlap.
 */
export function gapMonths(a: Interval, b: Interval, now: YearMonth): number | null {
  if (isUntimed(a) || isUntimed(b)) return null;

  const nowIdx = toMonthIndex(now);
  const candidates: number[] = [];

  // Did A end before B began? Needs A's end and B's start.
  if (a.end.kind !== 'unknown' && b.start.kind !== 'unknown') {
    const aStart = resolveStartEndpoint(a.start, nowIdx).at;
    const aEnd = resolveEndEndpoint(a.end, aStart, now).at;
    const bStart = resolveStartEndpoint(b.start, nowIdx).at;
    candidates.push(bStart - aEnd);
  }

  // Did B end before A began? Needs B's end and A's start.
  if (b.end.kind !== 'unknown' && a.start.kind !== 'unknown') {
    const bStart = resolveStartEndpoint(b.start, nowIdx).at;
    const bEnd = resolveEndEndpoint(b.end, bStart, now).at;
    const aStart = resolveStartEndpoint(a.start, nowIdx).at;
    candidates.push(aStart - bEnd);
  }

  if (candidates.length === 0) return null;
  return Math.max(0, ...candidates);
}

/** Whole years since the interval ended. `0` if ongoing, `null` if unknowable. */
export function endedYearsAgo(i: Interval, now: YearMonth): number | null {
  if (i.end.kind === 'current') return 0;
  if (i.end.kind === 'unknown') return null;
  const months = toMonthIndex(now) - toMonthIndex(i.end.at);
  return Math.max(0, Math.floor(months / 12));
}

export function startYear(i: Interval): number | null {
  return i.start.kind === 'known' ? i.start.at.year : null;
}
