import type Database from 'better-sqlite3';
import type { Entity, Person, Side } from '../types.js';

type Db = Database.Database;

interface PersonRow {
  doc: string;
}

interface EntityRow {
  doc: string;
}

/**
 * Upsert a batch of people in a single transaction. `doc` is the whole
 * `Person` serialised verbatim via `JSON.stringify` / `JSON.parse` — no field
 * is picked apart and reassembled, so the round-trip is exact by construction.
 * That matters most for `Interval` endpoints: `{kind:'known', at}`,
 * `{kind:'current'}`, and `{kind:'unknown'}` all survive unchanged, because
 * none of them is special-cased here. A `current` end silently turning into a
 * date would fabricate employment history that was never observed.
 *
 * `side` and `fetched_at` are pulled out into their own columns purely as an
 * index/filter convenience (see `loadPeople`'s `side` filter); they are never
 * read back out on their own — the document is always the source of truth.
 *
 * Upserts on `id`, never insert-or-fail: re-saving a person already in the
 * store (a re-fetch, a corrected doc) replaces the row rather than erroring.
 * An empty batch is a no-op, and the whole batch commits as one transaction
 * so a large save either fully lands or fully doesn't.
 */
export function savePeople(db: Db, people: Person[]): void {
  if (people.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO people (id, side, fetched_at, doc) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       side = excluded.side,
       fetched_at = excluded.fetched_at,
       doc = excluded.doc`,
  );
  const insertAll = db.transaction((rows: Person[]) => {
    for (const p of rows) stmt.run(p.id, p.side, p.fetchedAt, JSON.stringify(p));
  });
  insertAll(people);
}

/** All people, or only those on one `side`, ordered by id for a stable result. */
export function loadPeople(db: Db, side?: Side): Person[] {
  const rows = (
    side === undefined
      ? db.prepare('SELECT doc FROM people ORDER BY id').all()
      : db.prepare('SELECT doc FROM people WHERE side = ? ORDER BY id').all(side)
  ) as PersonRow[];
  return rows.map((r) => JSON.parse(r.doc) as Person);
}

/** A single person by id, or `null` if no row matches. */
export function loadPerson(db: Db, id: string): Person | null {
  const row = db.prepare('SELECT doc FROM people WHERE id = ?').get(id) as
    | PersonRow
    | undefined;
  return row ? (JSON.parse(row.doc) as Person) : null;
}

/**
 * Upsert a batch of entities in one transaction, same contract as
 * `savePeople`: exact JSON round-trip, upsert not insert-or-fail, empty batch
 * accepted, one transaction for the whole batch.
 */
export function saveEntities(db: Db, entities: Entity[]): void {
  if (entities.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO entities (id, doc) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET doc = excluded.doc`,
  );
  const insertAll = db.transaction((rows: Entity[]) => {
    for (const e of rows) stmt.run(e.id, JSON.stringify(e));
  });
  insertAll(entities);
}

/** A single entity by id, or `null` if no row matches. */
export function loadEntity(db: Db, id: string): Entity | null {
  const row = db.prepare('SELECT doc FROM entities WHERE id = ?').get(id) as
    | EntityRow
    | undefined;
  return row ? (JSON.parse(row.doc) as Entity) : null;
}
