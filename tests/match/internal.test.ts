import { describe, it, expect } from 'vitest';
import type { Affiliation, Entity, Person, YearMonth } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import {
  findInternalCandidates,
  findOngoingAffiliation,
  isStale,
} from '../../src/match/internal.js';

const NOW: YearMonth = { year: 2026, month: 7 };
const FRESH = '2026-07-15T00:00:00.000Z';
const OLD = '2026-01-01T00:00:00.000Z'; // well past a 30-day TTL relative to NOW

const ENTITY: Entity = {
  id: 'acme',
  kind: 'company',
  name: 'Acme Corp',
  domain: 'acme.com',
  headcountCurrent: 310,
  parentEntityId: null,
  aliases: [],
};

const OTHER_ENTITY: Entity = {
  id: 'globex',
  kind: 'company',
  name: 'Globex',
  domain: 'globex.com',
  headcountCurrent: 900,
  parentEntityId: null,
  aliases: [],
};

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: ENTITY.id,
    entityKind: 'company',
    entityNameRaw: 'Acme Corp',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 310,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2022, 1), end: currentEnd },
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
    fetchedAt: FRESH,
    possibleDuplicate: null,
    affiliations: [affiliation()],
    recommendations: [],
    ...overrides,
  };
}

describe('findOngoingAffiliation', () => {
  it('finds an ongoing affiliation at the entity', () => {
    const p = person({ affiliations: [affiliation({ entityId: ENTITY.id })] });
    expect(findOngoingAffiliation(p, ENTITY.id)?.entityId).toBe(ENTITY.id);
  });

  it('returns undefined when the affiliation has a known end (has left)', () => {
    const p = person({
      affiliations: [affiliation({ entityId: ENTITY.id, interval: { start: knownAt(2020), end: knownAt(2023) } })],
    });
    expect(findOngoingAffiliation(p, ENTITY.id)).toBeUndefined();
  });

  it('returns undefined when there is no affiliation to that entity at all', () => {
    const p = person({ affiliations: [affiliation({ entityId: OTHER_ENTITY.id })] });
    expect(findOngoingAffiliation(p, ENTITY.id)).toBeUndefined();
  });
});

describe('isStale', () => {
  it('is false for a timestamp within the TTL', () => {
    expect(isStale(FRESH, NOW, 30)).toBe(false);
  });

  it('is true for a timestamp older than the TTL', () => {
    expect(isStale(OLD, NOW, 30)).toBe(true);
  });

  it('is true for an unparseable timestamp', () => {
    expect(isStale('not-a-date', NOW, 30)).toBe(true);
    expect(isStale('', NOW, 30)).toBe(true);
  });
});

describe('findInternalCandidates', () => {
  it('emits a candidate for a normal present-day-colleague match', () => {
    const target = person({ id: 'target' });
    const colleague = person({ id: 'colleague' });
    const result = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 });
    expect(result).toHaveLength(1);
    const c = result[0]!;
    expect(c.fromPersonId).toBe('colleague');
    expect(c.toPersonId).toBe('target');
    expect(c.entityId).toBe(ENTITY.id);
    expect(c.entityName).toBe('Acme Corp');
  });

  it('emits nothing when the target has no ongoing affiliation to the entity', () => {
    const target = person({
      id: 'target',
      affiliations: [affiliation({ entityId: ENTITY.id, interval: { start: knownAt(2018), end: knownAt(2021) } })],
    });
    const colleague = person({ id: 'colleague' });
    expect(findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })).toHaveLength(0);
  });

  it('emits nothing when the target was never at the entity', () => {
    const target = person({ id: 'target', affiliations: [affiliation({ entityId: OTHER_ENTITY.id })] });
    const colleague = person({ id: 'colleague' });
    expect(findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })).toHaveLength(0);
  });

  it('skips a colleague who has left the entity', () => {
    const target = person({ id: 'target' });
    const left = person({
      id: 'left',
      affiliations: [affiliation({ entityId: ENTITY.id, interval: { start: knownAt(2019), end: knownAt(2024) } })],
    });
    expect(findInternalCandidates([left], target, ENTITY, { now: NOW, ttlDays: 30 })).toHaveLength(0);
  });

  it('never emits a self-edge', () => {
    const target = person({ id: 'target' });
    expect(findInternalCandidates([target], target, ENTITY, { now: NOW, ttlDays: 30 })).toHaveLength(0);
  });

  it('passes through the entity headcount, including null', () => {
    const target = person({ id: 'target' });
    const colleague = person({ id: 'colleague' });
    const c = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c.headcount).toBe(310);

    const noHeadcount: Entity = { ...ENTITY, headcountCurrent: null };
    const c2 = findInternalCandidates([colleague], target, noHeadcount, { now: NOW, ttlDays: 30 })[0]!;
    expect(c2.headcount).toBeNull();
  });

  it('uses the older of the two fetchedAt values as rosterFetchedAt', () => {
    const target = person({ id: 'target', fetchedAt: FRESH });
    const colleague = person({ id: 'colleague', fetchedAt: OLD });
    const c1 = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c1.rosterFetchedAt).toBe(OLD);

    const target2 = person({ id: 'target', fetchedAt: OLD });
    const colleague2 = person({ id: 'colleague', fetchedAt: FRESH });
    const c2 = findInternalCandidates([colleague2], target2, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c2.rosterFetchedAt).toBe(OLD);
  });

  it('flags stale when the older fetchedAt has aged past the TTL', () => {
    const target = person({ id: 'target', fetchedAt: FRESH });
    const colleague = person({ id: 'colleague', fetchedAt: OLD });
    const c = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c.stale).toBe(true);
  });

  it('does not flag stale when both records are within the TTL', () => {
    const target = person({ id: 'target', fetchedAt: FRESH });
    const colleague = person({ id: 'colleague', fetchedAt: FRESH });
    const c = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c.stale).toBe(false);
  });

  it('treats an unparseable fetchedAt on either side as stale, not fresh', () => {
    const target = person({ id: 'target', fetchedAt: 'garbage' });
    const colleague = person({ id: 'colleague', fetchedAt: FRESH });
    const c = findInternalCandidates([colleague], target, ENTITY, { now: NOW, ttlDays: 30 })[0]!;
    expect(c.rosterFetchedAt).toBe('garbage');
    expect(c.stale).toBe(true);
  });

  it('emits one candidate per still-present colleague across multiple colleagues', () => {
    const target = person({ id: 'target' });
    const a = person({ id: 'a' });
    const b = person({ id: 'b' });
    const departed = person({
      id: 'departed',
      affiliations: [affiliation({ entityId: ENTITY.id, interval: { start: knownAt(2019), end: knownAt(2022) } })],
    });
    const elsewhere = person({ id: 'elsewhere', affiliations: [affiliation({ entityId: OTHER_ENTITY.id })] });

    const result = findInternalCandidates([a, b, departed, elsewhere, target], target, ENTITY, {
      now: NOW,
      ttlDays: 30,
    });
    expect(result).toHaveLength(2);
    expect(result.map((c) => c.fromPersonId).sort()).toEqual(['a', 'b']);
    expect(result.every((c) => c.toPersonId === 'target')).toBe(true);
  });
});
