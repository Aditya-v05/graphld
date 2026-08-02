import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookup, chooseEnrichment, type LookupDeps } from '../../src/pipeline/lookup.js';
import { openDb } from '../../src/store/db.js';
import { savePeople } from '../../src/store/people.js';
import { countPredictions } from '../../src/store/predictions.js';
import { DiskCache } from '../../src/providers/cache.js';
import { LlmClient } from '../../src/providers/llm.js';
import { loadScoringConfig } from '../../src/score/config.js';
import type { AppConfig } from '../../src/config.js';
import type { Person } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';

let root: string;
let db: ReturnType<typeof openDb>;

const NOW = { year: 2026, month: 7 };
const FETCHED = '2026-07-30T00:00:00.000Z';
const cfg = loadScoringConfig();

const app: AppConfig = {
  azure: { endpoint: 'https://x/', deployment: 'd', apiVersion: 'v' },
  ttlDays: 30,
  displayFloor: 0.15,
  defaultLimit: 8,
  pruning: { seniorityFloor: 'director', maxEnrich: 10, smallCompanyMax: 120 },
  pacing: { minDelayMs: 0, jitterMs: 0 },
  apollo: { maxRosterPages: 20 },
  search: { maxHops: 3 },
  bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
};

/** Our champion: overlapped with the target company's VP Marketing at Stripe. */
const DEV: Person = {
  id: 'li:DEV',
  linkedinId: 'DEV',
  linkedinSlug: 'dev-sharma-12',
  linkedinUrlRaw: 'https://www.linkedin.com/in/dev-sharma-12/',
  name: 'Dev Sharma',
  side: 'internal',
  sources: [],
  fetchedAt: FETCHED,
  possibleDuplicate: null,
  affiliations: [
    {
      entityId: 'company:stripe',
      entityKind: 'company',
      entityNameRaw: 'Stripe',
      roleRaw: 'Senior Engineer',
      function: { value: 'engineering', confidence: 0.9 },
      seniority: { value: 'senior_ic', confidence: 0.9 },
      location: { city: 'San Francisco', region: null, country: 'US' },
      sizeEst: 45,
      sizeBasis: 'provider',
      artifactKind: null,
      interval: { start: knownAt(2018, 1), end: knownAt(2020, 3) },
    },
    {
      entityId: 'company:domain:ourco.com',
      entityKind: 'company',
      entityNameRaw: 'Ourco',
      roleRaw: 'Staff Engineer',
      function: { value: 'engineering', confidence: 0.9 },
      seniority: { value: 'senior_ic', confidence: 0.9 },
      location: null,
      sizeEst: 480,
      sizeBasis: 'provider',
      artifactKind: null,
      interval: { start: knownAt(2021, 1), end: currentEnd },
    },
  ],
  recommendations: [],
};

const ACME_ROSTER_RAW = {
  people: [
    {
      id: 'x',
      name: 'Sarah Chen',
      title: 'VP Sales',
      linkedin_url: 'https://www.linkedin.com/in/sarah-chen-3/',
      organization_name: 'Acme Corp',
      departments: ['sales'],
      seniority: 'vp',
      account: { name: 'Acme Corp', domain: 'acme.com', estimated_num_employees: 310 },
    },
    {
      id: 'b',
      name: 'Priya Nair',
      title: 'VP Marketing',
      linkedin_url: 'https://www.linkedin.com/in/priya-nair-8/',
      organization_name: 'Acme Corp',
      departments: ['marketing'],
      seniority: 'vp',
      account: { name: 'Acme Corp', domain: 'acme.com', estimated_num_employees: 310 },
    },
    {
      id: 'j',
      name: 'Junior Person',
      title: 'Warehouse Supervisor',
      linkedin_url: 'https://www.linkedin.com/in/junior-9/',
      organization_name: 'Acme Corp',
      departments: ['operations'],
      seniority: 'entry',
      account: { name: 'Acme Corp', domain: 'acme.com', estimated_num_employees: 310 },
    },
  ],
};

