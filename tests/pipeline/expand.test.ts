import { describe, it, expect } from 'vitest';
import type { Affiliation, Entity, Person } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import { expansionCandidates, fetchBudget, gateExpansion } from '../../src/pipeline/expand.js';
import { companyUrlEntities, withCompanyUrls } from '../../src/normalize/company.js';

const SAMAIPATA_URL = 'https://www.linkedin.com/company/samaipata/';

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:name:acme',
    entityKind: 'company',
    entityNameRaw: 'Acme',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: null,
    sizeBasis: null,
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: currentEnd },
    ...overrides,
  };
}

function person(id: string, affiliations: Affiliation[], overrides: Partial<Person> = {}): Person {
  return {
    id,
    linkedinId: null,
    linkedinSlug: id,
    linkedinUrlRaw: null,
    name: id,
    side: 'internal',
    sources: [],
    possibleDuplicate: null,
    affiliations,
    recommendations: [],
    fetchedAt: '2026-07-30T00:00:00.000Z',
    ...overrides,
  };
}

function entity(id: string, overrides: Partial<Entity> = {}): Entity {
  return {
    id, kind: 'company', name: id, domain: null,
    headcountCurrent: null, parentEntityId: null, aliases: [], ...overrides,
  };
}

/** A page as the company actor returns it. */
function page(slug: string, opts: { industries?: string[]; headcount?: number | null } = {}): unknown {
  return {
    universalName: slug,
    name: slug,
    industries: (opts.industries ?? []).map((n) => ({ name: n })),
    employeeCount: opts.headcount ?? null,
  };
}

describe('expansionCandidates', () => {
  const investor = person('inigo', [
    // The stated relationship: a board seat at a company we hold.
    affiliation({ entityId: 'company_cohort:company:name:enginy>investors and board', entityKind: 'company_cohort', entityNameRaw: 'Enginy Investors and Board', roleRaw: 'Investors and Board' }),
    // The day job, which is the fund worth expanding.
    affiliation({ entityId: 'company:name:samaipata', entityNameRaw: 'Samaipata', roleRaw: 'Partner' }),
  ]);
  const target = person('conor', [affiliation({ entityId: 'company:name:nory', entityNameRaw: 'Nory', roleRaw: 'CEO' })], { side: 'external' });

  const entities = new Map<string, Entity>([
    ['company:name:samaipata', entity('company:name:samaipata', { linkedinUrl: SAMAIPATA_URL })],
  ]);

  it("expands the current employer of one of our people holding a board seat", () => {
    const out = expansionCandidates({ internal: [investor], target, entities });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ url: SAMAIPATA_URL, rule: 'investor_fund', entityId: 'company:name:samaipata' });
    expect(out[0]!.why).toContain('Samaipata');
  });

  it('cannot expand a company with no persisted url, and says nothing about it', () => {
    // This is the whole reason `linkedinUrl` is persisted at index time. Our side is
    // loaded from SQLite, so a company we never recorded an url for is a bare name —
    // and a name cannot be fetched.
    const out = expansionCandidates({ internal: [investor], target, entities: new Map() });
    expect(out).toEqual([]);
  });

  it("expands the target's own past employers but never their current one", () => {
    const t = person('conor', [
      affiliation({ entityId: 'company:name:nory', entityNameRaw: 'Nory', roleRaw: 'CEO' }),
      affiliation({
        entityId: 'company:name:madegg', entityNameRaw: 'Mad Egg', roleRaw: 'Founder',
        interval: { start: knownAt(2016, 1), end: knownAt(2019, 6) },
      }),
    ], { side: 'external' });
    const withUrls = new Map<string, Entity>([
      ['company:name:nory', entity('company:name:nory', { linkedinUrl: 'https://www.linkedin.com/company/nory/' })],
      ['company:name:madegg', entity('company:name:madegg', { linkedinUrl: 'https://www.linkedin.com/company/madegg/' })],
    ]);
    const out = expansionCandidates({ internal: [], target: t, entities: withUrls });
    expect(out.map((c) => c.rule)).toEqual(['target_past_employer']);
    expect(out[0]!.why).toContain('Mad Egg');
  });

  it('does not expand a plain employee — only investor and board-seat holders', () => {
    const plain = person('dev', [affiliation({ entityId: 'company:name:samaipata', entityNameRaw: 'Samaipata', roleRaw: 'Engineer' })]);
    expect(expansionCandidates({ internal: [plain], target, entities })).toEqual([]);
  });

  it('deduplicates one company reached by two people', () => {
    const second = person('adria', [
      affiliation({ entityId: 'company_cohort:company:name:enginy>investors and board', entityKind: 'company_cohort', entityNameRaw: 'Enginy Investors and Board', roleRaw: 'Investors and Board' }),
      affiliation({ entityId: 'company:name:samaipata', entityNameRaw: 'Samaipata', roleRaw: 'Principal' }),
    ]);
    expect(expansionCandidates({ internal: [investor, second], target, entities })).toHaveLength(1);
  });
});

