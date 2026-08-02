import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeHarvestProfile,
  normalizeHarvestProfiles,
  defaultHarvestAccessors,
  type NormalizeOpts,
} from '../../src/normalize/harvest.js';
import { LlmClient } from '../../src/providers/llm.js';
import { DiskCache } from '../../src/providers/cache.js';
import { drainUnclassifiedTails } from '../../src/normalize/roles.js';
import { drainUnresolved } from '../../src/entities.js';
import type { AliasMap } from '../../src/entities.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-harvest-'));
  drainUnclassifiedTails();
  drainUnresolved();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function llm(chat?: (req: { user: string }) => Promise<string>): LlmClient {
  return new LlmClient({
    deployment: 'd',
    cache: new DiskCache(root),
    chat: chat ?? (async () => '{"results":[]}'),
  });
}

function opts(overrides: Partial<NormalizeOpts> = {}): NormalizeOpts {
  const aliases: AliasMap = {};
  return {
    side: 'external',
    aliases,
    llm: llm(),
    fetchedAt: '2026-07-30T00:00:00.000Z',
    ...overrides,
  };
}

describe('normalizeHarvestProfile — identity', () => {
  it('prefers a stable provider id over the slug', async () => {
    const raw = {
      id: 'abc123',
      linkedinUrl: 'https://www.linkedin.com/in/jane-doe',
      firstName: 'Jane',
      lastName: 'Doe',
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.linkedinId).toBe('abc123');
    expect(p.id).toBe('li:abc123');
  });

  it('canonicalises the slug from a linkedin URL', async () => {
    const raw = { linkedinUrl: 'https://www.linkedin.com/in/Jane-Doe/', name: 'Jane Doe' };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.linkedinSlug).toBe('jane-doe');
    expect(p.linkedinUrlRaw).toBe(raw.linkedinUrl);
    expect(p.id).toBe('slug:jane-doe');
  });

  it('never lets a raw URL land in linkedinSlug via the bare-slug fallback', async () => {
    // No linkedinUrl at all; publicIdentifier is itself a URL-shaped string. The
    // bare-slug regex must reject it (it contains ':' and '/'), not accept it.
    // A position is included so identity can still resolve at the name+org tier.
    const raw = {
      publicIdentifier: 'https://evil.example.com/in/jane',
      name: 'Jane Doe',
      experience: [{ companyName: 'Acme', title: 'Engineer' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.linkedinSlug).toBeNull();
  });

  it('accepts a bare publicIdentifier as the slug when no URL is present', async () => {
    const raw = { publicIdentifier: 'jane-doe123', name: 'Jane Doe' };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.linkedinSlug).toBe('jane-doe123');
    expect(p.id).toBe('slug:jane-doe123');
  });
});

describe('normalizeHarvestProfile — employment', () => {
  it('emits one company affiliation per position', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/multi',
      name: 'Multi Co',
      experience: [
        { companyName: 'Acme Corp', title: 'Engineer', startDate: '2018', endDate: '2020' },
        { companyName: 'Globex', title: 'Manager', startDate: '2020', endDate: 'Present' },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const companyAffs = p.affiliations.filter((a) => a.entityKind === 'company');
    expect(companyAffs).toHaveLength(2);
    expect(companyAffs[0]!.entityNameRaw).toBe('Acme Corp');
    expect(companyAffs[1]!.entityNameRaw).toBe('Globex');
    expect(companyAffs[1]!.interval.end).toEqual({ kind: 'current' });
  });

  it('skips a position with no company', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/nocorp',
      name: 'No Corp',
      experience: [{ title: 'Freelancer', startDate: '2019', endDate: 'Present' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.affiliations).toHaveLength(0);
  });

  it('parses dates, including Present becoming current, and leaves missing dates unknown', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/dated',
      name: 'Dated Person',
      experience: [
        { companyName: 'Acme', title: 'Engineer', startDate: '2018', endDate: 'Present' },
        { companyName: 'Initech', title: 'Analyst' },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const [acme, initech] = p.affiliations.filter((a) => a.entityKind === 'company');
    expect(acme!.interval).toEqual({ start: { kind: 'known', at: { year: 2018 } }, end: { kind: 'current' } });
    expect(initech!.interval).toEqual({ start: { kind: 'unknown' }, end: { kind: 'unknown' } });
  });

  it('produces a second affiliation for a cohort role, with the right child entity id and size basis', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/founder',
      name: 'A Founder',
      experience: [{ companyName: 'Acme Corp', title: 'Founding Engineer', startDate: '2015', endDate: '2018' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.affiliations).toHaveLength(2);
    const [company, cohort] = p.affiliations;
    expect(company!.entityKind).toBe('company');
    expect(cohort!.entityKind).toBe('company_cohort');
    expect(cohort!.entityId).toBe(`company_cohort:${company!.entityId}|founding team`);
    expect(cohort!.sizeBasis).toBe('title_cohort');
    expect(cohort!.sizeEst).toBe(10);
    expect(cohort!.interval).toEqual(company!.interval);
  });
});

