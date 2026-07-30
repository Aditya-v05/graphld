import { normalizeEntityName } from '../entities.js';
import { parseEndpoint } from '../normalize/dates.js';

/**
 * Minimal shape of the two providers this module needs. Not the concrete
 * `HarvestClient`/`ApolloClient` classes: keeping this to the two methods
 * actually used lets a test inject a bare fake without an `as unknown as`
 * cast.
 */
export interface ResolveCompanyDeps {
  harvest: { profiles(urls: string[]): Promise<unknown[]> };
  apollo: { searchCompanies(name: string, opts?: { page?: number; perPage?: number }): Promise<unknown> };
}

export type CompanyMatchBasis = 'linkedin_slug' | 'name' | 'none';

export interface ResolvedCompany {
  companyName: string;
  domain: string;
  companyUrl: string;
  /**
   * `high`: the Apollo candidate was confirmed as the same company as the
   * profile's employer, either by LinkedIn identity or exact normalized name.
   * `low`: neither check matched anything Apollo returned, so the first
   * candidate was used as a best guess — the caller should show this rather
   * than index or look up against it silently.
   */
  confidence: 'high' | 'low';
  matchedBy: CompanyMatchBasis;
}

function asString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : t;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function toArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function toRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

const COMPANY_SLUG_PATH = /^\/company\/([^/;]+)/i;

/**
 * Reduce a LinkedIn *company* page url to its `/company/<slug>` identity, or
 * null. Deliberately narrower than `identity.ts`'s `canonicalSlug` — that one
 * is scoped to `/in/<slug>` profile urls and does not match `/company/...` —
 * but follows the same shape: tolerant of a missing scheme, case-insensitive,
 * percent-decoded, lowercased.
 */
function canonicalCompanySlug(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  const raw = url.trim();
  if (raw === '') return null;

  const withScheme = raw.startsWith('//')
    ? `https:${raw}`
    : /^[a-z][a-z0-9+.-]*:/i.test(raw)
      ? raw
      : `https://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;

  const m = COMPANY_SLUG_PATH.exec(parsed.pathname);
  if (!m?.[1]) return null;

  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Malformed escape: keep the raw slug rather than dropping the match.
  }
  slug = slug.toLowerCase().trim();
  return slug === '' ? null : slug;
}

interface CurrentEmployer {
  companyName: string;
  companyLinkedinUrl: string | null;
}

/**
 * The profile's current employer: `currentPosition[0]` if HarvestAPI supplied
 * one, else the first `experience[]` entry whose `endDate` parses as
 * `current` (HarvestAPI's `{ text: 'Present' }` shape — see
 * docs/provider-shapes.md). Returns null rather than guessing at a past role
 * when neither is present.
 */
function currentEmployer(profile: Record<string, unknown>): CurrentEmployer | null {
  const current = toArray(profile['currentPosition']);
  if (current.length > 0) {
    const pos = toRecord(current[0]);
    const companyName = asString(pos['companyName']);
    if (companyName) {
      return { companyName, companyLinkedinUrl: asString(pos['companyLinkedinUrl']) };
    }
  }

  for (const raw of toArray(profile['experience'])) {
    const pos = toRecord(raw);
    if (parseEndpoint(pos['endDate']).kind !== 'current') continue;
    const companyName = asString(pos['companyName']);
    if (!companyName) continue;
    return { companyName, companyLinkedinUrl: asString(pos['companyLinkedinUrl']) };
  }

  return null;
}

interface CompanyCandidate {
  name: string | null;
  domain: string | null;
  linkedinUrl: string | null;
}

/**
 * Apollo's `mixed_companies/search` candidates. Note `primary_domain`, not
 * `domain` — the people-search endpoint nests a company's domain under
 * `organization.domain`, but this endpoint's field is named differently, and
 * the two must not be confused (see docs/provider-shapes.md).
 */
function companyCandidates(raw: unknown): CompanyCandidate[] {
  const root = toRecord(raw);
  return toArray(root['organizations']).map((r) => {
    const o = toRecord(r);
    return {
      name: asString(o['name']),
      domain: asString(o['primary_domain']),
      linkedinUrl: asString(o['linkedin_url']),
    };
  });
}

/**
 * Derive a company (name, domain, LinkedIn url) from one LinkedIn profile.
 *
 * Two steps, both confirmed live (docs/provider-shapes.md):
 *
 * 1. Scrape the one profile via HarvestAPI to get the current employer's name
 *    and LinkedIn url — cheap (~$0.004/profile) but carries no domain.
 * 2. Resolve that name to a domain via Apollo's company search, which returns
 *    several candidates for one name. Preferring the first blindly would
 *    frequently pick the wrong one, so candidates are ranked:
 *      - a candidate whose `linkedin_url` canonicalises to the same company
 *        slug as step 1's `companyLinkedinUrl` — an exact identity match,
 *        not a name-similarity guess;
 *      - failing that, a candidate whose normalized name equals the
 *        profile's employer name;
 *      - failing that, the first candidate, but with `confidence: 'low'` so
 *        a wrong guess is visible rather than silent.
 */
export async function resolveCompanyFromProfile(
  deps: ResolveCompanyDeps,
  profileUrl: string,
): Promise<ResolvedCompany> {
  const profiles = await deps.harvest.profiles([profileUrl]);
  const profile = toRecord(profiles[0]);

  const employer = currentEmployer(profile);
  if (!employer) {
    throw new Error(
      `could not determine a current company for ${profileUrl}: no currentPosition and no ` +
        `experience entry with an ongoing (endDate: Present) end date`,
    );
  }

  const searchRaw = await deps.apollo.searchCompanies(employer.companyName);
  const candidates = companyCandidates(searchRaw);
  if (candidates.length === 0) {
    throw new Error(`Apollo company search returned no candidates for "${employer.companyName}"`);
  }

  const targetSlug = canonicalCompanySlug(employer.companyLinkedinUrl);
  const targetNameNorm = normalizeEntityName(employer.companyName);

  let matchedBy: CompanyMatchBasis = 'none';
  let match: CompanyCandidate | undefined;

  if (targetSlug) {
    match = candidates.find((c) => canonicalCompanySlug(c.linkedinUrl) === targetSlug);
    if (match) matchedBy = 'linkedin_slug';
  }
  if (!match) {
    match = candidates.find((c) => c.name !== null && normalizeEntityName(c.name) === targetNameNorm);
    if (match) matchedBy = 'name';
  }

  const best = match ?? candidates[0]!;
  if (!best.domain) {
    throw new Error(`Apollo candidate "${best.name ?? employer.companyName}" has no primary_domain`);
  }

  return {
    companyName: best.name ?? employer.companyName,
    domain: best.domain,
    companyUrl: best.linkedinUrl ?? employer.companyLinkedinUrl ?? '',
    confidence: match ? 'high' : 'low',
    matchedBy,
  };
}
