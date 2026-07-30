import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarvestClient, ACTOR_PROFILE_SCRAPER } from '../../src/providers/harvest.js';
import { DiskCache } from '../../src/providers/cache.js';
import { AuthExpiredError, ProviderError } from '../../src/providers/errors.js';

let root: string;
let cache: DiskCache;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-harvest-'));
  cache = new DiskCache(root);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Scripts the three-stage Apify sequence: start run, poll, fetch dataset items. */
function scriptedFetcher(opts: {
  runStatuses: string[];
  items: unknown[];
  onCall?: (url: string) => void;
}) {
  let pollIndex = 0;
  // Signature must match `Fetcher`, since wrapping tests forward both arguments
  // through to it. `init` is unused here but has to be accepted.
  return async (url: string, _init?: RequestInit): Promise<Response> => {
    opts.onCall?.(url);
    if (url.includes('/runs?')) {
      return json({ data: { id: 'run1', defaultDatasetId: 'ds1', status: 'READY' } }, 201);
    }
    if (url.includes('/actor-runs/run1')) {
      const status = opts.runStatuses[Math.min(pollIndex, opts.runStatuses.length - 1)]!;
      pollIndex += 1;
      return json({ data: { id: 'run1', defaultDatasetId: 'ds1', status } });
    }
    if (url.includes('/datasets/ds1/items')) {
      return json(opts.items);
    }
    throw new Error(`unexpected url ${url}`);
  };
}

function client(fetcher: (url: string, init: RequestInit) => Promise<Response>) {
  return new HarvestClient({
    token: 'tok', cache, fetcher,
    sleep: async () => {}, pollIntervalMs: 1, maxPolls: 10,
  });
}

describe('HarvestClient.runActor — happy path', () => {
  it('starts a run, polls to SUCCEEDED, and returns dataset items', async () => {
    const c = client(scriptedFetcher({ runStatuses: ['RUNNING', 'RUNNING', 'SUCCEEDED'], items: [{ name: 'A' }] }));
    const items = await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: ['u1'] }, 'profiles');
    expect(items).toEqual([{ name: 'A' }]);
  });

  it('passes the token as a query parameter on every call', async () => {
    const urls: string[] = [];
    const c = client(scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [], onCall: (u) => urls.push(u) }));
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: [] }, 'profiles');
    expect(urls.every((u) => u.includes('token=tok'))).toBe(true);
  });

  it('targets the actor id in the run url', async () => {
    const urls: string[] = [];
    const c = client(scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [], onCall: (u) => urls.push(u) }));
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: [] }, 'profiles');
    expect(urls[0]).toContain('harvestapi~linkedin-profile-scraper');
  });
});

describe('HarvestClient.runActor — failure handling', () => {
  it('raises AuthExpiredError on a 401 when starting a run', async () => {
    const c = client(async () => json({ error: 'unauthorized' }, 401));
    await expect(c.runActor(ACTOR_PROFILE_SCRAPER, {}, 'profiles')).rejects.toThrow(AuthExpiredError);
  });

  it('raises ProviderError when the run ends FAILED', async () => {
    const c = client(scriptedFetcher({ runStatuses: ['FAILED'], items: [] }));
    await expect(c.runActor(ACTOR_PROFILE_SCRAPER, {}, 'profiles')).rejects.toThrow(ProviderError);
  });

  it('raises ProviderError when the run ends ABORTED or TIMED-OUT', async () => {
    await expect(
      client(scriptedFetcher({ runStatuses: ['ABORTED'], items: [] })).runActor(ACTOR_PROFILE_SCRAPER, {}, 'p'),
    ).rejects.toThrow(ProviderError);
    await expect(
      client(scriptedFetcher({ runStatuses: ['TIMED-OUT'], items: [] })).runActor(ACTOR_PROFILE_SCRAPER, {}, 'p'),
    ).rejects.toThrow(ProviderError);
  });

  it('raises ProviderError when polling never settles', async () => {
    const c = new HarvestClient({
      token: 'tok', cache,
      fetcher: scriptedFetcher({ runStatuses: ['RUNNING'], items: [] }),
      sleep: async () => {}, pollIntervalMs: 1, maxPolls: 3,
    });
    await expect(c.runActor(ACTOR_PROFILE_SCRAPER, {}, 'profiles')).rejects.toThrow(/did not settle/i);
  });

  it('names the context in error messages', async () => {
    const c = client(scriptedFetcher({ runStatuses: ['FAILED'], items: [] }));
    await expect(c.runActor(ACTOR_PROFILE_SCRAPER, {}, 'acme.com employees')).rejects.toThrow(/acme\.com employees/);
  });
});

describe('HarvestClient.runActor — caching', () => {
  it('does not re-run an identical actor input', async () => {
    let starts = 0;
    const inner = scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [{ n: 1 }] });
    const c = client(async (u, i) => { if (u.includes('/runs?')) starts += 1; return inner(u, i); });
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: ['u1'] }, 'p');
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: ['u1'] }, 'p');
    expect(starts).toBe(1);
  });

  it('treats a different input as a different run', async () => {
    let starts = 0;
    const inner = scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [{ n: 1 }] });
    const c = client(async (u, i) => { if (u.includes('/runs?')) starts += 1; return inner(u, i); });
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: ['u1'] }, 'p');
    await c.runActor(ACTOR_PROFILE_SCRAPER, { urls: ['u2'] }, 'p');
    expect(starts).toBe(2);
  });
});

describe('HarvestClient.profiles', () => {
  it('returns an empty array without starting a run when given no urls', async () => {
    let calls = 0;
    const c = client(async (u, i) => { calls += 1; return scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [] })(u, i); });
    expect(await c.profiles([])).toEqual([]);
    expect(calls).toBe(0);
  });

  it('deduplicates and sorts urls so the cache key is order-insensitive', async () => {
    const inputs: string[] = [];
    const inner = scriptedFetcher({ runStatuses: ['SUCCEEDED'], items: [{ n: 1 }] });
    const c = client(async (u, i) => {
      if (u.includes('/runs?') && typeof i.body === 'string') inputs.push(i.body);
      return inner(u, i);
    });
    await c.profiles(['b', 'a', 'b']);
    expect(inputs).toHaveLength(1);
    expect(JSON.parse(inputs[0]!).queries).toEqual(['a', 'b']);
  });
});
