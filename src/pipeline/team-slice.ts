/**
 * Turning a job title into a team query, for slicing one department out of a huge company.
 *
 * Pure. The point is to avoid fetching a bank.
 *
 * Measured: Citi has 139,754 people in Apollo. Filtering by department gets that to 20,196
 * — still unaffordable and still a near-worthless edge, because a shared 20,000-person
 * function is barely evidence that two people know each other. Filtering by the target's
 * own title phrase gets it to 407, and a shared *named* unit is small enough to mean
 * something. 96% of titles on the account list that motivated this name a team or domain,
 * so the phrase is usually there to be extracted.
 *
 * An earlier idea was to skip this entirely and ask Apollo for people who already share
 * history with our side — its `q_keywords` looked like it might reach past employers and
 * schools. It does not: searching Citi for "Middlebury College" returned one person whose
 * CURRENT title mentions it, and "Nuance Communications" and "Digitas" returned nothing.
 * Apollo's free text covers the current title and headline only, so the team slice has to
 * be fetched and read.
 */

/**
 * Rank, grade and scope words. These describe where someone sits in a hierarchy, not what
 * they work on, so they are exactly what must come out before the remainder can be used as
 * a team name.
 */
const RANK_WORDS = new Set([
  'senior', 'sr', 'snr', 'junior', 'jr', 'lead', 'leader', 'principal', 'staff', 'chief',
  'head', 'vice', 'president', 'vp', 'svp', 'evp', 'avp', 'director', 'manager', 'management',
  'associate', 'assistant', 'executive', 'global', 'group', 'deputy', 'officer', 'partner',
  'managing', 'general', 'regional', 'area', 'corporate', 'enterprise', 'national',
  'interim', 'acting', 'retired', 'former', 'co', 'cofounder', 'founder', 'owner',
  'specialist', 'consultant', 'analyst', 'coordinator', 'supervisor', 'administrator',
]);

/** Structural filler that carries no team meaning. */
const STOP_WORDS = new Set(['of', 'the', 'and', 'for', 'at', 'in', 'to', 'a', 'an', 'on', 'with']);

/**
 * Abbreviations worth keeping even though they are short, because they name real units.
 * Without this, a two-character filter throws away the whole meaning of "IT Audit".
 */
const KEEP_SHORT = new Set(['it', 'ai', 'ml', 'hr', 'qa', 'ux', 'ui', 'bi', 'erp', 'crm', 'api', 'sre', 'dev']);

function words(title: string): string[] {
  return title
    .toLowerCase()
    // Titles are full of separators that join two independent descriptions:
    // "Principal Architect | IT Director | Cloud Development".
    .replace(/[|/(),;:—–]/g, ' ')
    .replace(/[^a-z0-9&\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((w) => w !== '' && w !== '&');
}

/**
 * The team phrases to query, most specific first.
 *
 * Returns an empty array when the title is pure rank — "Vice President", "Chief Information
 * Officer" reduced to nothing usable — in which case the caller has no team to slice on and
 * should fall back to the department filter or skip the target rather than fetch a bank.
 */
export function teamQueries(jobTitle: string): string[] {
  const kept: string[] = [];
  for (const w of words(jobTitle)) {
    if (RANK_WORDS.has(w) || STOP_WORDS.has(w)) continue;
    if (w.length <= 2 && !KEEP_SHORT.has(w)) continue;
    if (/^\d+$/.test(w)) continue;
    kept.push(w);
  }
  if (kept.length === 0) return [];

  // Deduplicate while preserving order — "Director, Engineering, Transformation" style
  // titles repeat words, and a repeated term adds nothing to a contains-match.
  const uniq = [...new Set(kept)];

  const out: string[] = [];
  // The full phrase is the most specific query. Beyond three words a contains-match starts
  // returning nothing, so the phrase is capped and a shorter fallback is offered.
  if (uniq.length >= 2) out.push(uniq.slice(0, 3).join(' '));
  if (uniq.length >= 2) out.push(uniq.slice(0, 2).join(' '));
  out.push(uniq[0]!);
  return [...new Set(out)];
}

/**
 * Apollo department values, keyed by the words a title uses.
 *
 * These are Apollo's own identifiers and they are not guessable — `engineering` returns
 * zero results, while `master_engineering_technical` returns 20,196 for Citi and
 * `information_technology` returns 2,484. Verified live against three domains.
 *
 * Used only as a coarse backstop when `teamQueries` finds no phrase at all.
 */
export const APOLLO_DEPARTMENTS: ReadonlyMap<string, string> = new Map([
  ['engineering', 'master_engineering_technical'],
  ['engineer', 'master_engineering_technical'],
  ['software', 'master_engineering_technical'],
  ['technology', 'information_technology'],
  ['technical', 'information_technology'],
  ['it', 'information_technology'],
  ['data', 'master_engineering_technical'],
  ['platform', 'master_engineering_technical'],
  ['infrastructure', 'information_technology'],
  ['cloud', 'information_technology'],
  ['security', 'information_technology'],
  ['cyber', 'information_technology'],
  ['product', 'master_product'],
  ['finance', 'master_finance'],
  ['operations', 'master_operations'],
  ['marketing', 'master_marketing'],
  ['sales', 'master_sales'],
]);

/** The coarse department for a title, or null when nothing maps. */
export function apolloDepartment(jobTitle: string): string | null {
  for (const w of words(jobTitle)) {
    const dept = APOLLO_DEPARTMENTS.get(w);
    if (dept !== undefined) return dept;
  }
  return null;
}
