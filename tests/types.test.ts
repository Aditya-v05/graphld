import { describe, it, expect } from 'vitest';
import {
  knownAt, currentEnd, unknownEndpoint, seniorityTier, SENIORITY_TIERS, ENTITY_KINDS,
  type Interval, type Person, type Affiliation, type Entity, type Recommendation,
} from '../src/types.js';

describe('endpoint constructors', () => {
  it('builds a known endpoint from year and month', () => {
    expect(knownAt(2018, 3)).toEqual({ kind: 'known', at: { year: 2018, month: 3 } });
  });

  it('builds a known endpoint from year alone', () => {
    expect(knownAt(2018)).toEqual({ kind: 'known', at: { year: 2018 } });
  });

  it('exposes singleton current and unknown endpoints', () => {
    expect(currentEnd).toEqual({ kind: 'current' });
    expect(unknownEndpoint).toEqual({ kind: 'unknown' });
  });

  it('composes an interval with mixed endpoint kinds', () => {
    const i: Interval = { start: knownAt(2018, 1), end: unknownEndpoint };
    expect(i.start.kind).toBe('known');
    expect(i.end.kind).toBe('unknown');
  });
});

describe('seniorityTier', () => {
  it('orders the ladder low to high', () => {
    expect(seniorityTier('ic')).toBeLessThan(seniorityTier('manager'));
    expect(seniorityTier('manager')).toBeLessThan(seniorityTier('vp'));
    expect(seniorityTier('vp')).toBeLessThan(seniorityTier('cxo'));
  });

  it('treats founder as cxo tier, since it is off the ladder', () => {
    expect(seniorityTier('founder')).toBe(seniorityTier('cxo'));
  });

  it('returns a valid index for every ladder member', () => {
    for (const s of SENIORITY_TIERS) {
      expect(seniorityTier(s)).toBeGreaterThanOrEqual(0);
      expect(seniorityTier(s)).toBeLessThan(SENIORITY_TIERS.length);
    }
  });
});

describe('ENTITY_KINDS', () => {
  it('contains every kind the scorer needs a base rate for', () => {
    for (const k of [
      'company', 'company_unit', 'company_cohort', 'school', 'program',
      'accelerator_batch', 'fellowship', 'military_unit', 'organization', 'artifact',
    ]) {
      expect(ENTITY_KINDS).toContain(k);
    }
  });

  it('has no duplicates', () => {
    expect(new Set(ENTITY_KINDS).size).toBe(ENTITY_KINDS.length);
  });
});

describe('Affiliation', () => {
  it('accepts a company affiliation with a derived unit size', () => {
    const a: Affiliation = {
      entityId: 'company:stripe',
      entityKind: 'company',
      entityNameRaw: 'Stripe',
      roleRaw: 'Senior Engineer',
      function: { value: 'engineering', confidence: 0.9 },
      seniority: { value: 'senior_ic', confidence: 0.9 },
      location: { city: 'San Francisco', region: null, country: 'US' },
      sizeEst: 45,
      sizeBasis: 'headcount_aged',
      artifactKind: null,
      interval: { start: knownAt(2018, 1), end: knownAt(2020, 3) },
    };
    expect(a.entityKind).toBe('company');
    expect(a.sizeBasis).toBe('headcount_aged');
  });

  it('accepts a cohort affiliation whose size came from the role string', () => {
    const a: Affiliation = {
      entityId: 'cohort:company:google|apm-2017',
      entityKind: 'company_cohort',
      entityNameRaw: 'Google APM 2017',
      roleRaw: 'Associate Product Manager',
      function: { value: 'product', confidence: 0.9 },
      seniority: { value: 'ic', confidence: 0.8 },
      location: null,
      sizeEst: 40,
      sizeBasis: 'title_cohort',
      artifactKind: null,
      interval: { start: knownAt(2017, 7), end: knownAt(2019, 7) },
    };
    expect(a.sizeBasis).toBe('title_cohort');
  });

  it('accepts an artifact affiliation carrying its artifact kind', () => {
    const a: Affiliation = {
      entityId: 'artifact:patent:US1234567',
      entityKind: 'artifact',
      entityNameRaw: 'Method for distributed ledger reconciliation',
      roleRaw: 'co-inventor',
      function: null,
      seniority: null,
      location: null,
      sizeEst: 3,
      sizeBasis: 'provider',
      artifactKind: 'patent',
      interval: { start: knownAt(2021), end: knownAt(2021) },
    };
    expect(a.artifactKind).toBe('patent');
  });
});

describe('Entity', () => {
  it('links a narrower entity to its parent', () => {
    const e: Entity = {
      id: 'unit:company:hsbc|global-markets-technology',
      kind: 'company_unit',
      name: 'Global Markets Technology',
      domain: null,
      headcountCurrent: null,
      parentEntityId: 'company:domain:hsbc.com',
      aliases: [],
    };
    expect(e.parentEntityId).toBe('company:domain:hsbc.com');
  });
});

describe('Person', () => {
  it('accepts a person with affiliations and recommendations', () => {
    const rec: Recommendation = {
      counterpartySlug: 'sarah-chen-3',
      direction: 'written',
      entityId: 'company:stripe',
      textPresent: true,
    };
    const p: Person = {
      id: 'slug:jane-doe',
      linkedinId: null,
      linkedinSlug: 'jane-doe',
      linkedinUrlRaw: 'https://www.linkedin.com/in/jane-doe/',
      name: 'Jane Doe',
      side: 'internal',
      sources: [],
      fetchedAt: '2026-07-30T00:00:00.000Z',
      possibleDuplicate: null,
      affiliations: [],
      recommendations: [rec],
    };
    expect(p.recommendations[0]!.direction).toBe('written');
    expect(p.affiliations).toEqual([]);
  });
});