const ACME_PROFILES = [
  {
    id: 'ACoAX',
    publicIdentifier: 'sarah-chen-3',
    linkedinUrl: 'https://www.linkedin.com/in/sarah-chen-3/',
    name: 'Sarah Chen',
    location: { city: 'Austin', country: 'US' },
    experience: [{ companyName: 'Acme Corp', position: 'VP Sales', startDate: 'Jan 2023', endDate: 'Present' }],
    education: [],
  },
  {
    id: 'ACoAB',
    publicIdentifier: 'priya-nair-8',
    linkedinUrl: 'https://www.linkedin.com/in/priya-nair-8/',
    name: 'Priya Nair',
    location: { city: 'San Francisco', country: 'US' },
    experience: [
      { companyName: 'Stripe', position: 'Engineering Manager, Payments', startDate: 'Jan 2018', endDate: 'Mar 2020' },
      { companyName: 'Acme Corp', position: 'VP Marketing', startDate: 'Apr 2021', endDate: 'Present' },
    ],
    education: [],
  },
];

function makeDeps(): { deps: LookupDeps; profileCalls: string[][] } {
  const cache = new DiskCache(join(root, 'cache'));
  const profileCalls: string[][] = [];

  const apollo = {
    async searchAllPages() {
      return { responses: [ACME_ROSTER_RAW], totalPages: 1, pagesFetched: 1, truncated: false };
    },
  } as unknown as LookupDeps['apollo'];

  const harvest = {
    async companyEmployees() {
      return [];
    },
    async profiles(urls: string[]) {
      profileCalls.push(urls);
      return ACME_PROFILES;
    },
  } as unknown as LookupDeps['harvest'];

  const llm = new LlmClient({ deployment: 'd', cache, chat: async () => JSON.stringify({ results: [] }) });

  return {
    deps: {
      apollo,
      harvest,
      llm,
      db,
      aliases: { stripe: 'company:stripe' },
      now: NOW,
      fetchedAt: '2026-07-30T00:00:00.000Z',
      maxRosterPages: 20,
      functionShares: cfg.entity.functionShare,
      cfg,
      app,
    },
    profileCalls,
  };
}

const opts = {
  targetUrl: 'https://www.linkedin.com/in/sarah-chen-3/',
  targetDomain: 'acme.com',
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-lookup-'));
  db = openDb(':memory:');
  savePeople(db, [DEV]);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('lookup — the happy path', () => {
  it('finds the two-hop path through the target company colleague', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(r.result.shown.length).toBeGreaterThan(0);
    const top = r.result.shown[0]!;
    expect(top.edges).toHaveLength(2);
    expect(top.edges[0]!.fromPersonId).toBe('li:DEV');
    expect(top.edges[1]!.toPersonId).toBe(r.target.id);
  });

  it('identifies the target', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(r.target.name).toBe('Sarah Chen');
  });

  it('reports the champion count', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(r.result.championCount).toBe(1);
  });

  it('renders evidence naming both companies and the bridging colleague', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(r.rendered).toContain('Stripe');
    expect(r.rendered).toContain('Acme Corp');
    expect(r.rendered).toContain('Priya Nair');
  });
});

describe('lookup — cost control', () => {
  it('enriches only the pruned shortlist, not the whole roster', async () => {
    const { deps, profileCalls } = makeDeps();
    await lookup(deps, opts);
    // Call 1 is the target's own profile; call 2 is the pruned shortlist.
    expect(profileCalls).toHaveLength(2);
    const shortlist = profileCalls[1]!;
    // The junior warehouse supervisor is pruned out.
    expect(shortlist.some((u) => u.includes('junior-9'))).toBe(false);
    expect(shortlist.some((u) => u.includes('sarah-chen-3'))).toBe(true);
  });

  it('reports how many eligible roster members the cap left unenriched', async () => {
    const { deps } = makeDeps();
    const tight = { ...deps, app: { ...app, pruning: { seniorityFloor: 'director' as const, maxEnrich: 1, smallCompanyMax: 120 } } };
    const r = await lookup(tight, opts);
    // 1 slot total is the target itself; Priya is eligible but not enriched.
    expect(r.skipped).toBeGreaterThan(0);
  });
});