describe('normalizeHarvestProfile — education', () => {
  it('emits a school affiliation plus a programme affiliation when a degree or field is present', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/student',
      name: 'A Student',
      education: [
        { schoolName: 'Stanford University', degree: 'MS', fieldOfStudy: 'Computer Science', period: '2013 - 2015' },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const school = p.affiliations.find((a) => a.entityKind === 'school');
    const program = p.affiliations.find((a) => a.entityKind === 'program');
    expect(school).toBeDefined();
    expect(school!.entityNameRaw).toBe('Stanford University');
    expect(school!.interval).toEqual({ start: { kind: 'known', at: { year: 2013 } }, end: { kind: 'known', at: { year: 2015 } } });
    expect(program).toBeDefined();
    expect(program!.entityId).toBe(`program:${school!.entityId}|ms computer science`);
  });

  it('emits only a school affiliation when neither degree nor field is present', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/student2',
      name: 'Another Student',
      education: [{ schoolName: 'Stanford University', period: '2013 - 2015' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.affiliations.filter((a) => a.entityKind === 'school')).toHaveLength(1);
    expect(p.affiliations.filter((a) => a.entityKind === 'program')).toHaveLength(0);
  });
});

describe('normalizeHarvestProfile — organizations, artifacts, recommendations', () => {
  it('emits an organization affiliation for volunteering', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/vol',
      name: 'Vol Unteer',
      volunteering: [{ organization: 'Red Cross', role: 'Board Member', startDate: '2019', endDate: 'Present' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const org = p.affiliations.find((a) => a.entityKind === 'organization');
    expect(org).toBeDefined();
    expect(org!.entityNameRaw).toBe('Red Cross');
    expect(org!.roleRaw).toBe('Board Member');
  });

  it('emits artifact affiliations with artifactKind set, for publications, patents, and projects', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/inventor',
      name: 'An Inventor',
      publications: [{ title: 'A Paper on Graphs' }],
      patents: [{ title: 'Widget Improvement', patentNumber: 'US1234567B2' }],
      projects: [{ title: 'Kubestr' }],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const artifacts = p.affiliations.filter((a) => a.entityKind === 'artifact');
    expect(artifacts).toHaveLength(3);
    expect(artifacts.map((a) => a.artifactKind).sort()).toEqual(['patent', 'project', 'publication']);
    const patent = artifacts.find((a) => a.artifactKind === 'patent')!;
    expect(patent.sizeEst).toBe(3);
    expect(patent.sizeBasis).toBe('kind_prior');
  });

  it('records recommendations with a canonicalised counterparty slug and never the body', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/recommended',
      name: 'Rec Ipient',
      recommendationsReceived: [
        { linkedinUrl: 'https://www.linkedin.com/in/Recommender-One', text: 'Great colleague, highly skilled.' },
      ],
      recommendationsGiven: [
        { linkedinUrl: 'https://www.linkedin.com/in/recommender-two' },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    expect(p.recommendations).toHaveLength(2);
    const received = p.recommendations.find((r) => r.direction === 'received')!;
    expect(received.counterpartySlug).toBe('recommender-one');
    expect(received.textPresent).toBe(true);
    const given = p.recommendations.find((r) => r.direction === 'written')!;
    expect(given.counterpartySlug).toBe('recommender-two');
    expect(given.textPresent).toBe(false);
    expect(JSON.stringify(p.recommendations)).not.toContain('Great colleague');
  });
});

