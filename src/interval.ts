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

/**
 * The month a year-only date resolves to: July, the middle of the year.
 *
 * This replaces a deliberately pessimistic convention — a year-only START became December
 * and a year-only END became January, the pair that minimises the computed overlap. The
 * stated reason was that the failure mode to guard against is inflated overlap, never missed
 * overlap. That is a defensible instinct and it produced a DOUBLE PENALTY, because the same
 * uncertainty is already priced by `YEAR_ONLY_PENALTY` on the interval confidence.
 *
 * Measured: two people both writing "2019 - 2021" at one employer computed to 13 months of
 * overlap at confidence 0.66, a combined time multiplier of 0.656. The same pair writing
 * "Jan 2019 - Jan 2021" computed to 24 months at confidence 1.00, a multiplier of 1.250.
 * Typing the month was worth 90% more score — which is evidence about somebody's data-entry
 * habits, not about their relationship.
 *
 * The narrow version of this was already known and patched: real YC batchmates computed to
 * ZERO months and scored 0.005, and `self_dated_kinds` fixed it by switching duration off
 * entirely for accelerator batches, cohorts and fellowships. That was an admission the double
 * penalty exists, applied to three entity kinds and left in place for every ordinary employer.
 *
 * Uncertainty belongs in exactly one place. The midpoint is the expected value of an unknown
 * month, and `intervalConfidence` carries the fact that it is a guess.
 */
const YEAR_ONLY_MIDPOINT = 7;

function resolveStartEndpoint(e: Endpoint, fallbackStart: number): Resolved {
  if (e.kind === 'known') {
    if (e.at.month === undefined) {
      // Midpoint, not the latest possible start. See YEAR_ONLY_MIDPOINT.
      return { at: e.at.year * 12 + YEAR_ONLY_MIDPOINT, penalty: YEAR_ONLY_PENALTY };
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
      // Midpoint, not the earliest possible end. See YEAR_ONLY_MIDPOINT.
      return { at: e.at.year * 12 + YEAR_ONLY_MIDPOINT, penalty: YEAR_ONLY_PENALTY };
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