describe('gateExpansion', () => {
  const fund = { url: SAMAIPATA_URL, entityId: 'company:name:samaipata', name: 'Samaipata', why: 'X @ Samaipata', rule: 'investor_fund' as const };
  const pastEmployer = {
    url: 'https://www.linkedin.com/company/accenture/', entityId: 'company:name:accenture',
    name: 'Accenture', why: 'Conor previously at Accenture', rule: 'target_past_employer' as const,
  };

  it('keeps a small fund', () => {
    const { keep } = gateExpansion({
      candidates: [fund],
      pages: [page('samaipata', { industries: ['venture capital and private equity principals'], headcount: 34 })],
      entities: new Map(), already: [], smallCompanyMax: 250,
    });
    expect(keep).toHaveLength(1);
  });

  it('refuses a small company that is not a fund', () => {
    // Size alone kept a restaurant group and a student society. The industry check is
    // what tells a fund from its portfolio.
    const { keep, skipped } = gateExpansion({
      candidates: [{ ...fund, url: 'https://www.linkedin.com/company/amphora/', entityId: 'company:name:amphora', name: 'Amphora' }],
      pages: [page('amphora', { industries: ['software development'], headcount: 12 })],
      entities: new Map(), already: [], smallCompanyMax: 250,
    });
    expect(keep).toEqual([]);
    expect(skipped[0]!.reason).toBe('software development');
  });

  it('refuses an unknown size rather than fetching blind', () => {
    // The gate used to read `size !== null && size > max`, so an unknown size PASSED.
    // Accenture went through at 695,247 people and starved out the roster that held
    // the answer.
    const { keep, skipped } = gateExpansion({
      candidates: [pastEmployer], pages: [], entities: new Map(), already: [], smallCompanyMax: 250,
    });
    expect(keep).toEqual([]);
    expect(skipped[0]!.reason).toBe('size unknown, refusing to fetch blind');
  });

  it('falls back to the entity for size when the page will not resolve', () => {
    // The script matched on a normalised company NAME here and returned null for
    // Accenture while holding its headcount under the id all along.
    const { keep, skipped } = gateExpansion({
      candidates: [pastEmployer],
      pages: [],
      entities: new Map([['company:name:accenture', entity('company:name:accenture', { headcountCurrent: 695_247 })]]),
      already: [], smallCompanyMax: 250,
    });
    expect(keep).toEqual([]);
    expect(skipped[0]!.reason).toBe('695247 people, too large to fetch');
  });

  it('refuses a roster this lookup already holds', () => {
    const { keep, skipped } = gateExpansion({
      candidates: [pastEmployer], pages: [], entities: new Map(),
      already: [pastEmployer.url.toUpperCase()], smallCompanyMax: 250,
    });
    expect(keep).toEqual([]);
    expect(skipped[0]!.reason).toBe('already fetched');
  });

  it('applies the industry check to funds only, never to a past employer', () => {
    const { keep } = gateExpansion({
      candidates: [pastEmployer],
      pages: [page('accenture', { industries: ['business consulting and services'], headcount: 40 })],
      entities: new Map(), already: [], smallCompanyMax: 250,
    });
    expect(keep).toHaveLength(1);
  });
});

