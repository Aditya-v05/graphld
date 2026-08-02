import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * People and entities are stored as JSON documents, not shredded into columns:
 * the pure side of the pipeline consumes `Person` and `Entity` objects directly,
 * and a relational mapping would buy nothing but a maintenance burden. The
 * `predictions` table is the one exception — it exists to be queried later, so
 * it gets real columns. See the design doc §2, "One thing kept despite being
 * out of scope".
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS people (
  id         TEXT PRIMARY KEY,
  side       TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  doc        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS people_side ON people(side);

CREATE TABLE IF NOT EXISTS entities (
  id  TEXT PRIMARY KEY,
  doc TEXT NOT NULL
);

-- Which company id each spelling collapses to.
--
-- Derived, but derived from something a run only sees by accident: company pages, fetched
-- because a url turned up in a raw profile payload. A run that skips profile fetches finds
-- fewer pages, builds a different mapping, and renames entities underneath everything else
-- — 837 people came out with different entity ids that way, which is enough to move the
-- final answer. Persisting it makes the mapping a property of what we have learned rather
-- than of what this particular run happened to fetch.
--
-- First claim wins, and stored claims win over new ones, which is the same rule
-- companyCanonicalIds applies within a run: two companies sharing a spelling is a
-- collision to leave alone, not to re-decide every time.
CREATE TABLE IF NOT EXISTS canonical_ids (
  from_id TEXT PRIMARY KEY,
  to_id   TEXT NOT NULL
);

-- The one table with real structure: it exists to be queried later, once
-- outcome labels finally have something to join against. See
-- src/store/predictions.ts for why every edge, including its factor values,
-- is snapshotted here rather than reconstructed on demand.
CREATE TABLE IF NOT EXISTS predictions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        TEXT NOT NULL,
  config_version    TEXT NOT NULL,
  target_person_id  TEXT NOT NULL,
  target_entity_id  TEXT NOT NULL,
  champion_id       TEXT NOT NULL,
  via_id            TEXT,
  hops              INTEGER NOT NULL,
  score             REAL NOT NULL,
  edges_json        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS predictions_target ON predictions(target_person_id);
CREATE INDEX IF NOT EXISTS predictions_created ON predictions(created_at);
`;

/**
 * Open (creating if absent) the SQLite store at `path` and apply the schema.
 * Schema application is idempotent — every statement is `CREATE ... IF NOT
 * EXISTS` — so reopening an existing file is always safe and never throws on
 * tables that are already there.
 *
 * `:memory:` is passed straight through to better-sqlite3 for tests; for a
 * real path, the parent directory is created first so callers don't need to
 * `mkdir` before their first run.
 */
export function openDb(path: string): Database.Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  // WAL: readers (e.g. a concurrent query tool) don't block the writer, and
  // the writer doesn't block on fsync of every page on every commit.
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}
