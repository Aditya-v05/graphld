import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db.js';
import {
  savePeople,
  loadPeople,
  loadPerson,
  saveEntities,
  loadEntity,
} from '../../src/store/people.js';
import type { Affiliation, Entity, Person } from '../../src/types.js';
import { currentEnd, knownAt, unknownEndpoint } from '../../src/types.js';

let root: string;
let db: ReturnType<typeof openDb>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-store-'));
  db = openDb(join(root, 'test.db'));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:domain:stripe.com',
    entityKind: 'company',
    entityNameRaw: 'Stripe',
    roleRaw: 'Senior Engineer',
    function: { value: 'engineering', confidence: 0.9 },
    seniority: { value: 'senior_ic', confidence: 0.85 },
    location: { city: 'SF', region: null, country: 'US' },
    sizeEst: 40,
    sizeBasis: 'title_cohort',
    artifactKind: null,
    interval: { start: knownAt(2018, 1), end: knownAt(2020, 3) },
    ...overrides,
  };
}

function person(id: string, side: 'internal' | 'external' = 'internal'): Person {
  return {
    id,
    linkedinId: null,
    linkedinSlug: id,
    linkedinUrlRaw: null,
    name: `Name ${id}`,
    side,
    sources: [
      { provider: 'harvest', fields: ['affiliations'], fetchedAt: '2026-07-30T00:00:00.000Z' },
    ],
    fetchedAt: '2026-07-30T00:00:00.000Z',
    possibleDuplicate: null,
    affiliations: [
      affiliation(),
      affiliation({
        entityId: 'school:mit',
        entityKind: 'school',
        entityNameRaw: 'MIT',
        roleRaw: 'MBA',
        function: null,
        seniority: null,
        sizeEst: 60,
        sizeBasis: 'kind_prior',
        interval: { start: knownAt(2014), end: knownAt(2016) },
      }),
    ],
    recommendations: [
      {
        counterpartySlug: 'jane-doe',
        direction: 'written',
        entityId: 'company:domain:stripe.com',
        textPresent: true,
      },
    ],
  };
}

describe('openDb', () => {
  it('is idempotent across reopens', () => {
    const p = join(root, 'again.db');
    const a = openDb(p);
    a.close();
    const b = openDb(p);
    expect(() => loadPeople(b)).not.toThrow();
    b.close();
  });
});

describe('savePeople and loadPeople', () => {
  it('round-trips a person exactly', () => {
    const p = person('p1');
    savePeople(db, [p]);
    expect(loadPerson(db, 'p1')).toEqual(p);
  });

  it('preserves all three interval endpoint kinds through serialisation', () => {
    const p = person('p1');
    p.affiliations[0]!.interval = { start: unknownEndpoint, end: currentEnd };
    p.affiliations[1]!.interval = { start: knownAt(2014, 9), end: unknownEndpoint };
    savePeople(db, [p]);
    const back = loadPerson(db, 'p1')!;
    expect(back.affiliations[0]!.interval.start).toEqual({ kind: 'unknown' });
    expect(back.affiliations[0]!.interval.end).toEqual({ kind: 'current' });
    expect(back.affiliations[1]!.interval.start).toEqual({
      kind: 'known',
      at: { year: 2014, month: 9 },
    });
    expect(back.affiliations[1]!.interval.end).toEqual({ kind: 'unknown' });
  });

  it('never downgrades an indexed internal person to external', () => {
    // A person on both sides destroyed the index in place. Íñigo Laucirica is in
    // Enginy's roster as a seed investor and in Nory's roster too, so saving Nory's
    // roster as external converted him — and he is the single best route to Nory's
    // founder. A second lookup of the same pair collapsed from 0.85 to 0.34 with the
    // top path gone, which looked exactly like a scoring bug.
    savePeople(db, [{ ...person('p1'), side: 'internal' }]);
    savePeople(db, [{ ...person('p1'), side: 'external', name: 'Fresher History' }]);

    expect(loadPeople(db, 'internal')).toHaveLength(1);
    expect(loadPeople(db, 'external')).toHaveLength(0);
    // The stored DOCUMENT must agree with the row, because `loadPeople` filters on the
    // column and returns the document — a document saying "external" under an internal
    // row would reach scoring as an external person.
    expect(loadPerson(db, 'p1')!.side).toBe('internal');
    // The newer document still wins: only the side is pinned.
    expect(loadPerson(db, 'p1')!.name).toBe('Fresher History');
  });

  it('still promotes an external person to internal when they are indexed', () => {
    // Only the one direction is pinned. Indexing our own company is a deliberate
    // assertion and must be able to claim somebody a lookup saw first.
    savePeople(db, [{ ...person('p1'), side: 'external' }]);
    savePeople(db, [{ ...person('p1'), side: 'internal' }]);
    expect(loadPeople(db, 'internal')).toHaveLength(1);
    expect(loadPerson(db, 'p1')!.side).toBe('internal');
  });

  it('upserts rather than duplicating on the same id', () => {
    savePeople(db, [person('p1')]);
    savePeople(db, [{ ...person('p1'), name: 'Renamed' }]);
    expect(loadPeople(db)).toHaveLength(1);
    expect(loadPerson(db, 'p1')!.name).toBe('Renamed');
  });

  it('filters by side', () => {
    savePeople(db, [person('a', 'internal'), person('b', 'external')]);
    expect(loadPeople(db, 'internal').map((p) => p.id)).toEqual(['a']);
    expect(loadPeople(db, 'external').map((p) => p.id)).toEqual(['b']);
  });

  it('returns everyone when no side is given', () => {
    savePeople(db, [person('a', 'internal'), person('b', 'external')]);
    expect(loadPeople(db)).toHaveLength(2);
  });

  it('returns null for an unknown id', () => {
    expect(loadPerson(db, 'nope')).toBeNull();
  });

  it('handles a large batch in one transaction', () => {
    savePeople(db, Array.from({ length: 600 }, (_, i) => person(`p${i}`)));
    expect(loadPeople(db)).toHaveLength(600);
  });

  it('accepts an empty batch without error', () => {
    expect(() => savePeople(db, [])).not.toThrow();
    expect(loadPeople(db)).toHaveLength(0);
  });
});

describe('saveEntities and loadEntity', () => {
  const acme: Entity = {
    id: 'company:domain:acme.com',
    kind: 'company',
    name: 'Acme Corp',
    domain: 'acme.com',
    headcountCurrent: 310,
    parentEntityId: null,
    aliases: ['Acme'],
  };

  it('round-trips an entity exactly', () => {
    saveEntities(db, [acme]);
    expect(loadEntity(db, acme.id)).toEqual(acme);
  });

  it('upserts on the same id', () => {
    saveEntities(db, [acme]);
    saveEntities(db, [{ ...acme, headcountCurrent: 420 }]);
    expect(loadEntity(db, acme.id)!.headcountCurrent).toBe(420);
    expect(loadEntity(db, acme.id)!.name).toBe('Acme Corp');
  });

  it('returns null for an unknown entity', () => {
    expect(loadEntity(db, 'company:nope')).toBeNull();
  });

  it('accepts an empty batch without error', () => {
    expect(() => saveEntities(db, [])).not.toThrow();
  });

  it('round-trips a child entity with a parentEntityId', () => {
    const unit: Entity = {
      id: 'company_unit:company:domain:acme.com|payments',
      kind: 'company_unit',
      name: 'Payments',
      domain: null,
      headcountCurrent: null,
      parentEntityId: acme.id,
      aliases: [],
    };
    saveEntities(db, [acme, unit]);
    expect(loadEntity(db, unit.id)).toEqual(unit);
  });
});
