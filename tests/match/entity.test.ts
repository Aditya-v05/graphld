import { describe, it, expect } from 'vitest';
import type { Affiliation, Person, YearMonth } from '../../src/types.js';
import { currentEnd, knownAt, unknownEndpoint } from '../../src/types.js';
import { findEntityCandidates, sharedSizeEst } from '../../src/match/entity.js';

const NOW: YearMonth = { year: 2026, month: 7 };

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:domain:acme.com',
    entityKind: 'company',
    entityNameRaw: 'Acme Corp',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 310,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: knownAt(2022, 1) },
    ...overrides,
  };
}

function person(overrides: Partial<Person> = {}): Person {
  return {
    id: overrides.id ?? 'p-default',
    linkedinId: null,
    linkedinSlug: null,
    linkedinUrlRaw: null,
    name: overrides.name ?? 'Someone',
    side: 'external',
    sources: [],
    fetchedAt: '2026-07-01T00:00:00.000Z',
    possibleDuplicate: null,
    affiliations: overrides.affiliations ?? [affiliation()],
    recommendations: [],
    ...overrides,
  };
}

describe('sharedSizeEst', () => {
  it('takes the minimum when both sides have an estimate', () => {
    const a = affiliation({ sizeEst: 40 });
    const b = affiliation({ sizeEst: 12 });
    expect(sharedSizeEst(a, b)).toBe(12);
  });

  it('falls back to the known side when the other is null', () => {
    const a = affiliation({ sizeEst: 40 });
    const b = affiliation({ sizeEst: null });
    expect(sharedSizeEst(a, b)).toBe(40);
    expect(sharedSizeEst(b, a)).toBe(40);
  });

  it('returns null when neither side has an estimate', () => {
    const a = affiliation({ sizeEst: null });
    const b = affiliation({ sizeEst: null });
    expect(sharedSizeEst(a, b)).toBeNull();
  });
});

