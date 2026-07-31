import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCompany, type IndexDeps } from '../../src/pipeline/index-company.js';
import { openDb } from '../../src/store/db.js';
import { loadPeople } from '../../src/store/people.js';
import { DiskCache } from '../../src/providers/cache.js';
import { LlmClient } from '../../src/providers/llm.js';
import { loadScoringConfig } from '../../src/score/config.js';

let root: string;
let db: ReturnType<typeof openDb>;

const NOW = { year: 2026, month: 7 };
const FETCHED = '2026-07-30T00:00:00.000Z';

const APOLLO_RAW = {
  people: [
    {
      id: 'a1',
      name: 'Mira Salvi',
      title: 'VP Marketing',
      linkedin_url: 'https://www.linkedin.com/in/mira-salvi-99/',
      organization_name: 'Ourco',
      departments: ['marketing'],
      seniority: 'vp',
      account: { name: 'Ourco', domain: 'ourco.com', estimated_num_employees: 480 },
    },
    {
      id: 'a2',
      name: 'Noor Haddad',
      title: 'Warehouse Supervisor',
      linkedin_url: null,
      organization_name: 'Ourco',
      account: { name: 'Ourco', domain: 'ourco.com', estimated_num_employees: 480 },
    },
    {
      id: 'a3',
      name: 'Only In Apollo',
      title: 'Account Executive',
      linkedin_url: 'https://www.linkedin.com/in/only-in-apollo-7/',
      organization_name: 'Ourco',
      departments: ['sales'],
      seniority: 'entry',
      account: { name: 'Ourco', domain: 'ourco.com', estimated_num_employees: 480 },
    },
  ],
};

const HARVEST_EMPLOYEES = [
  { id: 'ACoAAA1', name: 'Mira Salvi', linkedinUrl: 'https://www.linkedin.com/in/mira-salvi-99/' },
  { id: 'ACoAAA2', name: 'Dev Sharma', linkedinUrl: 'https://www.linkedin.com/in/dev-sharma-12/' },
];

const HARVEST_PROFILES = [
  {
    id: 'ACoAAA2',
    publicIdentifier: 'dev-sharma-12',
    linkedinUrl: 'https://www.linkedin.com/in/dev-sharma-12/',
    name: 'Dev Sharma',
    location: { city: 'Bengaluru', country: 'India' },
    experience: [
      {
        companyName: 'Ourco',
        companyDomain: 'ourco.com',
        position: 'Senior Engineer',
        startDate: 'Jan 2021',
        endDate: 'Present',
      },
    ],
    education: [],
  },
  {
    id: 'ACoAAA1',
    publicIdentifier: 'mira-salvi-99',
    linkedinUrl: 'https://www.linkedin.com/in/mira-salvi-99/',
    name: 'Mira Salvi',
    location: { city: 'Bengaluru', country: 'India' },
    experience: [
      { companyName: 'Stripe', position: 'Engineering Manager, Payments', startDate: 'Jan 2018', endDate: 'Mar 2020' },
      { companyName: 'Ourco', companyDomain: 'ourco.com', position: 'VP Marketing', startDate: 'Apr 2020', endDate: 'Present' },
    ],
    education: [{ schoolName: 'MIT', degree: 'MBA', fieldOfStudy: 'Business', period: '2014 - 2016' }],
  },
  {
    id: 'ACoAAA3',
    publicIdentifier: 'only-in-apollo-7',
    linkedinUrl: 'https://www.linkedin.com/in/only-in-apollo-7/',
    name: 'Only In Apollo',
    location: null,
    experience: [
      // Neither aliased nor domain-bridged, so this one must land in the
      // unresolved diagnostic — that list is how the alias file grows.
      { companyName: 'Tiny Startup Pvt Ltd', position: 'Founding Engineer', startDate: 'Jan 2021', endDate: 'Jan 2023' },
      { companyName: 'Ourco', position: 'Account Executive', startDate: 'Feb 2023', endDate: 'Present' },
    ],
    education: [],
  },
];

