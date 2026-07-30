import { DiskCache, cacheKey } from './cache.js';
import { AuthExpiredError, ProviderError, classifyResponse } from './errors.js';
import { BROWSER_HEADERS, defaultFetcher, defaultSleep, type Fetcher } from './http.js';

const ENDPOINT = 'https://app.apollo.io/api/v1/mixed_people/search';
const MAX_ATTEMPTS = 3;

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
 * `q_organization_domains_list` is the expected domain-filter parameter.
 * Confirm it against the live probe in Task 8 and correct here if the observed
 * parameter name differs.
 */
export function peopleSearchBody(opts: {
  domain: string;
  page: number;
  perPage?: number;
  departments?: string[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    q_organization_domains_list: [opts.domain],
    page: opts.page,
    per_page: opts.perPage ?? 100,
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
  return body;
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
  private async post(body: Record<string, unknown>, ctx: string): Promise<unknown> {
    const res = await this.fetcher(ENDPOINT, {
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
   * Cached, paced, retried search. Auth failures are fatal and never retried —
   * retrying a dead session only burns time and looks like rate limiting.
   */
  async search(body: Record<string, unknown>, ctx: string): Promise<unknown> {
    const key = cacheKey('apollo', body);
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await this.sleep(this.nextDelay());
      try {
        const value = await this.post(body, ctx);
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
   * Live liveness probe. Bypasses the cache — a cached success would report a
   * healthy session long after it expired, which is the whole failure this
   * command exists to catch.
   */
  async authCheck(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const body = peopleSearchBody({ domain: 'apollo.io', page: 1, perPage: 1 });
    try {
      await this.post(body, 'auth check');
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
