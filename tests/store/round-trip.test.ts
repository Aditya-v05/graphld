import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/store/db.js';
import { loadPeople, savePeople } from '../../src/store/people.js';
import {
  currentEnd, knownAt, unknownEndpoint, type Person, type Side,
} from '../../src/types.js';

/**
 * A stored person must be indistinguishable from a freshly normalised one.
 *
 * This test exists because a whole feature was built on the assumption that it already was,
 * and the assumption was never checked. Incremental scoring reused stored profiles instead
 * of refetching them, which looked correct only because it also reused stored predictions —
 * reusing a stored ANSWER hides a wrong stored INPUT. The bisect that exposed it was
 * `--rescore`, which skips fetching but recomputes every score: it returned 58 leads where
 * a fresh run returns 75.
 *
 * See docs/incremental-scoring-attempt.md. Until this file passes at every level, nothing
 * built on reuse is safe, and it is deliberately the first thing rather than a later one.
 *
 * Three kinds of loss, and the second is the one that got missed:
 *
 *   FIELD fidelity  — does one person survive the JSON round trip intact?
 *   SET fidelity    — does everybody saved come back? Ids collide, and `savePeople` upserts,
 *                     so a collision silently deletes a person rather than failing.
 *   IDEMPOTENCE     — does saving what was loaded change anything?
 */

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'graphld-rt-'));
  dbPath = join(dir, 'rt.db');
});
afterEach(() => {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

const FETCHED = '2026-08-03T12:34:56.789Z';

/** Exercises every shape the normaliser can emit, including the awkward ones. */
function fullPerson(over: Partial<Person> = {}): Person {
  return {
    id: 'li:ACoAAABYaNEB1-iP8XJmVo2--Ub54o9bfWeN6Mk',
    linkedinId: 'ACoAAABYaNEB1-iP8XJmVo2--Ub54o9bfWeN6Mk',
    linkedinSlug: 'grzegorz-mączka-05a89a2',
    linkedinUrlRaw: 'https://www.linkedin.com/in/grzegorz-m%c4%85czka-05a89a2',
    name: 'Grzegorz Mączka',
    side: 'external',
    sources: [
      { provider: 'harvest', fields: ['name', 'affiliations'], fetchedAt: FETCHED },
      { provider: 'apollo', fields: ['title'], fetchedAt: FETCHED },
    ],
    fetchedAt: FETCHED,
    possibleDuplicate: null,
    affiliations: [
      {
        // A span with a month, still current.
        entityId: 'company:name:goldman sachs',
        entityKind: 'company',
        entityNameRaw: 'Goldman Sachs & Co.',
        roleRaw: 'VP, Software Development Manager',
        function: { value: 'engineering', confidence: 0.82 },
        seniority: { value: 'vp', confidence: 0.9 },
        location: { city: 'new york', region: 'NY', country: 'United States' },
        sizeEst: null,
        sizeBasis: null,
        artifactKind: null,
        interval: { start: knownAt(2019, 4), end: currentEnd },
      },
      {
        // A year-only span — `YearMonth.month` is the ONE optional field in this graph,
        // and JSON.stringify drops undefined keys, so it is the obvious loss candidate.
        entityId: 'company:name:intralinks',
        entityKind: 'company_function',
        entityNameRaw: 'Intralinks engineering',
        roleRaw: 'Sr.Flex/Java Developer',
        function: null,
        seniority: null,
        location: null,
        sizeEst: 150,
        sizeBasis: 'recalled_historical',
        artifactKind: null,
        interval: { start: knownAt(2012), end: knownAt(2013) },
      },
      {
        // Unknown endpoints, a cohort, and an artifact kind.
        entityId: 'company_cohort:draper associates:investors and board',
        entityKind: 'company_cohort',
        entityNameRaw: 'Draper Associates Investors and Board',
        roleRaw: 'Investors and Board',
        function: null,
        seniority: { value: 'chief', confidence: 0.4 },
        location: { city: null, region: null, country: null },
        sizeEst: 12,
        sizeBasis: 'title_cohort',
        artifactKind: null,
        interval: { start: unknownEndpoint, end: unknownEndpoint },
      },
      {
        entityId: 'artifact:patent:systems and methods',
        entityKind: 'artifact',
        entityNameRaw: 'Systems and methods for a community-based e-consultant brokerage',
        roleRaw: 'Co-inventor',
        function: null,
        seniority: null,
        location: null,
        sizeEst: null,
        sizeBasis: null,
        artifactKind: 'patent',
        interval: { start: knownAt(2011, 11), end: knownAt(2011, 11) },
      },
    ],
    recommendations: [
      { counterpartySlug: 'hao-xu-015b351', direction: 'received', entityId: 'company:name:intralinks', textPresent: true },
      { counterpartySlug: 'andytangvc', direction: 'written', entityId: null, textPresent: false },
    ],
    ...over,
  };
}

describe('field fidelity', () => {
  it('round-trips a person with every field shape, exactly', () => {
    const db = openDb(dbPath);
    const original = fullPerson();
    savePeople(db, [original]);
    const [loaded] = loadPeople(db, 'external');

    expect(loaded).toBeDefined();
    // Strict: `toEqual` treats an absent key and an explicit undefined as the same, which is
    // precisely the distinction a JSON round trip erases.
    expect(loaded).toStrictEqual(original);
  });

  it('preserves a year-only interval without inventing a month', () => {
    const db = openDb(dbPath);
    savePeople(db, [fullPerson()]);
    const [loaded] = loadPeople(db, 'external');
    const yearOnly = loaded!.affiliations.find((a) => a.entityId === 'company:name:intralinks');
    expect(yearOnly!.interval.start).toStrictEqual(knownAt(2012));
    expect('month' in (yearOnly!.interval.start as { at: object }).at).toBe(false);
  });

  it('keeps non-ASCII names and percent-encoded urls byte-exact', () => {
    const db = openDb(dbPath);
    const p = fullPerson();
    savePeople(db, [p]);
    const [loaded] = loadPeople(db, 'external');
    expect(loaded!.name).toBe('Grzegorz Mączka');
    expect(loaded!.linkedinSlug).toBe('grzegorz-mączka-05a89a2');
    expect(loaded!.linkedinUrlRaw).toBe(p.linkedinUrlRaw);
  });

  it('distinguishes a null from an absent value', () => {
    const db = openDb(dbPath);
    savePeople(db, [fullPerson({ possibleDuplicate: null })]);
    const [loaded] = loadPeople(db, 'external');
    expect(loaded!.possibleDuplicate).toBeNull();
    expect('possibleDuplicate' in loaded!).toBe(true);
  });
});

describe('set fidelity', () => {
  const many = (n: number, side: Side = 'external'): Person[] =>
    Array.from({ length: n }, (_, i) => fullPerson({ id: `li:person-${i}`, side }));

  it('returns everybody it was given', () => {
    const db = openDb(dbPath);
    const people = many(500);
    savePeople(db, people);
    const loaded = loadPeople(db, 'external');
    expect(loaded).toHaveLength(500);
    expect(new Set(loaded.map((p) => p.id))).toEqual(new Set(people.map((p) => p.id)));
  });

  /**
   * `savePeople` upserts on id, so two distinct people sharing one id do not collide
   * loudly — the second silently replaces the first and the count quietly drops. That is
   * the shape of loss a field-level test cannot see, and the shape most likely to explain
   * a run returning fewer leads than it should.
   */
  it('shows that colliding ids lose a person, so the count is worth asserting', () => {
    const db = openDb(dbPath);
    const a = fullPerson({ id: 'same', name: 'First' });
    const b = fullPerson({ id: 'same', name: 'Second' });
    savePeople(db, [a, b]);
    const loaded = loadPeople(db, 'external');
    expect(loaded, 'two people, one row — this is data loss, not a merge').toHaveLength(1);
    expect(loaded[0]!.name).toBe('Second');
  });

  it('keeps the two sides apart', () => {
    const db = openDb(dbPath);
    savePeople(db, [...many(3, 'internal').map((p, i) => ({ ...p, id: `in-${i}` })), ...many(4)]);
    expect(loadPeople(db, 'internal')).toHaveLength(3);
    expect(loadPeople(db, 'external')).toHaveLength(4);
    expect(loadPeople(db)).toHaveLength(7);
  });

  /** The Íñigo case: a person on our roster must never be demoted by a later external write. */
  it('never converts an internal person to external', () => {
    const db = openDb(dbPath);
    savePeople(db, [fullPerson({ id: 'x', side: 'internal' })]);
    savePeople(db, [fullPerson({ id: 'x', side: 'external' })]);
    const internal = loadPeople(db, 'internal');
    expect(internal).toHaveLength(1);
    expect(internal[0]!.side).toBe('internal');
    expect(loadPeople(db, 'external')).toHaveLength(0);
  });
});

describe('idempotence', () => {
  it('saving what was loaded changes nothing', () => {
    const db = openDb(dbPath);
    const original = fullPerson();
    savePeople(db, [original]);
    const first = loadPeople(db, 'external');
    savePeople(db, first);
    const second = loadPeople(db, 'external');
    expect(second).toStrictEqual(first);
    expect(second).toStrictEqual([original]);
  });

  it('does not drift over repeated round trips', () => {
    const db = openDb(dbPath);
    let current = [fullPerson()];
    for (let i = 0; i < 5; i += 1) {
      savePeople(db, current);
      current = loadPeople(db, 'external');
    }
    expect(current).toStrictEqual([fullPerson()]);
  });
});

/**
 * The same three questions against real provider output, which is where shapes appear that
 * nobody thought to write into a fixture. Skipped when no run database is present.
 */
const REAL = [
  '/private/tmp/claude-501/-Users-adi-Projects-graphld/bd41a663-4bff-46ad-bf4c-ef45d936e6df/scratchpad/blitzy2.db',
  'data/graphld.db',
].find((p) => existsSync(p));

describe.runIf(REAL !== undefined)('against real stored people', () => {
  it('round-trips thousands of real profiles without losing one', () => {
    const source = openDb(REAL as string);
    const real = loadPeople(source);
    expect(real.length).toBeGreaterThan(100);

    const db = openDb(dbPath);
    savePeople(db, real);
    const loaded = loadPeople(db);

    expect(loaded, 'every real person survives').toHaveLength(real.length);
    const byId = new Map(loaded.map((p) => [p.id, p]));
    for (const p of real) expect(byId.get(p.id), p.id).toStrictEqual(p);
  });

  it('finds no id collisions in real data, or names them if it does', () => {
    const source = openDb(REAL as string);
    const real = loadPeople(source);
    const seen = new Map<string, string[]>();
    for (const p of real) {
      const names = seen.get(p.id);
      if (names === undefined) seen.set(p.id, [p.name]);
      else names.push(p.name);
    }
    const collisions = [...seen.entries()].filter(([, names]) => names.length > 1);
    expect(collisions.map(([id, names]) => `${id}: ${names.join(' / ')}`)).toEqual([]);
  });
});