function makeDeps(): { deps: IndexDeps; calls: string[] } {
  const cache = new DiskCache(join(root, 'cache'));
  const calls: string[] = [];

  const apollo = {
    async searchAllPages(
      _bodyFor: (page: number) => Record<string, unknown>,
      _ctx: string,
      _opts?: { maxPages?: number },
    ) {
      calls.push('apollo.searchAllPages');
      return { responses: [APOLLO_RAW], totalPages: 1, pagesFetched: 1, truncated: false };
    },
  } as unknown as IndexDeps['apollo'];

  const harvest = {
    async companyEmployees(_c: string, _m: number) {
      calls.push('harvest.employees');
      return HARVEST_EMPLOYEES;
    },
    async profiles(urls: string[]) {
      calls.push(`harvest.profiles:${urls.length}`);
      return HARVEST_PROFILES;
    },
  } as unknown as IndexDeps['harvest'];

  const llm = new LlmClient({ deployment: 'd', cache, chat: async () => JSON.stringify({ results: [] }) });

  return {
    deps: {
      apollo,
      harvest,
      llm,
      db,
      aliases: { stripe: 'company:stripe', mit: 'school:mit' },
      now: NOW,
      fetchedAt: FETCHED,
      maxRosterPages: 20,
      functionShares: loadScoringConfig().entity.functionShare,
    },
    calls,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-index-'));
  db = openDb(':memory:');
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const opts = {
  domain: 'ourco.com',
  companyUrl: 'https://www.linkedin.com/company/ourco',
  side: 'internal' as const,
};

describe('indexCompany — orchestration', () => {
  it('calls both indexers and then enriches the union once', async () => {
    const { deps, calls } = makeDeps();
    await indexCompany(deps, opts);
    expect(calls).toContain('apollo.searchAllPages');
    expect(calls).toContain('harvest.employees');
    expect(calls.filter((c) => c.startsWith('harvest.profiles'))).toHaveLength(1);
  });

  it('scrapes only the people Apollo found that the roster missed', async () => {
    const { deps, calls } = makeDeps();
    await indexCompany(deps, opts);
    // The company-employees roster already returns FULL histories, so re-scraping
    // the people it covered buys nothing and costs a scrape each. Of mira (both),
    // dev (roster only) and only-in-apollo (Apollo only), just the last needs a
    // profile fetch. Indexing Brex the old way meant ~1000 redundant scrapes.
    expect(calls.find((c) => c.startsWith('harvest.profiles'))).toBe('harvest.profiles:1');
  });

  it('still counts the full union for coverage, not just what it scraped', async () => {
    const { deps } = makeDeps();
    const { coverage } = await indexCompany(deps, opts);
    expect(coverage.unionUrls).toBe(3);
  });

  it('persists people with the requested side', async () => {
    const { deps } = makeDeps();
    await indexCompany(deps, opts);
    const stored = loadPeople(db, 'internal');
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((p) => p.side === 'internal')).toBe(true);
  });

  it('deduplicates the person present in both indexers', async () => {
    const { deps } = makeDeps();
    await indexCompany(deps, opts);
    const mira = loadPeople(db, 'internal').filter((p) => p.name === 'Mira Salvi');
    expect(mira).toHaveLength(1);
  });

  it('keeps the deep history from harvest on the merged record', async () => {
    const { deps } = makeDeps();
    await indexCompany(deps, opts);
    const mira = loadPeople(db, 'internal').find((p) => p.name === 'Mira Salvi')!;
    expect(mira.affiliations.some((a) => a.entityId === 'company:stripe')).toBe(true);
    expect(mira.affiliations.some((a) => a.entityKind === 'school' && a.entityId === 'school:mit')).toBe(true);
  });

  it('fills unit size estimates from entity headcount', async () => {
    const { deps } = makeDeps();
    await indexCompany(deps, opts);
    const dev = loadPeople(db, 'internal').find((p) => p.name === 'Dev Sharma')!;
    const ourco = dev.affiliations.find((a) => a.entityNameRaw === 'Ourco')!;
    expect(ourco.sizeEst).not.toBeNull();
  });

  it('reports the number indexed', async () => {
    const { deps } = makeDeps();
    const r = await indexCompany(deps, opts);
    expect(r.indexed).toBe(loadPeople(db, 'internal').length);
  });
});

describe('indexCompany — coverage measurement', () => {
  it('counts people and usable urls per source', async () => {
    const { deps } = makeDeps();
    const { coverage } = await indexCompany(deps, opts);
    expect(coverage.apolloPeople).toBe(3);
    expect(coverage.apolloWithUrl).toBe(2);
    expect(coverage.harvestPeople).toBe(2);
    expect(coverage.harvestWithUrl).toBe(2);
  });

  it('counts the union of urls', async () => {
    const { deps } = makeDeps();
    const { coverage } = await indexCompany(deps, opts);
    expect(coverage.unionUrls).toBe(3);
  });

  it('reports what apollo adds that harvest missed, as a share of the union', async () => {
    const { deps } = makeDeps();
    const { coverage } = await indexCompany(deps, opts);
    // only-in-apollo-7 is the one url harvest did not have; union is 3.
    expect(coverage.apolloOnlyUrls).toBe(1);
    expect(coverage.apolloIncrementalPct).toBeCloseTo(33.3, 1);
  });
});

describe('indexCompany — diagnostics', () => {
  it('surfaces entity names that fell through to name hashing', async () => {
    const { deps } = makeDeps();
    const r = await indexCompany(deps, opts);
    // A past employer that is neither in the alias file nor domain-bridged falls
    // through to a name hash, and must be reported so the alias file can grow.
    expect(r.unresolvedEntities).toContain('tiny startup');
  });

  it('resolves a company to the same id regardless of what Apollo returned', async () => {
    // The property that replaced `bridgeEntityAliases`, and whose absence was a
    // real bug. Bridging rewrote a Harvest position's entity id to Apollo's
    // `company:domain:...` form, so identity depended on which alias map a
    // particular run happened to build. Index and lookup are separate runs: our
    // side was stored as `company:name:layerupai` while a later lookup resolved
    // the same company to `company:domain:uselayerup.com`, and the CLI reported
    // "no strong path" for a pair the scripts scored at 0.92. Every test missed
    // it because tests normalize both sides in one call with one alias map.
    const idsFor = async (organizationDomain: string | null): Promise<string[]> => {
      const { deps } = makeDeps();
      (deps.apollo as unknown as { searchAllPages: () => Promise<unknown> }).searchAllPages = async () => ({
        responses: [{
          people: APOLLO_RAW.people.map((p) => ({
            ...p,
            account: organizationDomain === null
              ? { name: 'Ourco', estimated_num_employees: 480 }
              : { name: 'Ourco', domain: organizationDomain, estimated_num_employees: 480 },
          })),
        }],
        totalPages: 1, pagesFetched: 1, truncated: false,
      });
      await indexCompany(deps, opts);
      // Distinct ids, since the question is identity, not how many people share it.
      return [...new Set(
        loadPeople(deps.db, 'internal')
          .flatMap((p) => p.affiliations)
          .filter((a) => a.entityNameRaw === 'Ourco')
          .map((a) => a.entityId)
          .filter((id) => id.startsWith('company:name:')),
      )].sort();
    };

    const withDomain = await idsFor('ourco.com');
    const withoutDomain = await idsFor(null);
    expect(withDomain.length).toBeGreaterThan(0);
    expect(withDomain).toEqual(withoutDomain);
  });

  it('gives every affiliation at the indexed company a size estimate', async () => {
    // The observable consequence of the bridge: the entity lookup hits, so
    // estimateSizes can age Apollo's headcount instead of leaving sizeEst null and
    // dropping the affiliation into the unknown-size scoring bucket.
    const { deps } = makeDeps();
    await indexCompany(deps, opts);
    const stored = loadPeople(deps.db, 'internal');
    const atOurco = stored.flatMap((p) =>
      p.affiliations.filter((a) => a.entityId === 'company:domain:ourco.com'),
    );
    expect(atOurco.length).toBeGreaterThan(0);
    expect(atOurco.every((a) => a.sizeEst !== null)).toBe(true);
  });
});

describe('indexCompany — roster pagination reporting', () => {
  it('reports the pages fetched and total_pages from a fully-paginated roster', async () => {
    const { deps } = makeDeps();
    (deps.apollo as unknown as {
      searchAllPages: (
        bodyFor: (page: number) => Record<string, unknown>,
        ctx: string,
        opts?: { maxPages?: number },
      ) => Promise<{ responses: unknown[]; totalPages: number | null; pagesFetched: number; truncated: boolean }>;
    }).searchAllPages = async () => ({
      responses: [APOLLO_RAW],
      totalPages: 3,
      pagesFetched: 3,
      truncated: false,
    });

    const { coverage } = await indexCompany(deps, opts);
    expect(coverage.apolloRosterPages).toBe(3);
    expect(coverage.apolloRosterTotalPages).toBe(3);
    expect(coverage.apolloRosterTruncated).toBe(false);
  });

  it('surfaces truncation rather than reporting a partial roster as complete', async () => {
    const { deps } = makeDeps();
    (deps.apollo as unknown as {
      searchAllPages: (
        bodyFor: (page: number) => Record<string, unknown>,
        ctx: string,
        opts?: { maxPages?: number },
      ) => Promise<{ responses: unknown[]; totalPages: number | null; pagesFetched: number; truncated: boolean }>;
    }).searchAllPages = async () => ({
      responses: [APOLLO_RAW],
      totalPages: 200,
      pagesFetched: 20,
      truncated: true,
    });

    const { coverage } = await indexCompany(deps, opts);
    expect(coverage.apolloRosterTruncated).toBe(true);
    expect(coverage.apolloRosterPages).toBe(20);
    expect(coverage.apolloRosterTotalPages).toBe(200);
  });
});
