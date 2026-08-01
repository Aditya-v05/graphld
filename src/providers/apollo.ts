import { DiskCache, cacheKey } from './cache.js';
import { AuthExpiredError, ProviderError, classifyResponse } from './errors.js';
import { BROWSER_HEADERS, defaultFetcher, defaultSleep, type Fetcher } from './http.js';

const ENDPOINT = 'https://app.apollo.io/api/v1/mixed_people/search';
const COMPANY_SEARCH_ENDPOINT = 'https://app.apollo.io/api/v1/mixed_companies/search';
const MAX_ATTEMPTS = 3;

/**
 * Ceiling on roster pages when a caller does not supply its own. `config/app.toml`
 * carries the real default (`apollo.max_roster_pages`, 40 pages × 25/page — the
 * confirmed `APOLLO_MAX_PER_PAGE` ceiling below — covers a 1,000-person company);
 * this is only a backstop for direct callers — tests, scripts — that construct a
 * request without going through app config.
 */
export const DEFAULT_MAX_ROSTER_PAGES = 40;

function toRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/**
 * Field projection. Only fields graphld consumes: identity, title, org, and
 * headcount. Contact fields (email, phone) are deliberately excluded — they are
 * unused, and not requesting them avoids pulling PII we have no purpose for.
 */
export const APOLLO_FIELDS: readonly string[] = [
  'contact.id',
  'contact.name',
  'contact.first_name',
  'contact.last_name',
  'contact.title',
  'contact.linkedin_url',
  'contact.organization_id',
  'contact.organization_name',
  'contact.city',
  'contact.state',
  'contact.country',
  'contact.account.id',
  'contact.account.name',
  'contact.account.domain',
  'contact.account.linkedin_url',
  'contact.account.website_url',
  'account.estimated_num_employees',
  'account.industries',
];

/**
 * Request body for a company-roster search.
 *
 * Volatile client-only keys from the browser payload — `cacheKey`,
 * `search_session_id`, `ui_finder_random_seed`, `recommendation_config_id` —
 * are omitted: they change per request, which would defeat the response cache,
 * and they carry no server-side meaning for a filtered search.
 *
 * `q_organization_domains_list` is confirmed live as the domain-filter parameter.
 *
 * `per_page` is capped at APOLLO_MAX_PER_PAGE. Anything above it is rejected with
 * HTTP 422 `{"error":"Per Page Limit Crossed."}` — confirmed by probing 25, 50, 51,
 * 75 and 100, where only 25 succeeded. The default was 100 before that probe, which
 * meant every roster fetch failed.
 */
/**
 * Hard ceiling on `per_page` for the app session endpoint. Verified by probe:
 * 25 returns 200, and 50 upward return HTTP 422 "Per Page Limit Crossed."
 *
 * This sets the pagination arithmetic — a 813-person company needs 33 pages, not 9 —
 * so any page-budget config has to be read against 25 per page.
 */
export const APOLLO_MAX_PER_PAGE = 25;

