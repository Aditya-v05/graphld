import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeApolloPeople, hasUsableHistory } from '../../src/normalize/apollo.js';
import type { NormalizeOpts } from '../../src/normalize/harvest.js';
import { LlmClient } from '../../src/providers/llm.js';
import { DiskCache } from '../../src/providers/cache.js';
import { knownAt, currentEnd, unknownEndpoint } from '../../src/types.js';
import type { Affiliation, Person } from '../../src/types.js';
import type { AliasMap } from '../../src/entities.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-apollo-'));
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
    side: 'internal',
    aliases,
    llm: llm(),
    fetchedAt: '2026-07-30T00:00:00.000Z',
    ...overrides,
  };
}

const ONE_PERSON = {
  people: [
    {
      id: 'apollo-1',
      first_name: 'Jane',
      last_name: 'Doe',
      title: 'VP Marketing',
      linkedin_url: 'https://www.linkedin.com/in/jane-doe',
      city: 'San Francisco',
      state: 'CA',
      country: 'USA',
      organization_name: 'Acme Corp',
      organization: { domain: 'acme.com', estimated_num_employees: 500 },
      departments: ['marketing'],
      seniority: 'vp',
    },
  ],
};

describe('normalizeApolloPeople — affiliations', () => {
  it('gives each person exactly one affiliation, for their current company', async () => {
    const { people } = await normalizeApolloPeople(ONE_PERSON, opts());
    expect(people).toHaveLength(1);
    expect(people[0]!.affiliations).toHaveLength(1);
    expect(people[0]!.affiliations[0]!.entityKind).toBe('company');
    expect(people[0]!.affiliations[0]!.entityNameRaw).toBe('Acme Corp');
  });

  it('leaves the interval start unknown and the end current — never inventing a start date', async () => {
    const { people } = await normalizeApolloPeople(ONE_PERSON, opts());
    const aff = people[0]!.affiliations[0]! as Affiliation;
    expect(aff.interval).toEqual({ start: unknownEndpoint, end: currentEnd });
  });
});

describe('normalizeApolloPeople — entities', () => {
  it('extracts an Entity per company with headcount and domain', async () => {
    const { entities } = await normalizeApolloPeople(ONE_PERSON, opts());
    expect(entities).toHaveLength(1);
    expect(entities[0]!.kind).toBe('company');
    expect(entities[0]!.headcountCurrent).toBe(500);
    expect(entities[0]!.domain).toBe('acme.com');
  });

  it('does not duplicate an entity shared by two people', async () => {
    const raw = {
      people: [
        ONE_PERSON.people[0],
        {
          ...ONE_PERSON.people[0],
          id: 'apollo-2',
          linkedin_url: 'https://www.linkedin.com/in/john-smith',
          first_name: 'John',
          last_name: 'Smith',
        },
      ],
    };
    const { people, entities } = await normalizeApolloPeople(raw, opts());
    expect(people).toHaveLength(2);
    expect(entities).toHaveLength(1);
  });
});

describe('normalizeApolloPeople — department/seniority prior vs title inference', () => {
  it('lets title-derived seniority/function override Apollo\'s coarse department when they disagree', async () => {
    // Apollo's own fields say marketing/vp; the title says engineering director.
    const raw = {
      people: [
        {
          ...ONE_PERSON.people[0],
          title: 'Director of Engineering',
          departments: ['marketing'],
          seniority: 'vp',
        },
      ],
    };
    const { people } = await normalizeApolloPeople(raw, opts());
    const aff = people[0]!.affiliations[0]!;
    expect(aff.function?.value).toBe('engineering');
    expect(aff.seniority?.value).toBe('director');
  });

  it('falls back to the Apollo prior, at lower confidence, when the title does not resolve a fact', async () => {
    const raw = {
      people: [
        {
          ...ONE_PERSON.people[0],
          title: 'Zonal Coordinator, Special Projects', // unclassifiable by rules
          departments: ['marketing'],
          seniority: 'vp',
        },
      ],
    };
    const { people } = await normalizeApolloPeople(raw, opts());
    const aff = people[0]!.affiliations[0]!;
    expect(aff.function?.value).toBe('marketing');
    expect(aff.seniority?.value).toBe('vp');
    expect(aff.function!.confidence).toBeLessThan(0.9);
    expect(aff.seniority!.confidence).toBeLessThan(0.9);
  });
});

describe('normalizeApolloPeople — roster coverage', () => {
  it('keeps a person with no LinkedIn URL', async () => {
    const raw = {
      people: [
        { first_name: 'No', last_name: 'Url', title: 'Analyst', organization_name: 'Acme Corp' },
      ],
    };
    const { people } = await normalizeApolloPeople(raw, opts());
    expect(people).toHaveLength(1);
    expect(people[0]!.linkedinUrlRaw).toBeNull();
    expect(people[0]!.linkedinSlug).toBeNull();
    expect(people[0]!.affiliations[0]!.roleRaw).toBe('Analyst');
  });

  it('normalizes an empty roster to no people and no entities', async () => {
    const { people, entities } = await normalizeApolloPeople({ people: [] }, opts());
    expect(people).toEqual([]);
    expect(entities).toEqual([]);
  });
});

describe('hasUsableHistory', () => {
  function person(affiliations: Affiliation[]): Person {
    return {
      id: 'p1',
      linkedinId: null,
      linkedinSlug: null,
      linkedinUrlRaw: null,
      name: 'Someone',
      side: 'internal',
      sources: [],
      fetchedAt: '2026-07-30T00:00:00.000Z',
      possibleDuplicate: null,
      affiliations,
      recommendations: [],
    };
  }

  it('is false for an Apollo-only record: one affiliation, unknown start, no dated past', async () => {
    const { people } = await normalizeApolloPeople(ONE_PERSON, opts());
    expect(hasUsableHistory(people[0]!)).toBe(false);
  });

  it('is true once dated history exists', () => {
    const dated: Affiliation = {
      entityId: 'company:domain:acme.com',
      entityKind: 'company',
      entityNameRaw: 'Acme Corp',
      roleRaw: 'Engineer',
      function: null,
      seniority: null,
      location: null,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval: { start: knownAt(2018), end: currentEnd },
    };
    expect(hasUsableHistory(person([dated]))).toBe(true);
  });

  it('is false for a person with no affiliations at all', () => {
    expect(hasUsableHistory(person([]))).toBe(false);
  });
});