describe('findEntityCandidates', () => {
  it('emits a candidate for a simple overlap with correct months', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2020, 1), end: knownAt(2022, 1) } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2021, 1), end: knownAt(2023, 1) } })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    const c = result[0]!;
    expect(c.fromPersonId).toBe('from');
    expect(c.toPersonId).toBe('to');
    expect(c.entityId).toBe('company:domain:acme.com');
    // 2021-01 .. 2022-01 = 12 months of intersection
    expect(c.overlap.months).toBe(12);
    expect(c.gapMonths).toBe(0);
  });

  it('carries the entity kind through', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ entityId: 'school:mit', entityKind: 'school' })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ entityId: 'school:mit', entityKind: 'school' })],
    });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    expect(c.entityKind).toBe('school');
  });

  it('does not match affiliations with different entity ids', () => {
    const from = person({ id: 'from', affiliations: [affiliation({ entityId: 'company:domain:acme.com' })] });
    const to = person({ id: 'to', affiliations: [affiliation({ entityId: 'company:domain:globex.com' })] });
    expect(findEntityCandidates(from, to, NOW)).toHaveLength(0);
  });

  it('does not match a company against a school with the same name', () => {
    const from = person({
      id: 'from',
      affiliations: [
        affiliation({ entityId: 'company:domain:stanford.com', entityKind: 'company', entityNameRaw: 'Stanford' }),
      ],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ entityId: 'school:stanford', entityKind: 'school', entityNameRaw: 'Stanford' })],
    });
    expect(findEntityCandidates(from, to, NOW)).toHaveLength(0);
  });

  it('emits one candidate per pair of affiliations at the same entity', () => {
    const from = person({
      id: 'from',
      affiliations: [
        affiliation({ entityId: 'company:domain:acme.com', roleRaw: 'Engineer, first stint' }),
        affiliation({
          entityId: 'company:domain:acme.com',
          roleRaw: 'Engineer, second stint',
          interval: { start: knownAt(2023, 1), end: currentEnd },
        }),
      ],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ entityId: 'company:domain:acme.com', roleRaw: 'PM' })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(2);
    expect(result.every((c) => c.entityId === 'company:domain:acme.com')).toBe(true);
  });

  it('never emits a self-edge', () => {
    const p = person({ id: 'same' });
    expect(findEntityCandidates(p, p, NOW)).toHaveLength(0);

    const p2a = person({ id: 'same-id', name: 'A copy' });
    const p2b = person({ id: 'same-id', name: 'B copy' });
    expect(findEntityCandidates(p2a, p2b, NOW)).toHaveLength(0);
  });

  it('emits a sequential pair with a positive gap rather than dropping it', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2017, 1), end: knownAt(2019, 1) } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2020, 1), end: currentEnd } })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    const c = result[0]!;
    expect(c.overlap.months).toBe(0);
    expect(c.gapMonths).toBe(12);
  });

  it('emits a decades-apart pair rather than dropping it', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(1990, 1), end: knownAt(1994, 1) } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2020, 1), end: currentEnd } })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    expect(result[0]!.gapMonths).toBeGreaterThan(300);
  });

  it('gives an untimed affiliation months: 0 and gapMonths: null', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: unknownEndpoint, end: unknownEndpoint } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2020, 1), end: currentEnd } })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    expect(result[0]!.overlap.months).toBe(0);
    expect(result[0]!.gapMonths).toBeNull();
  });

  it('lets a low-confidence overlap survive rather than filtering it', () => {
    // Year-only endpoints on both sides depress confidence but must still emit.
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2020), end: unknownEndpoint } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2020), end: unknownEndpoint } })],
    });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    expect(result[0]!.overlap.confidence).toBeLessThan(1);
    expect(result[0]!.overlap.confidence).toBeGreaterThan(0);
  });

  it('emits a shared-artifact (patent) candidate', () => {
    const patentAffiliation = (): Affiliation =>
      affiliation({
        entityId: 'artifact:patent:us-1234567',
        entityKind: 'artifact',
        entityNameRaw: 'US Patent 1,234,567',
        artifactKind: 'patent',
        sizeEst: null,
        sizeBasis: null,
        interval: { start: knownAt(2019), end: knownAt(2019) },
      });
    const from = person({ id: 'from', affiliations: [patentAffiliation()] });
    const to = person({ id: 'to', affiliations: [patentAffiliation()] });
    const result = findEntityCandidates(from, to, NOW);
    expect(result).toHaveLength(1);
    const c = result[0]!;
    expect(c.entityKind).toBe('artifact');
    expect(c.from.artifactKind).toBe('patent');
    expect(c.to.artifactKind).toBe('patent');
  });

  it('takes recency from the later of the two ends', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2015, 1), end: knownAt(2018, 1) } })], // ended 2018
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2015, 1), end: knownAt(2023, 1) } })], // ended 2023 (later)
    });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    // NOW is 2026-07; later end (2023-01) is ~3 years ago, earlier end (2018-01) is ~8 years ago.
    expect(c.endedYearsAgo).toBe(3);
  });

  it('gives endedYearsAgo: 0 when at least one affiliation is ongoing', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2015, 1), end: knownAt(2018, 1) } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2015, 1), end: currentEnd } })],
    });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    expect(c.endedYearsAgo).toBe(0);
  });

  it('gives endedYearsAgo: null only when neither side has a knowable end', () => {
    const from = person({
      id: 'from',
      affiliations: [affiliation({ interval: { start: knownAt(2015, 1), end: unknownEndpoint } })],
    });
    const to = person({
      id: 'to',
      affiliations: [affiliation({ interval: { start: knownAt(2016, 1), end: unknownEndpoint } })],
    });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    expect(c.endedYearsAgo).toBeNull();
  });

  it('carries both affiliations through untouched', () => {
    const fromAff = affiliation({ roleRaw: 'Founding Engineer' });
    const toAff = affiliation({ roleRaw: 'Head of Product' });
    const from = person({ id: 'from', affiliations: [fromAff] });
    const to = person({ id: 'to', affiliations: [toAff] });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    expect(c.from).toEqual(fromAff);
    expect(c.to).toEqual(toAff);
  });

  it('sets sizeEst to the shared minimum', () => {
    const from = person({ id: 'from', affiliations: [affiliation({ sizeEst: 40 })] });
    const to = person({ id: 'to', affiliations: [affiliation({ sizeEst: 12 })] });
    const c = findEntityCandidates(from, to, NOW)[0]!;
    expect(c.sizeEst).toBe(12);
  });
});