export function peopleSearchBody(opts: {
  domain: string;
  page: number;
  perPage?: number;
  departments?: string[];
  /** Job-title contains-match, as the Apollo UI's title filter. */
  titles?: string[];
  /** Free text over the whole person record — including, we hope, past employers and schools. */
  keywords?: string;
  /** Several domains in one query, so one keyword sweep can cover every target account. */
  domains?: string[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    q_organization_domains_list: opts.domains ?? [opts.domain],
    page: opts.page,
    per_page: Math.min(opts.perPage ?? APOLLO_MAX_PER_PAGE, APOLLO_MAX_PER_PAGE),
    display_mode: 'explorer_mode',
    context: 'people-index-page',
    finder_version: 2,
    sort_ascending: false,
    sort_by_field: 'recommendations_score',
    open_factor_names: [],
    show_suggestions: false,
    include_account_engagement_stats: false,
    include_contact_engagement_stats: false,
    typed_custom_fields: [],
    fields: [...APOLLO_FIELDS],
  };
  if (opts.departments && opts.departments.length > 0) {
    body['person_department_or_subdepartments'] = opts.departments;
  }
  if (opts.titles && opts.titles.length > 0) body['person_titles'] = opts.titles;
  if (opts.keywords !== undefined && opts.keywords.trim() !== '') body['q_keywords'] = opts.keywords.trim();
  return body;
}

/**
 * Request body for `POST /api/v1/mixed_companies/search` — resolving a company
 * name to Apollo's firmographics, confirmed live (see docs/provider-shapes.md).
 * `per_page: 3` by default: this is a name-to-domain lookup, not a roster, and
 * the matching logic in `resolve-company.ts` only ever needs a small candidate
 * set to pick from.
 */
export function companySearchBody(opts: {
  name: string;
  page?: number;
  perPage?: number;
}): Record<string, unknown> {
  return {
    q_organization_name: opts.name,
    page: opts.page ?? 1,
    per_page: opts.perPage ?? 3,
    display_mode: 'explorer_mode',
  };
}

export class ApolloClient {
  private readonly cookie: string;
  private readonly csrfToken: string;
  private readonly cache: DiskCache;
  private readonly fetcher: Fetcher;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minDelayMs: number;
  private readonly jitterMs: number;
  /** Deterministic jitter sequence: varies pacing without reading a clock or RNG. */
  private jitterTick = 0;

  constructor(opts: {
    cookie: string;
    csrfToken: string;
    cache: DiskCache;
    fetcher?: Fetcher;
    sleep?: (ms: number) => Promise<void>;
    minDelayMs?: number;
    jitterMs?: number;
  }) {
    this.cookie = opts.cookie;
    this.csrfToken = opts.csrfToken;
    this.cache = opts.cache;
    this.fetcher = opts.fetcher ?? defaultFetcher;
    this.sleep = opts.sleep ?? defaultSleep;
    this.minDelayMs = opts.minDelayMs ?? 1500;
    this.jitterMs = opts.jitterMs ?? 1200;
  }

  private headers(): Record<string, string> {
    return { ...BROWSER_HEADERS, cookie: this.cookie, 'x-csrf-token': this.csrfToken };
  }

  private nextDelay(): number {
    // Cycle through a spread of offsets so request spacing is not a fixed rhythm.
    const offsets = [0.13, 0.71, 0.37, 0.94, 0.52, 0.08, 0.83, 0.29];
    const f = offsets[this.jitterTick % offsets.length]!;
    this.jitterTick += 1;
    return Math.round(this.minDelayMs + f * this.jitterMs);
  }

  /** One live POST with classification. No caching, no retry — callers own those. */
  private async post(endpoint: string, body: Record<string, unknown>, ctx: string): Promise<unknown> {
    const res = await this.fetcher(endpoint, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const verdict = classifyResponse({
      status: res.status,
      contentType: res.headers.get('content-type'),
      body: text,
    });

    if (verdict === 'auth') {
      throw new AuthExpiredError(
        `Apollo session rejected while fetching ${ctx} (HTTP ${res.status}).`,
      );
    }
    if (verdict === 'transport') {
      throw new ProviderError(`Apollo transport failure for ${ctx} (HTTP ${res.status})`, res.status);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AuthExpiredError(
        `Apollo returned unparseable content while fetching ${ctx}. Not treated as an empty result.`,
      );
    }
  }

  /**
   * Cached, paced, retried request against one endpoint. Auth failures are
   * fatal and never retried — retrying a dead session only burns time and
   * looks like rate limiting. `namespace` keeps the cache for one endpoint
   * from ever colliding with another's, even if two request bodies happen to
   * serialise identically.
   */
  private async cachedRequest(
    namespace: string,
    endpoint: string,
    body: Record<string, unknown>,
    ctx: string,
  ): Promise<unknown> {
    const key = cacheKey(namespace, body);
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await this.sleep(this.nextDelay());
      try {
        const value = await this.post(endpoint, body, ctx);
        this.cache.set(key, value);
        return value;
      } catch (err) {
        if (err instanceof AuthExpiredError) throw err;
        lastErr = err;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new ProviderError(`Apollo failed for ${ctx} after ${MAX_ATTEMPTS} attempts`);
  }

  /**
   * Cached, paced, retried people-roster search. Auth failures are fatal and
   * never retried — retrying a dead session only burns time and looks like
   * rate limiting.
   */
  async search(body: Record<string, unknown>, ctx: string): Promise<unknown> {
    return this.cachedRequest('apollo', ENDPOINT, body, ctx);
  }

  /**
   * Resolve a company name to Apollo's firmographics (name, `primary_domain`,
   * `linkedin_url`, `id`). Goes through the same cached, paced, error-classified
   * path as `search` — just a different endpoint and cache namespace, so a
   * company-name lookup can never collide with a people-roster page that
   * happens to serialise the same body.
   */
  /**
   * Current employees at a domain, from `pagination.total_entries`.
   *
   * The people search filters on CURRENT employer, verified 25/25 and 12/12, so
   * this counts people rather than records. Returns null when Apollo has no
   * coverage, which the caller must treat as "unknown" rather than zero.
   */
  async headcountForDomain(domain: string): Promise<number | null> {
    const raw = (await this.search(peopleSearchBody({ domain, page: 1 }), `headcount ${domain}`)) as Record<
      string,
      unknown
    >;
    const pagination = raw['pagination'];
    if (pagination === null || typeof pagination !== 'object') return null;
    const total = (pagination as Record<string, unknown>)['total_entries'];
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.round(total) : null;
  }

  async searchCompanies(name: string, opts?: { page?: number; perPage?: number }): Promise<unknown> {
    const body = companySearchBody({ name, ...(opts ?? {}) });
    return this.cachedRequest('apollo-companies', COMPANY_SEARCH_ENDPOINT, body, `company search: ${name}`);
  }

  /**
   * Fetch every page of a roster search, stopping at whichever comes first:
   * the server-reported `pagination.total_pages`, a page that returns no
   * `people` at all (a total_pages the server reported optimistically), or
   * `maxPages` — reported via `truncated` so a capped fetch is never mistaken
   * for a complete one. Each page goes through `search`, so it is cached and
   * paced exactly like a single-page fetch: a resumed run after a session
   * refresh replays already-fetched pages from disk rather than re-requesting
   * them.
   */
  async searchAllPages(
    bodyFor: (page: number) => Record<string, unknown>,
    ctx: string,
    opts?: { maxPages?: number },
  ): Promise<{ responses: unknown[]; totalPages: number | null; pagesFetched: number; truncated: boolean }> {
    const maxPages = opts?.maxPages ?? DEFAULT_MAX_ROSTER_PAGES;
    const responses: unknown[] = [];
    let totalPages: number | null = null;

    for (let page = 1; page <= maxPages; page += 1) {
      const raw = await this.search(bodyFor(page), `${ctx} (page ${page})`);
      responses.push(raw);

      const root = toRecord(raw);
      if (totalPages === null) {
        const pagination = toRecord(root['pagination']);
        const tp = pagination['total_pages'];
        if (typeof tp === 'number' && Number.isFinite(tp)) totalPages = tp;
      }

      const people = Array.isArray(root['people']) ? root['people'] : [];
      if (people.length === 0) {
        // A total_pages the server reported optimistically: stop on the
        // evidence in hand rather than looping to a count it promised but
        // did not deliver.
        return { responses, totalPages, pagesFetched: responses.length, truncated: false };
      }
      if (totalPages !== null && page >= totalPages) {
        return { responses, totalPages, pagesFetched: responses.length, truncated: false };
      }
    }

    // Ran out of maxPages with more (reportedly) left to fetch.
    return { responses, totalPages, pagesFetched: responses.length, truncated: true };
  }

  /**
   * Live liveness probe. Bypasses the cache — a cached success would report a
   * healthy session long after it expired, which is the whole failure this
   * command exists to catch.
   */
  async authCheck(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const body = peopleSearchBody({ domain: 'apollo.io', page: 1, perPage: 1 });
    try {
      await this.post(ENDPOINT, body, 'auth check');
      return { ok: true };
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        return { ok: false, reason: 'Apollo session is not valid. Refresh APOLLO_COOKIE and APOLLO_CSRF_TOKEN in .env.' };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `Could not reach Apollo: ${msg}` };
    }
  }
}

/**
 * Flatten `searchAllPages`' per-page responses into one roster response shape,
 * so downstream normalisation (`normalizeApolloPeople`) can keep reading a
 * single `{ people: [...] }` root exactly as it does for a one-page fetch.
 * Non-`people` top-level keys — `pagination` included — are taken from the
 * first page; only `people` is a genuine concatenation across pages.
 */
export function mergeRosterPages(responses: unknown[]): Record<string, unknown> {
  const first = toRecord(responses[0]);
  const people: unknown[] = [];
  for (const r of responses) {
    const root = toRecord(r);
    if (Array.isArray(root['people'])) people.push(...root['people']);
  }
  return { ...first, people };
}