describe('lookup — the prediction log', () => {
  it('logs one row per shown path', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(countPredictions(db)).toBe(r.result.shown.length);
    expect(r.result.shown.length).toBeGreaterThan(0);
  });

  it('logs nothing when nothing clears the floor', async () => {
    const { deps } = makeDeps();
    const strict = { ...deps, app: { ...app, displayFloor: 0.999 } };
    const r = await lookup(strict, opts);
    expect(r.result.shown).toHaveLength(0);
    expect(countPredictions(db)).toBe(0);
  });
});

describe('lookup — no path', () => {
  it('reports honest emptiness rather than a weak guess', async () => {
    const { deps } = makeDeps();
    const noHistory: Person = { ...DEV, affiliations: [DEV.affiliations[1]!] };
    savePeople(db, [noHistory]);
    const r = await lookup(deps, opts);
    expect(r.result.shown).toHaveLength(0);
    expect(r.rendered).toMatch(/no strong path/i);
  });
});

describe('lookup — target-roster pagination', () => {
  it('surfaces a truncated target-company roster fetch rather than reporting it as complete', async () => {
    const { deps } = makeDeps();
    const truncated = {
      ...deps,
      apollo: {
        async searchAllPages() {
          return { responses: [ACME_ROSTER_RAW], totalPages: 50, pagesFetched: 20, truncated: true };
        },
      } as unknown as LookupDeps['apollo'],
    };
    const r = await lookup(truncated, opts);
    expect(r.rosterTruncated).toBe(true);
  });

  it('reports an untruncated fetch as such', async () => {
    const { deps } = makeDeps();
    const r = await lookup(deps, opts);
    expect(r.rosterTruncated).toBe(false);
  });
});

describe('chooseEnrichment', () => {
  const base = { companyUrl: 'https://www.linkedin.com/company/tiny', smallCompanyMax: 120 };

  it('takes the whole roster for a company at or under the threshold', () => {
    expect(chooseEnrichment({ ...base, headcount: 20, rosterSize: 1 })).toBe('whole_roster');
    expect(chooseEnrichment({ ...base, headcount: 120, rosterSize: 1 })).toBe('whole_roster');
  });

  it('falls back to the shortlist once a company is too large to fetch whole', () => {
    expect(chooseEnrichment({ ...base, headcount: 121, rosterSize: 1 })).toBe('shortlist');
    expect(chooseEnrichment({ ...base, headcount: 5000, rosterSize: 1 })).toBe('shortlist');
  });

  it('requires a company page url, because that is how the actor is addressed', () => {
    // Small, but unaddressable: the shortlist path is the only one available.
    expect(chooseEnrichment({ ...base, companyUrl: null, headcount: 20, rosterSize: 1 })).toBe('shortlist');
  });

  it('falls back to the roster size when Apollo reports no headcount', () => {
    expect(chooseEnrichment({ ...base, headcount: null, rosterSize: 12 })).toBe('whole_roster');
    expect(chooseEnrichment({ ...base, headcount: null, rosterSize: 400 })).toBe('shortlist');
  });
});

/**
 * A 20-person company of which Apollo knows exactly one person, and not the
 * target. This is not a contrived case: it is Huntd, measured live — Apollo
 * returned 1 employee against HarvestAPI's 20.
 */
const TINY_ROSTER_RAW = {
  people: [
    {
      id: 'b',
      name: 'Priya Nair',
      title: 'VP Marketing',
      linkedin_url: 'https://www.linkedin.com/in/priya-nair-8/',
      organization_name: 'Acme Corp',
      departments: ['marketing'],
      seniority: 'vp',
      account: { name: 'Acme Corp', domain: 'acme.com', estimated_num_employees: 20 },
    },
  ],
};

