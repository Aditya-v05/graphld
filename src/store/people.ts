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
/**
 * Upsert people, NEVER downgrading `internal` to `external`.
 *
 * `side` is not symmetric. Internal is a deliberate assertion — we indexed that
 * company and those are our colleagues, the only people who can be champions.
 * External is incidental: it means a person turned up while looking somebody else up.
 *
 * Letting a lookup overwrite the side destroyed the index in place. Íñigo Laucirica is
 * in Enginy's roster as a seed investor AND in Nory's roster, so saving Nory's roster
 * as external converted him. He is also the single best route to Nory's founder, so a
 * SECOND lookup of the same pair collapsed from 0.85 to 0.34 with the top path simply
 * gone — a silent, cumulative degradation that got worse with every lookup and looked
 * exactly like a scoring problem.
 *
 * The document is still replaced, so freshly fetched history is kept. Only the side is
 * pinned, and only in the one direction.
 */
export function savePeople(db: Db, people: Person[]): void {
  if (people.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO people (id, side, fetched_at, doc) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       side = CASE WHEN people.side = 'internal' THEN 'internal' ELSE excluded.side END,
       fetched_at = excluded.fetched_at,
       doc = excluded.doc`,
  );
  const insertAll = db.transaction((rows: Person[]) => {
    // The stored document carries `side` too, and `loadPeople` reads the row's column
    // to build its filter but returns the document — so a document saying "external"
    // under an internal row would reach scoring as an external person.
    for (const p of rows) {
      const pinned = db.prepare('SELECT side FROM people WHERE id = ?').get(p.id) as { side: string } | undefined;
      const side = pinned?.side === 'internal' ? 'internal' : p.side;
      stmt.run(p.id, side, p.fetchedAt, JSON.stringify(side === p.side ? p : { ...p, side }));
    }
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
/**
 * Every stored entity.
 *
 * A lookup needs these for our OWN side, which is loaded from the store and therefore
 * carries no raw data: the persisted `linkedinUrl` is the only way to address one of
 * our people's employers for expansion.
 */
export function loadEntities(db: Db): Entity[] {
  const rows = db.prepare('SELECT doc FROM entities').all() as { doc: string }[];
  return rows.map((r) => JSON.parse(r.doc) as Entity);
}

export function loadEntity(db: Db, id: string): Entity | null {
  const row = db.prepare('SELECT doc FROM entities WHERE id = ?').get(id) as
    | EntityRow
    | undefined;
  return row ? (JSON.parse(row.doc) as Entity) : null;
}

/**
 * The company-id mapping learned so far.
 *
 * See the `canonical_ids` table comment for why this is persisted rather than rebuilt: the
 * mapping is derived from company pages, and which pages a run sees depends on which
 * profiles it fetched — so rebuilding it from scratch makes entity identity depend on fetch
 * volume rather than on the companies themselves.
 */
export function loadCanonicalIds(db: Db): Map<string, string> {
  const rows = db.prepare('SELECT from_id, to_id FROM canonical_ids').all() as
    { from_id: string; to_id: string }[];
  return new Map(rows.map((r) => [r.from_id, r.to_id]));
}

/** Insert only what is new. An existing claim is never re-decided. */
export function saveCanonicalIds(db: Db, ids: ReadonlyMap<string, string>): number {
  const stmt = db.prepare(
    'INSERT INTO canonical_ids (from_id, to_id) VALUES (?, ?) ON CONFLICT(from_id) DO NOTHING',
  );
  let added = 0;
  const all = db.transaction((entries: [string, string][]) => {
    for (const [from, to] of entries) added += stmt.run(from, to).changes;
  });
  all([...ids.entries()]);
  return added;
}
