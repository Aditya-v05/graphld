import { currentEnd, knownAt, unknownEndpoint, type Endpoint, type Interval } from '../types.js';

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};

const PRESENT = new Set(['present', 'current', 'now', 'ongoing', 'till date', 'to date']);

/** Plausibility window. Outside it, treat as unparsed rather than as a date. */
const MIN_YEAR = 1950;
const MAX_YEAR = 2035;

function validYear(y: number): boolean {
  return Number.isInteger(y) && y >= MIN_YEAR && y <= MAX_YEAR;
}

/**
 * A provider month field, which is not always a number. HarvestAPI sends the
 * English month *name* in the structured date object — `{ month: 'May', year:
 * 2022, text: 'May 2022' }` — and only accepting `typeof === 'number'` silently
 * discarded it.
 *
 * The cost of that was far worse than lost precision. `overlapMonths`
 * deliberately resolves a year-only interval to its shortest possible span (a
 * December start, a January end) so ambiguity can never inflate an overlap. A
 * dropped month therefore turned a real May 2022 - Aug 2023 shared stint into a
 * 1-month one, and dragged in two year-only confidence penalties on top.
 *
 * Numeric strings ('5', '05') are accepted for the same reason: same defect
 * class, and `fromParts` range-checks the result anyway, so anything
 * unrecognised degrades to year-only rather than becoming a wrong month.
 */
function monthValue(raw: unknown): number | null {
  if (typeof raw === 'number') return raw;
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === '') return null;
  const named = MONTHS[s];
  if (named !== undefined) return named;
  return /^\d{1,2}$/.test(s) ? Number(s) : null;
}

function fromParts(year: number, month?: number | null): Endpoint {
  if (!validYear(year)) return unknownEndpoint;
  if (month !== null && month !== undefined && Number.isInteger(month) && month >= 1 && month <= 12) {
    return knownAt(year, month);
  }
  return knownAt(year);
}

/**
 * Any provider date representation → an endpoint. Anything not confidently
 * parseable becomes `unknown`, which degrades overlap confidence downstream
 * rather than inventing a date.
 */
export function parseEndpoint(raw: unknown): Endpoint {
  if (raw === null || raw === undefined) return unknownEndpoint;

  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    // `year` gets the same string tolerance as `month`: a provider that sends
    // one as a string tends to send both that way, and `fromParts` validates
    // the plausibility window regardless.
    const yRaw = o['year'];
    const y =
      typeof yRaw === 'number'
        ? yRaw
        : typeof yRaw === 'string' && /^\d{4}$/.test(yRaw.trim())
          ? Number(yRaw.trim())
          : undefined;
    if (y !== undefined) {
      return fromParts(y, monthValue(o['month']));
    }
    // HarvestAPI expresses an ongoing role as `endDate: { text: 'Present' }` —
    // an object carrying no year at all. Returning unknown here would mean no
    // affiliation is ever recognised as current, which silently disables the
    // present-day colleague edge and with it every two-hop path. So fall through
    // to the string parser, which already maps 'Present' to a current endpoint.
    if (typeof o['text'] === 'string') return parseEndpoint(o['text']);
    return unknownEndpoint;
  }

  if (typeof raw === 'number') return fromParts(raw);
  if (typeof raw !== 'string') return unknownEndpoint;

  const s = raw.trim().toLowerCase();
  if (s === '') return unknownEndpoint;
  if (PRESENT.has(s)) return currentEnd;

  // ISO-like: 2018-03, 2018-03-15
  const iso = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(s);
  if (iso) return fromParts(Number(iso[1]), Number(iso[2]));

  // "jan 2018" / "january 2018"
  const monthFirst = /^([a-z]+)\.?\s+(\d{4})$/.exec(s);
  if (monthFirst) {
    const m = MONTHS[monthFirst[1]!];
    if (m !== undefined) return fromParts(Number(monthFirst[2]), m);
    return unknownEndpoint;
  }

  // "2018 jan"
  const yearFirst = /^(\d{4})\s+([a-z]+)\.?$/.exec(s);
  if (yearFirst) {
    const m = MONTHS[yearFirst[2]!];
    if (m !== undefined) return fromParts(Number(yearFirst[1]), m);
    return fromParts(Number(yearFirst[1]));
  }

  // bare year
  const bare = /^(\d{4})$/.exec(s);
  if (bare) return fromParts(Number(bare[1]));

  return unknownEndpoint;
}

export function parseInterval(rawStart: unknown, rawEnd: unknown): Interval {
  return { start: parseEndpoint(rawStart), end: parseEndpoint(rawEnd) };
}

/** Education periods arrive as one string: "2014 - 2018", "2014–2018", "2018". */
export function parseYearRange(period: unknown): Interval {
  if (typeof period !== 'string') return { start: unknownEndpoint, end: unknownEndpoint };
  const years = period.match(/\d{4}/g);
  if (!years || years.length === 0) return { start: unknownEndpoint, end: unknownEndpoint };
  const start = parseEndpoint(years[0]);
  const end = years.length > 1 ? parseEndpoint(years[1]) : unknownEndpoint;
  return { start, end };
}
