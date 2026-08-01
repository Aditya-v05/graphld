import { DiskCache, cacheKey } from './cache.js';
import { AuthExpiredError, ProviderError, classifyResponse } from './errors.js';
import { defaultFetcher, defaultSleep, type Fetcher } from './http.js';

const APIFY = 'https://api.apify.com/v2';

export const ACTOR_COMPANY_EMPLOYEES = 'harvestapi~linkedin-company-employees';
export const ACTOR_PROFILE_SCRAPER = 'harvestapi~linkedin-profile-scraper';
export const ACTOR_COMPANY_DETAILS = 'harvestapi~linkedin-company';

/**
 * The actor validates this against an exact allow-list, and the permitted values
 * embed their own pricing. Verified live: any other string returns HTTP 400 naming
 * the two accepted ones. graphld never reads an email, so the no-email tier is both
 * the cheaper option and the correct one.
 */
export const PROFILE_MODE_NO_EMAIL = 'Profile details no email ($4 per 1k)';

const TERMINAL_FAILURES = new Set(['FAILED', 'ABORTED', 'TIMED-OUT', 'TIMING-OUT']);

export class HarvestClient {
  private readonly token: string;
  private readonly cache: DiskCache;
  private readonly fetcher: Fetcher;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly maxPolls: number;

  constructor(opts: {
    token: string;
    cache: DiskCache;
    fetcher?: Fetcher;
    sleep?: (ms: number) => Promise<void>;
    pollIntervalMs?: number;
    maxPolls?: number;
  }) {
    this.token = opts.token;
    this.cache = opts.cache;
    this.fetcher = opts.fetcher ?? defaultFetcher;
    this.sleep = opts.sleep ?? defaultSleep;
    this.pollIntervalMs = opts.pollIntervalMs ?? 5000;
    this.maxPolls = opts.maxPolls ?? 240; // 240 × 5s = 20 minutes
  }

  private async call(url: string, init: RequestInit, ctx: string): Promise<unknown> {
    const res = await this.fetcher(url, init);
    const text = await res.text();
    const verdict = classifyResponse({
      status: res.status,
      contentType: res.headers.get('content-type'),
      body: text,
    });
    if (verdict === 'auth') {
      throw new AuthExpiredError(`Apify rejected the token while fetching ${ctx} (HTTP ${res.status}).`);
    }
    if (verdict === 'transport') {
      throw new ProviderError(`Apify transport failure for ${ctx} (HTTP ${res.status})`, res.status);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AuthExpiredError(
        `Apify returned unparseable content while fetching ${ctx}. Not treated as an empty result.`,
      );
    }
  }

