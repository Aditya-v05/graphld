import { describe, it, expect } from 'vitest';
import { identityKeyOf, mergePair, mergePeople } from '../../src/normalize/merge.js';
import { personId } from '../../src/identity.js';
import { currentEnd, knownAt, unknownEndpoint } from '../../src/types.js';
import type { Affiliation, Person, SourceRef } from '../../src/types.js';

let counter = 0;
function nextFetchedAt(): string {
  counter += 1;
  return `2026-01-${String(counter).padStart(2, '0')}T00:00:00.000Z`;
}

function harvestSource(fields: string[] = ['positions'], fetchedAt = nextFetchedAt()): SourceRef {
  return { provider: 'harvest', fields, fetchedAt };
}
function apolloSource(fields: string[] = ['title'], fetchedAt = nextFetchedAt()): SourceRef {
  return { provider: 'apollo', fields, fetchedAt };
}

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:acme',
    entityKind: 'company',
    entityNameRaw: 'Acme',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: null,
    sizeBasis: null,
    artifactKind: null,
    interval: { start: unknownEndpoint, end: currentEnd },
    ...overrides,
  };
}

function person(overrides: Partial<Person> = {}): Person {
  const base: Person = {
    id: 'slug:jane-doe',
    linkedinId: null,
    linkedinSlug: 'jane-doe',
    linkedinUrlRaw: 'https://www.linkedin.com/in/jane-doe',
    name: 'Jane Doe',
    side: 'external',
    sources: [apolloSource()],
    fetchedAt: nextFetchedAt(),
    possibleDuplicate: null,
    affiliations: [affiliation()],
    recommendations: [],
    ...overrides,
  };
  return base;
}

describe('identityKeyOf', () => {
  it('takes the primary org from the first company-kind affiliation', () => {
    const p = person({
      affiliations: [
        affiliation({ entityKind: 'school', entityId: 'school:mit', roleRaw: 'BS' }),
        affiliation({ entityKind: 'company', entityId: 'company:acme', roleRaw: 'Engineer' }),
      ],
    });
    expect(identityKeyOf(p).primaryOrgId).toBe('company:acme');
  });

  it('is null when there is no company-kind affiliation', () => {
    const p = person({ affiliations: [affiliation({ entityKind: 'school', entityId: 'school:mit' })] });
    expect(identityKeyOf(p).primaryOrgId).toBeNull();
  });
});

describe('mergePeople — strong identity merges', () => {
  it('merges on a shared linkedinId even when slugs differ (stale vanity URL)', () => {
    const stale = person({
      id: 'li:12345',
      linkedinId: '12345',
      linkedinSlug: 'jane-doe-old',
      sources: [harvestSource()],
    });
    const fresh = person({
      id: 'li:12345',
      linkedinId: '12345',
      linkedinSlug: 'jane-doe-new',
      sources: [apolloSource()],
    });
    const out = mergePeople([[stale], [fresh]]);
    expect(out).toHaveLength(1);
    expect(out[0]!.linkedinId).toBe('12345');
  });

  it('merges on slug when neither side has a linkedinId', () => {
    const a = person({ id: 'slug:jane-doe', linkedinId: null, linkedinSlug: 'jane-doe', sources: [apolloSource()] });
    const b = person({ id: 'slug:jane-doe', linkedinId: null, linkedinSlug: 'jane-doe', sources: [harvestSource()] });
    expect(mergePeople([[a], [b]])).toHaveLength(1);
  });

  it('does not merge when linkedinIds differ even though slugs agree', () => {
    const a = person({ id: 'li:111', linkedinId: '111', linkedinSlug: 'jane-doe', sources: [apolloSource()] });
    const b = person({ id: 'li:222', linkedinId: '222', linkedinSlug: 'jane-doe', sources: [harvestSource()] });
    expect(mergePeople([[a], [b]])).toHaveLength(2);
  });
});

