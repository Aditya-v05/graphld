import type { ResolvedCompany } from '../pipeline/resolve-company.js';

export interface IndexOverrides {
  me: string | undefined;
  domain: string | undefined;
  companyUrl: string | undefined;
}

export interface IndexTarget {
  domain: string;
  companyUrl: string;
  /** null when both overrides were supplied and resolution never ran. */
  resolved: ResolvedCompany | null;
}

/**
 * Decide the domain/companyUrl `graphld index` should use.
 *
 * `--domain` and `--company-url` are overrides: when *both* are supplied,
 * resolution is skipped entirely — no `--me` is even required — because a
 * user who already knows the right values should never be blocked by a
 * fuzzy match. Otherwise `--me` is required, resolution runs, and any single
 * override still wins for its own field (so a known-correct domain is not
 * discarded just because the company url also needed resolving).
 */
export async function resolveIndexTarget(
  overrides: IndexOverrides,
  resolve: (profileUrl: string) => Promise<ResolvedCompany>,
): Promise<IndexTarget> {
  if (overrides.domain && overrides.companyUrl) {
    return { domain: overrides.domain, companyUrl: overrides.companyUrl, resolved: null };
  }
  if (!overrides.me) {
    throw new Error('missing --me <profile url> (or supply both --domain and --company-url)');
  }
  const resolved = await resolve(overrides.me);
  return {
    domain: overrides.domain ?? resolved.domain,
    companyUrl: overrides.companyUrl ?? resolved.companyUrl,
    resolved,
  };
}

export interface LookupTarget {
  domain: string;
  /**
   * The target company's LinkedIn page url, or null when it could not be
   * established. Not merely informational: the whole-roster enrichment path
   * for small companies addresses HarvestAPI's company-employees actor by
   * company page, so without this a small company silently falls back to the
   * shortlist path.
   */
  companyUrl: string | null;
  resolved: ResolvedCompany | null;
}

/**
 * Decide the target domain and company url `graphld lookup` should use.
 * `--domain` and `--company-url` are overrides; supplying both skips
 * resolution entirely, and either one alone still wins for its own field.
 */
export async function resolveLookupTarget(
  targetUrl: string,
  domainOverride: string | undefined,
  resolve: (profileUrl: string) => Promise<ResolvedCompany>,
  companyUrlOverride?: string | undefined,
): Promise<LookupTarget> {
  if (domainOverride && companyUrlOverride) {
    return { domain: domainOverride, companyUrl: companyUrlOverride, resolved: null };
  }
  if (domainOverride) {
    return { domain: domainOverride, companyUrl: null, resolved: null };
  }
  const resolved = await resolve(targetUrl);
  return {
    domain: resolved.domain,
    companyUrl: companyUrlOverride ?? (resolved.companyUrl === '' ? null : resolved.companyUrl),
    resolved,
  };
}
