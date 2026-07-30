import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApolloClient, mergeRosterPages, peopleSearchBody } from '../../src/providers/apollo.js';
import { DiskCache } from '../../src/providers/cache.js';
import { AuthExpiredError, ProviderError } from '../../src/providers/errors.js';

let root: string;
let cache: DiskCache;

const noSleep = async () => {};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

function client(fetcher: (url: string, init: RequestInit) => Promise<Response>) {
  return new ApolloClient({ cookie: 'c=1', csrfToken: 'tok', cache, fetcher, sleep: noSleep });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-apollo-'));
  cache = new DiskCache(root);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('peopleSearchBody', () => {
  it('includes the field projection and the domain filter', () => {
    const b = peopleSearchBody({ domain: 'acme.com', page: 1 });
    expect(b['q_organization_domains_list']).toEqual(['acme.com']);
    expect(b['page']).toBe(1);
    expect(Array.isArray(b['fields'])).toBe(true);
    expect(b['fields']).toContain('contact.linkedin_url');
    expect(b['fields']).toContain('account.estimated_num_employees');
  });

  it('includes department filters only when provided', () => {
    expect(peopleSearchBody({ domain: 'a.com', page: 1 })['person_department_or_subdepartments']).toBeUndefined();
    expect(
      peopleSearchBody({ domain: 'a.com', page: 1, departments: ['c_suite'] })['person_department_or_subdepartments'],
    ).toEqual(['c_suite']);
  });

  it('omits volatile client-only keys so the cache key stays stable', () => {
    const a = peopleSearchBody({ domain: 'a.com', page: 1 });
    expect(a['cacheKey']).toBeUndefined();
    expect(a['search_session_id']).toBeUndefined();
    expect(a['ui_finder_random_seed']).toBeUndefined();
  });
});

describe('ApolloClient.search — headers', () => {
  it('sends cookie, csrf token, and the browser-shaped headers', async () => {
    const seen: RequestInit[] = [];
    const c = client(async (_u, init) => { seen.push(init); return jsonResponse({ people: [{ id: 1 }] }); });
    await c.search({ page: 1 }, 'test');

    const h = seen[0]!.headers as Record<string, string>;
    expect(h['cookie']).toBe('c=1');
    expect(h['x-csrf-token']).toBe('tok');
    expect(h['content-type']).toBe('application/json');
    expect(h['origin']).toBe('https://app.apollo.io');
    expect(h['x-referer-path']).toBe('/people');
    expect(h['user-agent']).toMatch(/Mozilla/);
  });

  it('posts to the app endpoint', async () => {
    const urls: string[] = [];
    const c = client(async (u) => { urls.push(u); return jsonResponse({ people: [] }); });
    await c.search({ page: 1 }, 'test');
    expect(urls[0]).toBe('https://app.apollo.io/api/v1/mixed_people/search');
  });
});

describe('ApolloClient.search — failure classification', () => {
  it('raises AuthExpiredError on 403', async () => {
    const c = client(async () => jsonResponse({}, 403));
    await expect(c.search({ page: 1 }, 'roster')).rejects.toThrow(AuthExpiredError);
  });

  it('raises AuthExpiredError on an html body with a 200', async () => {
    const c = client(async () => htmlResponse('<!DOCTYPE html><html>login</html>'));
    await expect(c.search({ page: 1 }, 'roster')).rejects.toThrow(AuthExpiredError);
  });

  it('raises AuthExpiredError on a cloudflare challenge', async () => {
    const c = client(async () => htmlResponse('<title>Just a moment...</title>', 503));
    await expect(c.search({ page: 1 }, 'roster')).rejects.toThrow(AuthExpiredError);
  });

  it('names the context in the auth error message', async () => {
    const c = client(async () => jsonResponse({}, 403));
    await expect(c.search({ page: 1 }, 'acme.com roster')).rejects.toThrow(/acme\.com roster/);
  });

  it('retries a 500 then succeeds', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return n < 3 ? jsonResponse({}, 500) : jsonResponse({ people: [{ id: 1 }] }); });
    const r = await c.search({ page: 1 }, 'roster');
    expect(n).toBe(3);
    expect(r).toEqual({ people: [{ id: 1 }] });
  });

  it('raises ProviderError after exhausting retries', async () => {
    const c = client(async () => jsonResponse({}, 500));
    await expect(c.search({ page: 1 }, 'roster')).rejects.toThrow(ProviderError);
  });

  it('never retries an auth failure', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return jsonResponse({}, 403); });
    await expect(c.search({ page: 1 }, 'roster')).rejects.toThrow(AuthExpiredError);
    expect(n).toBe(1);
  });
});

describe('ApolloClient.search — caching', () => {
  it('does not re-fetch an identical request', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return jsonResponse({ people: [{ id: 1 }] }); });
    await c.search({ page: 1 }, 'roster');
    await c.search({ page: 1 }, 'roster');
    expect(n).toBe(1);
  });

  it('treats a different body as a different request', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return jsonResponse({ people: [{ id: 1 }] }); });
    await c.search({ page: 1 }, 'roster');
    await c.search({ page: 2 }, 'roster');
    expect(n).toBe(2);
  });

  it('does not cache a failed response', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return n === 1 ? jsonResponse({}, 500) : jsonResponse({ people: [] }); });
    await expect(client(async () => jsonResponse({}, 403)).search({ page: 9 }, 'x')).rejects.toThrow();
    const c2 = client(async () => { n += 1; return jsonResponse({ people: [{ id: 2 }] }); });
    await expect(c2.search({ page: 9 }, 'x')).resolves.toEqual({ people: [{ id: 2 }] });
  });
});

describe('ApolloClient.search — pacing', () => {
  it('sleeps between live calls but not on cache hits', async () => {
    const sleeps: number[] = [];
    const c = new ApolloClient({
      cookie: 'c=1', csrfToken: 't', cache,
      fetcher: async () => jsonResponse({ people: [{ id: 1 }] }),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    await c.search({ page: 1 }, 'x');
    await c.search({ page: 2 }, 'x');
    await c.search({ page: 1 }, 'x'); // cached
    expect(sleeps.length).toBe(2);
    expect(sleeps.every((ms) => ms > 0)).toBe(true);
  });
});

describe('ApolloClient.authCheck', () => {
  it('reports ok on a well-formed json response', async () => {
    const c = client(async () => jsonResponse({ people: [] }));
    expect(await c.authCheck()).toEqual({ ok: true });
  });

  it('reports a reason instead of throwing when the session is dead', async () => {
    const c = client(async () => htmlResponse('<!DOCTYPE html>'));
    const r = await c.authCheck();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/session/i);
  });

  it('bypasses the cache so it always probes live', async () => {
    let n = 0;
    const c = client(async () => { n += 1; return jsonResponse({ people: [] }); });
    await c.authCheck();
    await c.authCheck();
    expect(n).toBe(2);
  });
});