describe('mergePeople — weak (name_org) identity is cross-linked, never merged', () => {
  it('keeps both records and sets possibleDuplicate on each', () => {
    const a = person({
      id: 'nameorg:jane doe|company:acme',
      linkedinId: null,
      linkedinSlug: null,
      sources: [apolloSource()],
      affiliations: [affiliation({ entityId: 'company:acme' })],
    });
    const b = person({
      id: 'nameorg:jane doe|company:acme',
      linkedinId: null,
      linkedinSlug: null,
      sources: [harvestSource()],
      affiliations: [affiliation({ entityId: 'company:acme', roleRaw: 'Senior Engineer' })],
    });
    const out = mergePeople([[a], [b]]);
    expect(out).toHaveLength(2);
    const [first, second] = out;
    expect(first!.possibleDuplicate).toBe(second!.id);
    expect(second!.possibleDuplicate).toBe(first!.id);
  });

  it('never produces a combined affiliation list for a weak match', () => {
    const a = person({
      id: 'nameorg:jane doe|company:acme',
      linkedinId: null,
      linkedinSlug: null,
      sources: [apolloSource()],
      affiliations: [affiliation({ entityId: 'company:acme', roleRaw: 'Engineer' })],
    });
    const b = person({
      id: 'nameorg:jane doe|company:acme',
      linkedinId: null,
      linkedinSlug: null,
      sources: [harvestSource()],
      affiliations: [
        affiliation({ entityId: 'company:acme', roleRaw: 'Engineer' }),
        affiliation({ entityId: 'school:mit', entityKind: 'school', roleRaw: 'BS' }),
      ],
    });
    for (const p of mergePeople([[a], [b]])) {
      expect(p.affiliations.length).toBeLessThanOrEqual(2);
    }
    // Each record keeps exactly its own affiliations — no union happened.
    const out = mergePeople([[a], [b]]);
    expect(out.find((p) => p.sources[0]!.provider === 'apollo')!.affiliations).toHaveLength(1);
    expect(out.find((p) => p.sources[0]!.provider === 'harvest')!.affiliations).toHaveLength(2);
  });
});

