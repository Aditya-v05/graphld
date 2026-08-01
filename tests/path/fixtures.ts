// Shared factories for tests/path/*.test.ts. Not itself a *.test.ts file,
// so vitest's `tests/**/*.test.ts` include pattern skips it.
import type { Affiliation, Edge, EdgeEvidence, Entity, Person, YearMonth } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';

export const NOW: YearMonth = { year: 2026, month: 7 };

export function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:domain:acme.com',
    entityKind: 'company',
    entityNameRaw: 'Acme Corp',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 300,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: knownAt(2022, 1) },
    ...overrides,
  };
}

export function person(overrides: Partial<Person> = {}): Person {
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

export function entity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: 'company:domain:target.com',
    kind: 'company',
    name: 'Target Co',
    domain: 'target.com',
    headcountCurrent: 500,
    parentEntityId: null,
    aliases: [],
    ...overrides,
  };
}

type EntityEvidence = Extract<EdgeEvidence, { kind: 'entity' }>;
type ArtifactEvidence = Extract<EdgeEvidence, { kind: 'artifact' }>;
type ColleagueEvidence = Extract<EdgeEvidence, { kind: 'colleague' }>;

export function entityEvidence(overrides: Partial<EntityEvidence> = {}): EntityEvidence {
  return {
    kind: 'entity',
    entityId: 'company:domain:acme.com',
    entityName: 'Acme Corp',
    entityKind: 'company',
    sizeEst: 45,
    sizeBasis: 'provider',
    months: 26,
    gapMonths: 0,
    intervalConfidence: 1,
    fromRole: 'Senior Engineer',
    toRole: 'Engineering Manager',
    fromYear: 2018,
    overlapFrom: { year: 2018, month: 7 },
    overlapTo: { year: 2020, month: 9 },
    toYear: 2020,
    ...overrides,
  };
}

export function artifactEvidence(overrides: Partial<ArtifactEvidence> = {}): ArtifactEvidence {
  return {
    kind: 'artifact',
    entityId: 'artifact:patent:us-1234567',
    entityName: 'US Patent 1,234,567',
    artifactKind: 'patent',
    year: 2019,
    ...overrides,
  };
}

export function colleagueEvidence(overrides: Partial<ColleagueEvidence> = {}): ColleagueEvidence {
  return {
    kind: 'colleague',
    entityId: 'company:domain:target.com',
    entityName: 'Target Co',
    headcount: 500,
    fromRole: 'VP Marketing',
    toRole: 'VP Sales',
    rosterFetchedAt: '2026-07-20T00:00:00.000Z',
    stale: false,
    ...overrides,
  };
}

export function edge(overrides: Partial<Edge> = {}): Edge {
  return {
    kind: 'entity',
    fromPersonId: 'from',
    toPersonId: 'to',
    probability: 0.5,
    factors: {},
    evidence: entityEvidence(),
    ...overrides,
  };
}