describe('normalizeHarvestProfile — provenance', () => {
  it('names harvest as the provider and lists the fields it supplied', async () => {
    const raw = {
      id: 'abc',
      linkedinUrl: 'https://www.linkedin.com/in/full',
      name: 'Full Person',
      experience: [{ companyName: 'Acme', title: 'Engineer', startDate: '2018', endDate: 'Present' }],
    };
    const p = await normalizeHarvestProfile(raw, opts({ fetchedAt: '2026-01-01T00:00:00.000Z' }));
    expect(p.sources).toHaveLength(1);
    expect(p.sources[0]!.provider).toBe('harvest');
    expect(p.sources[0]!.fetchedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(p.sources[0]!.fields).toEqual(expect.arrayContaining(['id', 'linkedinUrl', 'name', 'positions']));
  });
});

describe('normalizeHarvestProfiles — batching', () => {
  it('makes a single inferRoles/LLM call for many profiles', async () => {
    let calls = 0;
    const client = llm(async () => {
      calls += 1;
      return '{"results":[]}';
    });
    // Titles designed to require the LLM residue path (no rule match) so the
    // batch actually reaches the model rather than resolving purely from rules.
    const raws = Array.from({ length: 5 }, (_, i) => ({
      linkedinUrl: `https://www.linkedin.com/in/person-${i}`,
      name: `Person ${i}`,
      experience: [{ companyName: `Company ${i}`, title: 'Zonal Coordinator, Special Projects' }],
    }));
    const { people } = await normalizeHarvestProfiles(raws, opts({ llm: client }));
    expect(people).toHaveLength(5);
    expect(calls).toBe(1);
  });
});

describe('normalizeHarvestProfiles — failure envelope', () => {
  const failureItem = {
    element: null,
    status: 404,
    error: 'Profile not found',
    query: 'https://www.linkedin.com/in/leah-kepping-hajizade/',
    originalQuery: 'https://www.linkedin.com/in/leah-kepping-hajizade/',
    retries: 1,
    requestId: 'req-1',
    entityId: null,
  };

  it('skips a failure item and counts it, reporting its failed query', async () => {
    const { people, skipped, failedQueries } = await normalizeHarvestProfiles([failureItem], opts());
    expect(people).toHaveLength(0);
    expect(skipped).toBe(1);
    expect(failedQueries).toEqual(['https://www.linkedin.com/in/leah-kepping-hajizade/']);
  });

  it('normalizes the good profiles in a mixed batch and still reports the failure', async () => {
    const good = {
      linkedinUrl: 'https://www.linkedin.com/in/good-one',
      name: 'Good One',
      experience: [{ companyName: 'Acme', title: 'Engineer' }],
    };
    const { people, skipped, failedQueries } = await normalizeHarvestProfiles(
      [failureItem, good],
      opts(),
    );
    expect(people).toHaveLength(1);
    expect(people[0]!.name).toBe('Good One');
    expect(skipped).toBe(1);
    expect(failedQueries).toEqual(['https://www.linkedin.com/in/leah-kepping-hajizade/']);
  });

  it('treats a success item with no status field as a profile, not a failure', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/no-status',
      name: 'No Status',
    };
    const { people, skipped } = await normalizeHarvestProfiles([raw], opts());
    expect(skipped).toBe(0);
    expect(people).toHaveLength(1);
    expect(people[0]!.name).toBe('No Status');
  });

  it('unwraps a populated element rather than normalizing the outer envelope', async () => {
    const raw = {
      element: {
        linkedinUrl: 'https://www.linkedin.com/in/wrapped',
        name: 'Wrapped Person',
        experience: [{ companyName: 'Acme', title: 'Engineer' }],
      },
    };
    const { people, skipped } = await normalizeHarvestProfiles([raw], opts());
    expect(skipped).toBe(0);
    expect(people).toHaveLength(1);
    expect(people[0]!.name).toBe('Wrapped Person');
    expect(people[0]!.linkedinSlug).toBe('wrapped');
  });
});