  /**
   * Start an actor run, poll until it settles, return its dataset items.
   * Polling rather than the synchronous endpoint: a large company roster can
   * exceed the sync time limit, and a truncated sync response would look like
   * a small company.
   */
  async runActor(actorId: string, input: Record<string, unknown>, ctx: string): Promise<unknown[]> {
    const key = cacheKey(`harvest-${actorId}`, input);
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit as unknown[];

    const started = (await this.call(
      `${APIFY}/acts/${actorId}/runs?token=${encodeURIComponent(this.token)}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) },
      ctx,
    )) as { data?: { id?: string; defaultDatasetId?: string } };

    const runId = started.data?.id;
    const datasetId = started.data?.defaultDatasetId;
    if (!runId || !datasetId) {
      throw new ProviderError(`Apify did not return a run id or dataset id for ${ctx}`);
    }

    let settled = false;
    for (let i = 0; i < this.maxPolls; i += 1) {
      await this.sleep(this.pollIntervalMs);
      const polled = (await this.call(
        `${APIFY}/actor-runs/${runId}?token=${encodeURIComponent(this.token)}`,
        { method: 'GET' },
        ctx,
      )) as { data?: { status?: string } };
      const status = polled.data?.status ?? 'UNKNOWN';
      if (status === 'SUCCEEDED') { settled = true; break; }
      if (TERMINAL_FAILURES.has(status)) {
        throw new ProviderError(`Apify run for ${ctx} ended ${status}`);
      }
    }
    if (!settled) {
      throw new ProviderError(
        `Apify run for ${ctx} did not settle within ${this.maxPolls} polls`,
      );
    }

    const items = (await this.call(
      `${APIFY}/datasets/${datasetId}/items?token=${encodeURIComponent(this.token)}&clean=true&format=json`,
      { method: 'GET' },
      ctx,
    )) as unknown;
    if (!Array.isArray(items)) {
      throw new ProviderError(`Apify dataset for ${ctx} was not an array`);
    }
    this.cache.set(key, items);
    return items;
  }

  /**
   * Company roster. `companies` and `maxItems` are the expected input keys —
   * confirm against the live probe in Task 8 and correct here if the observed
   * input schema differs.
   */
  /**
   * Company rosters. Accepts one company or many, and MANY GO IN ONE RUN.
   *
   * The actor's `companies` input has always been an array; this method used to hard-code
   * a single-element one, which meant a roster per Apify run. That is the expensive
   * shape: an actor run costs a fixed startup regardless of payload, and Apify queues
   * concurrent runs, so `Promise.all` over twelve rosters took 781 seconds even though
   * nothing in the client serialises. Batched, three companies came back in one run in
   * 45 seconds with every person correctly attributable by `companyUniversalName`.
   *
   * `profiles` and `companyDetails` were batched for exactly this reason from the start;
   * this was the one call left behind.
   *
   * Urls are deduplicated and sorted so the same set in a different order is a cache hit
   * rather than a second paid run.
   */
  async companyEmployees(companyUrlOrDomain: string | string[], maxItems: number): Promise<unknown[]> {
    const list = typeof companyUrlOrDomain === 'string' ? [companyUrlOrDomain] : companyUrlOrDomain;
    const unique = [...new Set(list.filter((u) => u.trim() !== ''))].sort();
    if (unique.length === 0) return [];
    return this.runActor(
      ACTOR_COMPANY_EMPLOYEES,
      { companies: unique, maxItems },
      unique.length === 1 ? `${unique[0]!} employees` : `${unique.length} company rosters`,
    );
  }

  /**
   * Company pages: LinkedIn's own `website` and `employeeCount` for each.
   *
   * This is the authoritative answer to two questions that were previously
   * guessed at. Apollo's company-name search cannot find some of the
   * best-known companies — "Brex" returns only "PT BREXA Raya Indonesia" and
   * "Brex Technologies LLC", "ServiceNow" only its AI-research and
   * early-careers sub-pages — and without a domain there is no headcount, and
   * without a headcount the size factor goes neutral and inflates every
   * shared-employer edge at a large company.
   *
   * LinkedIn answers both directly: `website` gave `https://gethuntd.com/` for
   * Huntd, a domain neither Apollo's search nor the company slug could produce,
   * and `employeeCount` gave 35,296 for ServiceNow and 1,928 for Brex where
   * Apollo returned nothing at all.
   *
   * Bulk, and cheap: four companies in 9.2s in one run. Urls are deduplicated
   * and sorted for the same cache-hit reason as `profiles`.
   */
  async companyDetails(companyUrls: string[]): Promise<unknown[]> {
    const unique = [...new Set(companyUrls.filter((u) => u.trim() !== ''))].sort();
    if (unique.length === 0) return [];
    return this.runActor(
      ACTOR_COMPANY_DETAILS,
      { companies: unique },
      `${unique.length} company page(s)`,
    );
  }

  /**
   * Deep profiles. Urls are deduplicated and sorted so that the same set in a
   * different order is a cache hit rather than a second paid run.
   *
   * `profileScraperMode` is validated by the actor against an exact allow-list, and
   * the accepted values embed their own pricing. Confirmed live: an invented value
   * returns HTTP 400 naming the two permitted strings. We take the no-email tier —
   * graphld never reads an email address, so paying 2.5x for one would buy a field
   * we deliberately do not want.
   */
  async profiles(urls: string[]): Promise<unknown[]> {
    const unique = [...new Set(urls)].sort();
    if (unique.length === 0) return [];
    return this.runActor(
      ACTOR_PROFILE_SCRAPER,
      { queries: unique, profileScraperMode: PROFILE_MODE_NO_EMAIL },
      `${unique.length} profiles`,
    );
  }
}
