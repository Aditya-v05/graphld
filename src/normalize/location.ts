import type { Location_ } from '../types.js';

/**
 * Where somebody sat during one job, parsed from LinkedIn's free-text position location.
 *
 * This exists because a recorded decision to skip co-location rested on an observation that
 * is no longer true. The note in `scoreEntity` reads: "a live probe showed
 * `experience[].location` arriving null, so the factor would rarely have fired on real data".
 * Measured across the cache: 98,780 of 141,540 positions carry one — 69.8%.
 *
 * The other objection in that note was sound and is respected here. Remote work makes a
 * shared city a weak proxy, so co-location narrows the pool rather than asserting a
 * relationship: it is a factor on an existing edge, never evidence of one on its own.
 *
 * The value of it is concrete. Salesforce has 88,719 people, and nothing in the model could
 * distinguish an account executive in San Francisco from a solution engineer in Dublin — both
 * scored as "at Salesforce". The position location says Boston, Dublin and Toronto outright,
 * and unlike the profile-level location it describes where they sat AT THE TIME rather than
 * where they live now.
 */

/**
 * Metro decorations LinkedIn adds around a city name. One city arrives under many spellings —
 * "Toronto, Ontario, Canada" (5,352), "Toronto, Canada Area" (2,248) and "Greater Toronto
 * Area, Canada" (2,020) are all Toronto, and a naive string compare treats them as three
 * different places.
 */
const METRO_NOISE = [
  /^greater\s+/i,
  /\s+metropolitan\s+area$/i,
  /\s+bay\s+area$/i,
  /\s+area$/i,
  /\s+region$/i,
  /\s+city\s+metropolitan$/i,
];

/**
 * Country and country-like tokens. A position reading only "United States" or "India" — 1,184
 * and 887 occurrences — says nothing about co-location, and treating it as a city would match
 * every American to every other American.
 */
const COUNTRY_ONLY: ReadonlySet<string> = new Set([
  'united states', 'united states of america', 'usa', 'us', 'united kingdom', 'uk',
  'india', 'canada', 'australia', 'germany', 'france', 'spain', 'italy', 'netherlands',
  'ireland', 'poland', 'brazil', 'mexico', 'japan', 'china', 'singapore', 'israel',
  'switzerland', 'sweden', 'norway', 'denmark', 'finland', 'belgium', 'portugal',
  'romania', 'ukraine', 'argentina', 'colombia', 'chile', 'south africa', 'new zealand',
  'philippines', 'indonesia', 'vietnam', 'thailand', 'malaysia', 'south korea', 'korea',
  'remote', 'worldwide', 'global', 'europe', 'emea', 'apac', 'americas', 'north america',
]);

/** "New York City" and "New York" are one place; so are "Bengaluru" and "Bangalore". */
const CITY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['new york city', 'new york'], ['nyc', 'new york'],
  ['bangalore', 'bengaluru'], ['bombay', 'mumbai'], ['calcutta', 'kolkata'],
  ['madras', 'chennai'], ['gurgaon', 'gurugram'],
  ['sf', 'san francisco'], ['san francisco bay', 'san francisco'],
  ['washington dc', 'washington'], ['washington d c', 'washington'],
]);

function clean(s: string): string {
  let t = s.toLowerCase().trim();
  for (const re of METRO_NOISE) t = t.replace(re, '');
  t = t.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return CITY_ALIASES.get(t) ?? t;
}

/**
 * Parse a free-text position location.
 *
 * Returns null when the text names no city — a bare country, "Remote", or an empty string.
 * That is deliberate: an unknown location must stay unknown rather than collapse into a
 * bucket that matches everybody in the country.
 *
 * A position can name more than one place — "San Francisco, CA - Boston, MA" is a real value
 * on a distributed role — and `cityTokens` returns all of them so a match can be checked
 * against any.
 */
export function parseLocation(raw: string | null | undefined): Location_ | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) return null;

  const city = clean(parts[0] ?? '');
  if (city === '' || COUNTRY_ONLY.has(city)) return null;

  const region = parts.length > 1 ? (parts[1] ?? null) : null;
  const country = parts.length > 2 ? (parts[parts.length - 1] ?? null) : null;
  return { city, region, country };
}

/**
 * Every city a position's location text mentions, normalised.
 *
 * A distributed role legitimately lists two — "San Francisco, CA - Boston, MA" — and somebody
 * who sat in both should match a colleague in either.
 */
export function cityTokens(raw: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (typeof raw !== 'string') return out;
  // Split on the separators LinkedIn uses between two places, not on the comma that
  // separates a city from its region.
  for (const chunk of raw.split(/\s+[-–—/]\s+|\s+and\s+/i)) {
    const parsed = parseLocation(chunk);
    if (parsed !== null && parsed.city !== null) out.add(parsed.city);
  }
  return out;
}

export type LocationRelation = 'same_city' | 'different_city' | 'unknown';

/**
 * Were these two positions in the same place?
 *
 * `unknown` whenever either side has no city, and that is the common case — it must be
 * neutral rather than treated as a mismatch, or every position without a location would be
 * penalised for the provider's silence.
 */
export function locationRelation(
  a: string | null | undefined,
  b: string | null | undefined,
): LocationRelation {
  const ca = cityTokens(a);
  const cb = cityTokens(b);
  if (ca.size === 0 || cb.size === 0) return 'unknown';
  for (const c of ca) if (cb.has(c)) return 'same_city';
  return 'different_city';
}