describe('normalizeHarvestProfile — company identity', () => {
  it('prefers companyUniversalName over the display name for the entity id, but keeps the display name as entityNameRaw', async () => {
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/exec',
      name: 'An Exec',
      experience: [
        {
          companyName: 'Bill & Melinda Gates Foundation',
          companyUniversalName: 'gates-foundation',
          title: 'Program Officer',
        },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts());
    const company = p.affiliations.find((a) => a.entityKind === 'company')!;
    expect(company.entityNameRaw).toBe('Bill & Melinda Gates Foundation');
    // The id is derived from the slug, not from hashing the display name.
    expect(company.entityId).not.toBe('company:name:bill melinda gates foundation');
    expect(company.entityId).toBe('company:name:gates foundation');
  });

  it('still resolves via a domain-derived alias (entity-bridge) ahead of the slug fallback', async () => {
    const aliases: AliasMap = {
      'gates foundation': 'company:domain:gatesfoundation.org',
    };
    const raw = {
      linkedinUrl: 'https://www.linkedin.com/in/exec2',
      name: 'Another Exec',
      experience: [
        {
          companyName: 'Gates Foundation',
          companyUniversalName: 'a-totally-different-slug',
          title: 'Program Officer',
        },
      ],
    };
    const p = await normalizeHarvestProfile(raw, opts({ aliases }));
    const company = p.affiliations.find((a) => a.entityKind === 'company')!;
    expect(company.entityId).toBe('company:domain:gatesfoundation.org');
  });
});

describe('defaultHarvestAccessors — sanity', () => {
  it('reads the expected shape directly', () => {
    expect(defaultHarvestAccessors.positionCompany({ companyName: 'Acme' })).toBe('Acme');
    expect(defaultHarvestAccessors.educationSchool({ schoolName: 'MIT' })).toBe('MIT');
  });
});

describe('normalizeHarvestProfiles — function slices', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'graphld-fn-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  /** Rules classify these titles, so no model call is needed. */
  function profileWith(position: string): unknown {
    return {
      id: 'ACoAFN',
      publicIdentifier: 'fn-person',
      linkedinUrl: 'https://www.linkedin.com/in/fn-person/',
      firstName: 'Fn',
      lastName: 'Person',
      experience: [
        { companyName: 'Bigco', position, startDate: { month: 'Jan', year: 2020 }, endDate: { text: 'Present' } },
      ],
      education: [],
    };
  }

  async function normalize(position: string) {
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async () => '{"results":[]}',
    });
    const { people } = await normalizeHarvestProfiles([profileWith(position)], {
      side: 'external', aliases: {}, llm, fetchedAt: '2026-07-30T00:00:00.000Z',
    });
    return people[0]!.affiliations;
  }

  it('adds a function slice beside the company affiliation', async () => {
    const affs = await normalize('Software Engineer');
    const fn = affs.find((a) => a.entityKind === 'company_function');
    expect(fn).toBeDefined();
    expect(fn!.function?.value).toBe('engineering');
    // Parent-scoped, so two engineers at *different* companies never match here.
    expect(fn!.entityId).toContain('|engineering');
    expect(fn!.entityId.startsWith('company_function:')).toBe(true);
    // Size is left for unitsize: a share is meaningless until the parent's
    // headcount is known.
    expect(fn!.sizeEst).toBeNull();
  });

  it('renders qualified by the company, since this string is the evidence line', async () => {
    const affs = await normalize('Software Engineer');
    const fn = affs.find((a) => a.entityKind === 'company_function')!;
    expect(fn.entityNameRaw).toBe('Bigco engineering');
  });

  it('yields to a named team, which is the more specific claim', async () => {
    // Emitting both would enter two corroborating edges for one fact about one
    // position, which the noisy-OR would read as independent support.
    const affs = await normalize('Engineering Manager, Payments');
    expect(affs.some((a) => a.entityKind === 'company_unit')).toBe(true);
    expect(affs.some((a) => a.entityKind === 'company_function')).toBe(false);
  });

  it('emits nothing when the function is unclassified', async () => {
    const affs = await normalize('Zonal Coordinator');
    const fn = affs.find((a) => a.entityKind === 'company_function');
    if (fn) expect(fn.function?.value).not.toBe('other');
  });
});

