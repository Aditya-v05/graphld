import { parseEndpoint } from '../normalize/dates.js';
import { toCompanyDetails } from '../normalize/company.js';
import { isRecruitingPage } from '../entities.js';

/**
 * Minimal shape of the two providers this module needs. Not the concrete
 * `HarvestClient`/`ApolloClient` classes: keeping this to the two methods
 * actually used lets a test inject a bare fake without an `as unknown as`
 * cast.
 */
export interface ResolveCompanyDeps {
  harvest: {
    profiles(urls: string[]): Promise<unknown[]>;
    companyDetails(companyUrls: string[]): Promise<unknown[]>;
  };
}

export type CompanyMatchBasis = 'linkedin_page' | 'none';

export interface ResolvedCompany {
  companyName: string;
  domain: string;
  companyUrl: string;
  /**
   * `high`: the company page linked from the profile itself was fetched, so the
   * domain is LinkedIn's own answer for that exact company. `low`: the page did
   * not resolve and only the profile's display name is known, which the caller
   * should surface rather than index against silently.
   */
  confidence: 'high' | 'low';
  matchedBy: CompanyMatchBasis;
  /** Employees per the company page, or null when the page did not resolve. */
  headcount: number | null;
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
  const candidates: CurrentEmployer[] = [];

  for (const raw of toArray(profile['currentPosition'])) {
    const pos = toRecord(raw);
    const companyName = asString(pos['companyName']);
    if (companyName) candidates.push({ companyName, companyLinkedinUrl: asString(pos['companyLinkedinUrl']) });
  }
  for (const raw of toArray(profile['experience'])) {
    const pos = toRecord(raw);
    if (parseEndpoint(pos['endDate']).kind !== 'current') continue;
    const companyName = asString(pos['companyName']);
    if (companyName) candidates.push({ companyName, companyLinkedinUrl: asString(pos['companyLinkedinUrl']) });
  }
  if (candidates.length === 0) return null;

  // A recruiting page is not an employer. Kirk Tamaddon's first current position is
  // "...Physician Careers" — 384 followers of a jobs page — while his real employer,
  // the medical group of several thousand physicians, sits further down the SAME
  // profile. Taking the first position attached the wrong company, wrong headcount
  // and wrong colleagues.
  return candidates.find((c) => !isRecruitingPage(c.companyName)) ?? candidates[0]!;
}

/**
 * Derive a company (name, domain, headcount) from one LinkedIn profile.
 *
 * Two steps, both keyed on LinkedIn's own identifiers rather than on a name:
 *
 * 1. Scrape the one profile to get the current employer's `companyLinkedinUrl` —
 *    LinkedIn's canonical link to that exact company page.
 * 2. Fetch that page for its `website` and `employeeCount`.
 *
 * This deliberately does not use Apollo's company-name search, which was the
 * previous route and cannot find some of the best-known companies: "Brex" returns
 * *PT BREXA Raya Indonesia* and *Brex Technologies LLC*, "ServiceNow" returns only
 * its AI-research and early-careers sub-pages, "Monaco" returns *APM Monaco*, and
 * "Huntd" returns *Huntd Recruit* — an Australian recruiting firm. Indexing the
 * wrong company is silent and total, so a name search is not an acceptable way to
 * establish identity. Following the profile's own link cannot pick a different
 * company, only fail to resolve.
 *
 * See docs/provider-shapes.md for the measured comparison.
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

  const pageUrl = employer.companyLinkedinUrl;
  if (pageUrl === null) {
    // A profile naming an employer with no link to its page. The name alone is
    // not enough to establish a domain, and guessing one is how the wrong
    // company gets indexed, so this is reported rather than resolved.
    return {
      companyName: employer.companyName,
      domain: '',
      companyUrl: '',
      confidence: 'low',
      matchedBy: 'none',
      headcount: null,
    };
  }

  const details = await deps.harvest.companyDetails([pageUrl]);
  const d = details.length > 0 ? toCompanyDetails(details[0]) : null;
  if (d === null || d.domain === null) {
    return {
      companyName: d?.name ?? employer.companyName,
      domain: '',
      companyUrl: pageUrl,
      confidence: 'low',
      matchedBy: 'none',
      headcount: d?.headcount ?? null,
    };
  }

  return {
    companyName: d.name ?? employer.companyName,
    domain: d.domain,
    companyUrl: pageUrl,
    confidence: 'high',
    matchedBy: 'linkedin_page',
    headcount: d.headcount,
  };
}