function makeTinyDeps(employees: unknown[] = ACME_PROFILES): {
  deps: LookupDeps;
  employeeCalls: Array<[string, number]>;
  profileCalls: string[][];
} {
  const cache = new DiskCache(join(root, 'cache'));
  const employeeCalls: Array<[string, number]> = [];
  const profileCalls: string[][] = [];

  const apollo = {
    async searchAllPages() {
      return { responses: [TINY_ROSTER_RAW], totalPages: 1, pagesFetched: 1, truncated: false };
    },
  } as unknown as LookupDeps['apollo'];

  const harvest = {
    async companyEmployees(url: string, max: number) {
      employeeCalls.push([url, max]);
      return employees;
    },
    async profiles(urls: string[]) {
      profileCalls.push(urls);
      return ACME_PROFILES;
    },
  } as unknown as LookupDeps['harvest'];

  const llm = new LlmClient({ deployment: 'd', cache, chat: async () => JSON.stringify({ results: [] }) });

  return {
    deps: {
      apollo, harvest, llm, db,
      aliases: { stripe: 'company:stripe' },
      now: NOW,
      fetchedAt: FETCHED,
      maxRosterPages: 20,
      functionShares: cfg.entity.functionShare,
      cfg,
      app,
    },
    employeeCalls,
    profileCalls,
  };
}

const tinyOpts = {
  targetUrl: 'https://www.linkedin.com/in/sarah-chen-3/',
  targetDomain: 'acme.com',
  targetCompanyUrl: 'https://www.linkedin.com/company/acme',
};

describe('lookup — the whole-roster path for small companies', () => {
  it('fetches every employee once instead of scraping a shortlist', async () => {
    const { deps, employeeCalls, profileCalls } = makeTinyDeps();
    const r = await lookup(deps, tinyOpts);
    expect(r.enrichment).toBe('whole_roster');
    expect(employeeCalls).toEqual([['https://www.linkedin.com/company/acme', 120]]);
    // The only per-profile scrape is the target's own, which is what frees the
    // lookup from needing them to appear on any roster. No shortlist is scraped.
    expect(profileCalls).toEqual([['https://www.linkedin.com/in/sarah-chen-3/']]);
  });

  it('finds a target Apollo never returned', async () => {
    // The behaviour this path exists for. Apollo's roster has only Priya, so the
    // shortlist path would have rejected this target outright; the whole-roster
    // fetch supplies them, and the presence check runs after the merge.
    const { deps } = makeTinyDeps();
    const r = await lookup(deps, tinyOpts);
    expect(r.target.linkedinSlug).toBe('sarah-chen-3');
    expect(r.result.shown.length).toBeGreaterThan(0);
  });

  it('reports nothing as skipped, because nothing was pruned', async () => {
    const { deps } = makeTinyDeps();
    const r = await lookup(deps, tinyOpts);
    expect(r.skipped).toBe(0);
  });

  it('resolves a target that appears on no roster at all', async () => {
    // The Ramco case, and the reason the target now comes from their own profile.
    // Apollo caps a roster at 40 pages of 25, so Ramco Systems' 2,431 records are
    // truncated to 1,000 and a genuine current employee is simply absent. That
    // used to fail the whole lookup — reporting an auth problem, for a live
    // session. The target's profile is already cached from company resolution.
    const { deps } = makeTinyDeps([ACME_PROFILES[1]]); // roster excludes the target
    const r = await lookup(deps, tinyOpts);
    expect(r.target.linkedinSlug).toBe('sarah-chen-3');
  });

  it('still fails loudly when the target profile itself cannot be scraped', async () => {
    // A person who cannot be scraped is a real error and must not read as
    // "nobody can help", which is a different claim entirely.
    const { deps } = makeTinyDeps([]);
    (deps.harvest as unknown as { profiles: () => Promise<unknown[]> }).profiles = async () => [
      { element: null, status: 404, error: 'Profile not found', query: tinyOpts.targetUrl },
    ];
    await expect(lookup(deps, tinyOpts)).rejects.toThrow(/could not scrape a profile/);
  });

  it('keeps the shortlist path for a company over the threshold', async () => {
    // Same company url supplied, but Acme reports 310 employees.
    const { deps, profileCalls } = makeDeps();
    const r = await lookup(deps, { ...opts, targetCompanyUrl: 'https://www.linkedin.com/company/acme' });
    expect(r.enrichment).toBe('shortlist');
    // Two scrapes now: the target's own profile, then the pruned shortlist.
    expect(profileCalls.length).toBe(2);
    expect(profileCalls[0]).toEqual(['https://www.linkedin.com/in/sarah-chen-3/']);
  });
});