describe('normalizeHarvestProfiles — placeholder employers', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'graphld-ph-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  async function affsFor(companyName: string) {
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root), chat: async () => '{"results":[]}',
    });
    const { people } = await normalizeHarvestProfiles(
      [{
        id: 'ACoAPH', publicIdentifier: 'ph', linkedinUrl: 'https://www.linkedin.com/in/ph/',
        firstName: 'P', lastName: 'H',
        experience: [
          { companyName, position: 'Consultant', startDate: { month: 'Jan', year: 2020 }, endDate: { text: 'Present' } },
          { companyName: 'Realco', position: 'Engineer', startDate: { month: 'Jan', year: 2018 }, endDate: { month: 'Dec', year: 2019 } },
        ],
        education: [],
      }],
      { side: 'external', aliases: {}, llm, fetchedAt: '2026-07-31T00:00:00.000Z' },
    );
    return people[0]!.affiliations;
  }

  it('drops LinkedIn placeholder employers entirely', async () => {
    // Two people who both picked "Self-employed" from a dropdown share no
    // history, but it resolves to one entity id and matches like any employer.
    // A real tier-2 run surfaced three candidates bridging on it.
    for (const name of ['Self-employed', 'Freelance', 'Independent Contractor', 'Stealth Startup', 'Unemployed']) {
      const affs = await affsFor(name);
      expect(affs.some((a) => a.entityNameRaw === name)).toBe(false);
    }
  });

  it('keeps the real employer on the same profile', async () => {
    const affs = await affsFor('Self-employed');
    expect(affs.some((a) => a.entityNameRaw === 'Realco')).toBe(true);
  });

  it('drops the function slice with it, not just the company', async () => {
    // Otherwise "Self-employed engineering" survives as a matchable entity.
    const affs = await affsFor('Self-employed');
    expect(affs.some((a) => /self/i.test(a.entityId))).toBe(false);
  });

  it('does not drop a real company whose name merely contains a placeholder word', async () => {
    // "Independent Bank" is a bank; only an exact normalized match is a placeholder.
    const affs = await affsFor('Independent Bank Group');
    expect(affs.some((a) => a.entityNameRaw === 'Independent Bank Group')).toBe(true);
  });
});

describe('generic project titles are not shared artifacts', () => {
  // An artifact edge is a FLOOR and bypasses the whole multiplier chain — no size, duration or
  // gap discount can touch it — because two people who built something together did so on
  // purpose. That reasoning collapses when the "something" is called "Portfolio Website".
  //
  // Measured: this produced the TOP-RANKED lead of a 4,405-target run at 0.75. One person built
  // a React portfolio in Jun 2025; the other built his own, at his own GitHub Pages, from Jan
  // 2021. Different years, different descriptions. They have never met, and nothing downstream
  // could argue the score down.
  it.each([
    'Portfolio Website', 'portfolio website', 'Personal Website', 'Capstone Project',
    'Side Project', 'Thesis', 'Machine Learning Project', 'Todo App',
  ])('drops %s', async (title) => {
    const p = await normalizeHarvestProfile({ linkedinUrl: 'https://www.linkedin.com/in/x', name: 'X', projects: [{ title }] }, opts());
    expect(p.affiliations.filter((a) => a.entityKind === 'artifact')).toHaveLength(0);
  });

  it.each(['Kubestr', 'Tenant Lifecycle K8s Controller', 'Apache Kafka', 'Project Loom'])(
    'keeps %s, which names something', async (title) => {
      const p = await normalizeHarvestProfile({ linkedinUrl: 'https://www.linkedin.com/in/x', name: 'X', projects: [{ title }] }, opts());
      expect(p.affiliations.filter((a) => a.entityKind === 'artifact')).toHaveLength(1);
    });

  it('keeps a generic title when the artifact carries an identifier', async () => {
    // A patent number names one specific thing, whatever the title says.
    const p = await normalizeHarvestProfile(
      { linkedinUrl: 'https://www.linkedin.com/in/x', name: 'X', patents: [{ title: 'Website', patentNumber: 'US1234567B2' }] }, opts());
    expect(p.affiliations.filter((a) => a.entityKind === 'artifact')).toHaveLength(1);
  });

  it('never drops a patent or publication for a generic-sounding title', async () => {
    // Their titles are specific by nature, and the guard is scoped to projects only.
    const p = await normalizeHarvestProfile(
      { linkedinUrl: 'https://www.linkedin.com/in/x', name: 'X', publications: [{ title: 'Thesis' }] }, opts());
    expect(p.affiliations.filter((a) => a.entityKind === 'artifact')).toHaveLength(1);
  });
});