describe('gateExpansion — numeric company urls', () => {
  it('pairs a page by NAME when the url is numeric rather than a slug', () => {
    // A LinkedIn company url is not always a slug: Northzone is `/company/601679/` and
    // Vestigo Ventures is `/company/10472198/`. Slug-in-url matching can never succeed
    // there, so two real venture funds were reported "not resolvable as a fund" and
    // rejected — the wrong answer arrived at by the right rule.
    const { keep } = gateExpansion({
      candidates: [{
        url: 'https://www.linkedin.com/company/601679/', entityId: 'company:name:northzone',
        name: 'Northzone', why: 'X @ Northzone', rule: 'investor_fund' as const,
      }],
      pages: [page('northzone', { industries: ['venture capital and private equity principals'], headcount: 60 })],
      entities: new Map(), already: [], smallCompanyMax: 250,
    });
    expect(keep).toHaveLength(1);
  });
});

describe('fetchBudget', () => {
  it('scales with the number of rosters so none starves another', () => {
    expect(fetchBudget([1, 2, 3].map((n) => ({ url: `u${n}`, entityId: `e${n}`, name: `n${n}`, why: '', rule: 'investor_fund' as const })), 250)).toBe(750);
  });

  it('never returns zero for an empty batch', () => {
    expect(fetchBudget([], 250)).toBe(250);
  });
});

describe('companyUrlEntities', () => {
  it('records the page url a position names, under the id the position resolves to', () => {
    const out = companyUrlEntities(
      [{ experience: [{ companyName: 'Samaipata', companyLinkedinUrl: SAMAIPATA_URL }] }],
      {},
    );
    const e = [...out.values()][0]!;
    expect(e.linkedinUrl).toBe(SAMAIPATA_URL);
    expect(e.name).toBe('Samaipata');
    // A stub carries no size: only a company page is authoritative about that.
    expect(e.headcountCurrent).toBeNull();
  });

  it('ignores a position with no company url', () => {
    expect(companyUrlEntities([{ experience: [{ companyName: 'Acme' }] }], {}).size).toBe(0);
  });

  it('registers under the SLUG id as well as the name id', () => {
    // An affiliation frequently resolves its id from the company slug, not the display name:
    //   affiliation  company:name:flybridge capital           (slug "flybridge-capital")
    //   name-only    company:name:flybridge capital partners  (name "Flybridge Capital Partners")
    // A name-only stub could never be found by the affiliation that needed it, and fund
    // expansion silently missed Flybridge Capital, Link Ventures and PSG as a result.
    const out = companyUrlEntities([{
      experience: [{
        companyName: 'Flybridge Capital Partners',
        companyLinkedinUrl: 'https://www.linkedin.com/company/flybridge-capital/',
      }],
    }], {});
    expect([...out.keys()].sort()).toEqual([
      'company:name:flybridge capital', 'company:name:flybridge capital partners',
    ]);
  });

  it('does not turn a numeric company url into a slug alias', () => {
    // `/company/601679/` names no company. Treating the digits as a slug would make one
    // alias collide across every numerically-addressed company.
    const out = companyUrlEntities([{
      experience: [{ companyName: 'Northzone', companyLinkedinUrl: 'https://www.linkedin.com/company/601679/' }],
    }], {});
    expect([...out.keys()]).toEqual(['company:name:northzone']);
  });

  it('merges an url into an existing entity without blanking its headcount', () => {
    // `saveEntities` overwrites a row's whole document, so a stub written as its own
    // pass would destroy the two fields that do the discriminating in scoring.
    const existing = new Map([['company:name:samaipata', entity('company:name:samaipata', { headcountCurrent: 34, functionShares: { engineering: 0.2 } })]]);
    const merged = withCompanyUrls(existing, companyUrlEntities(
      [{ experience: [{ companyName: 'Samaipata', companyLinkedinUrl: SAMAIPATA_URL }] }], {},
    ));
    const e = merged.get('company:name:samaipata')!;
    expect(e.headcountCurrent).toBe(34);
    expect(e.functionShares).toEqual({ engineering: 0.2 });
    expect(e.linkedinUrl).toBe(SAMAIPATA_URL);
  });
});