describe('mergePair — field precedence', () => {
  const sharedAff = { entityId: 'company:acme', roleRaw: 'Engineer' };

  function apolloPerson(overrides: Partial<Person> = {}): Person {
    return person({
      id: 'slug:jane-doe',
      linkedinId: null,
      linkedinSlug: 'jane-doe',
      name: 'J. Doe',
      sources: [apolloSource(['title'], '2026-01-01T00:00:00.000Z')],
      fetchedAt: '2026-01-01T00:00:00.000Z',
      affiliations: [
        affiliation({
          ...sharedAff,
          location: { city: 'Austin', region: 'TX', country: 'US' },
          interval: { start: unknownEndpoint, end: currentEnd },
        }),
      ],
      recommendations: [],
      ...overrides,
    });
  }

  function harvestPerson(overrides: Partial<Person> = {}): Person {
    return person({
      id: 'slug:jane-doe',
      linkedinId: 'ACoAAA1',
      linkedinSlug: 'jane-doe',
      name: 'Jane Doe',
      sources: [harvestSource(['positions', 'recommendations'], '2026-02-01T00:00:00.000Z')],
      fetchedAt: '2026-02-01T00:00:00.000Z',
      affiliations: [
        affiliation({
          ...sharedAff,
          interval: { start: knownAt(2020, 3), end: currentEnd },
        }),
      ],
      recommendations: [
        { counterpartySlug: 'bob-jones', direction: 'received', entityId: 'company:acme', textPresent: true },
      ],
      ...overrides,
    });
  }

  it('harvest wins affiliations, recommendations, and name regardless of argument order', () => {
    const forward = mergePair(apolloPerson(), harvestPerson());
    const backward = mergePair(harvestPerson(), apolloPerson());

    for (const m of [forward, backward]) {
      expect(m.affiliations).toHaveLength(1);
      expect(m.affiliations[0]!.interval).toEqual({ start: knownAt(2020, 3), end: currentEnd });
      expect(m.recommendations).toHaveLength(1);
      expect(m.recommendations[0]!.counterpartySlug).toBe('bob-jones');
      expect(m.name).toBe('Jane Doe');
    }
  });

  it('keeps the non-null linkedinId (only harvest supplies it)', () => {
    expect(mergePair(apolloPerson(), harvestPerson()).linkedinId).toBe('ACoAAA1');
    expect(mergePair(harvestPerson(), apolloPerson()).linkedinId).toBe('ACoAAA1');
  });

  it('picks the higher-confidence derived field on an affiliation', () => {
    const withFn = (p: Person, confidence: number, value: 'engineering' | 'sales') =>
      ({
        ...p,
        affiliations: [
          affiliation({
            ...sharedAff,
            function: { value, confidence },
            interval: p.affiliations[0]!.interval,
          }),
        ],
      }) as Person;

    const lowConfApollo = withFn(apolloPerson(), 0.5, 'sales');
    const highConfHarvest = withFn(harvestPerson(), 0.9, 'engineering');

    const m1 = mergePair(lowConfApollo, highConfHarvest);
    const m2 = mergePair(highConfHarvest, lowConfApollo);
    expect(m1.affiliations[0]!.function).toEqual({ value: 'engineering', confidence: 0.9 });
    expect(m2.affiliations[0]!.function).toEqual({ value: 'engineering', confidence: 0.9 });
  });

  it('prefers a dated interval over an undated one for the same entity and role', () => {
    const undated = apolloPerson();
    const dated = harvestPerson();
    expect(undated.affiliations[0]!.interval.start.kind).toBe('unknown');
    expect(dated.affiliations[0]!.interval.start.kind).toBe('known');

    const m = mergePair(undated, dated);
    expect(m.affiliations[0]!.interval.start.kind).toBe('known');
  });

  it('unions sources from both sides', () => {
    const providers = mergePair(apolloPerson(), harvestPerson()).sources.map((s) => s.provider).sort();
    expect(providers).toEqual(['apollo', 'harvest']);
  });

  it('takes the more recent fetchedAt', () => {
    expect(mergePair(apolloPerson(), harvestPerson()).fetchedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(mergePair(harvestPerson(), apolloPerson()).fetchedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('resolves the merged id to the strongest available tier', () => {
    // Only harvest supplies a linkedinId, so the merge should resolve to li:*
    // even though both source records were originally keyed by slug.
    const m = mergePair(apolloPerson(), harvestPerson());
    expect(m.id).toBe('li:ACoAAA1');
    expect(m.id).toBe(personId(identityKeyOf(m)));
  });

  it('falls back to slug:* when neither side has a linkedinId', () => {
    const a = apolloPerson();
    const b = harvestPerson({ linkedinId: null });
    const m = mergePair(a, b);
    expect(m.id).toBe('slug:jane-doe');
  });
});

describe('mergePeople — bookkeeping', () => {
  it('returns [] for empty input', () => {
    expect(mergePeople([])).toEqual([]);
    expect(mergePeople([[], []])).toEqual([]);
  });

  it('deduplicates two identical records within a single source', () => {
    const a = person({ id: 'slug:jane-doe', linkedinSlug: 'jane-doe', sources: [harvestSource()] });
    const out = mergePeople([[a, { ...a, affiliations: [...a.affiliations] }]]);
    expect(out).toHaveLength(1);
  });

  it('produces the same output size regardless of group order', () => {
    const apollo = person({
      id: 'slug:jane-doe',
      linkedinId: null,
      linkedinSlug: 'jane-doe',
      sources: [apolloSource()],
    });
    const harvest = person({
      id: 'slug:jane-doe',
      linkedinId: 'ACoAAA1',
      linkedinSlug: 'jane-doe',
      sources: [harvestSource()],
    });
    const unrelated = person({
      id: 'li:999',
      linkedinId: '999',
      linkedinSlug: 'someone-else',
      name: 'Someone Else',
      sources: [apolloSource()],
    });

    const forward = mergePeople([[apollo, unrelated], [harvest]]);
    const backward = mergePeople([[harvest], [unrelated, apollo]]);
    expect(forward.length).toBe(backward.length);
    expect(forward.length).toBe(2);
  });
});
