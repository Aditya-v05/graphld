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

describe('ApolloClient.searchAllPages', () => {
  function pageResponse(page: number, totalPages: number, peoplePerPage: number[]): unknown {
    const count = peoplePerPage[page - 1] ?? 0;
    return {
      pagination: { page, per_page: 100, total_entries: 999, total_pages: totalPages },
      people: Array.from({ length: count }, (_, i) => ({ id: `p${page}-${i}` })),
    };
  }

  it('assembles every page into one responses array', async () => {
    const bodies: Record<string, unknown>[] = [];
    const c = client(async (_u, init) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      bodies.push(body);
      return jsonResponse(pageResponse(body['page'] as number, 3, [2, 2, 1]));
    });
    const r = await c.searchAllPages((page) => peopleSearchBody({ domain: 'a.com', page }), 'roster');
    expect(r.responses).toHaveLength(3);
    expect(bodies.map((b) => b['page'])).toEqual([1, 2, 3]);
  });

  it('stops at pagination.total_pages', async () => {
    let calls = 0;
    const c = client(async (_u, init) => {
      calls += 1;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      return jsonResponse(pageResponse(body['page'] as number, 2, [2, 2, 2, 2]));
    });
    const r = await c.searchAllPages((page) => peopleSearchBody({ domain: 'a.com', page }), 'roster');
    expect(calls).toBe(2);
    expect(r.pagesFetched).toBe(2);
    expect(r.totalPages).toBe(2);
    expect(r.truncated).toBe(false);
  });

  it('stops early on a page with no people, even if total_pages promised more', async () => {
    let calls = 0;
    const c = client(async (_u, init) => {
      calls += 1;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      return jsonResponse(pageResponse(body['page'] as number, 10, [2, 0]));
    });
    const r = await c.searchAllPages((page) => peopleSearchBody({ domain: 'a.com', page }), 'roster');
    expect(calls).toBe(2);
    expect(r.pagesFetched).toBe(2);
    expect(r.truncated).toBe(false);
  });

  it('truncates and reports it once maxPages is hit before total_pages', async () => {
    let calls = 0;
    const c = client(async (_u, init) => {
      calls += 1;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      return jsonResponse(pageResponse(body['page'] as number, 50, [2, 2, 2, 2, 2]));
    });
    const r = await c.searchAllPages(
      (page) => peopleSearchBody({ domain: 'a.com', page }),
      'roster',
      { maxPages: 3 },
    );
    expect(calls).toBe(3);
    expect(r.pagesFetched).toBe(3);
    expect(r.totalPages).toBe(50);
    expect(r.truncated).toBe(true);
  });

  it('does not re-fetch an already-cached page on a resumed run', async () => {
    let calls = 0;
    const bodyFor = (page: number) => peopleSearchBody({ domain: 'a.com', page });
    const c = client(async (_u, init) => {
      calls += 1;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      return jsonResponse(pageResponse(body['page'] as number, 2, [2, 2]));
    });
    await c.searchAllPages(bodyFor, 'roster');
    expect(calls).toBe(2);

    // A second client sharing the same cache — simulating a resumed run after
    // a session refresh — must not re-request either page.
    const c2 = client(async () => { calls += 1; throw new Error('should not be called'); });
    const r2 = await c2.searchAllPages(bodyFor, 'roster');
    expect(calls).toBe(2);
    expect(r2.responses).toHaveLength(2);
  });
});

describe('mergeRosterPages', () => {
  it('concatenates the people arrays across pages', () => {
    const merged = mergeRosterPages([
      { pagination: { page: 1 }, people: [{ id: 'a' }, { id: 'b' }] },
      { pagination: { page: 2 }, people: [{ id: 'c' }] },
    ]);
    expect(merged['people']).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  });

  it('keeps non-people fields from the first page', () => {
    const merged = mergeRosterPages([
      { pagination: { page: 1, total_entries: 3 }, people: [{ id: 'a' }] },
      { pagination: { page: 2, total_entries: 3 }, people: [{ id: 'b' }] },
    ]);
    expect((merged['pagination'] as Record<string, unknown>)['total_entries']).toBe(3);
  });

  it('handles an empty responses array', () => {
    expect(mergeRosterPages([])).toEqual({ people: [] });
  });
});

describe('ApolloClient.searchCompanies', () => {
  it('posts to the company-search endpoint', async () => {
    const urls: string[] = [];
    const c = client(async (u) => { urls.push(u); return jsonResponse({ organizations: [] }); });
    await c.searchCompanies('Acme Corp');
    expect(urls[0]).toBe('https://app.apollo.io/api/v1/mixed_companies/search');
  });

  it('sends the organization-name query', async () => {
    const bodies: Record<string, unknown>[] = [];
    const c = client(async (_u, init) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return jsonResponse({ organizations: [] });
    });
    await c.searchCompanies('Acme Corp');
    expect(bodies[0]!['q_organization_name']).toBe('Acme Corp');
  });

  it('caches independently of a people-search request with an equivalent-looking body', async () => {
    let n = 0;
    const c = client(async (u) => {
      n += 1;
      return u.includes('mixed_companies')
        ? jsonResponse({ organizations: [{ name: 'Acme' }] })
        : jsonResponse({ people: [] });
    });
    await c.search({ page: 1 }, 'roster');
    await c.searchCompanies('Acme Corp');
    expect(n).toBe(2);
  });

  it('is retried and classified the same way as a people search', async () => {
    const c = client(async () => jsonResponse({}, 403));
    await expect(c.searchCompanies('Acme Corp')).rejects.toThrow(/Apollo session rejected/);
  });
});
