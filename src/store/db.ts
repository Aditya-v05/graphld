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

-- Which targets have already been scored, and under exactly what.
--
-- The batch driver used to recompute everything on every run: refetching 4,426 profiles
-- and re-deriving 743,568 pairs whether or not an input had moved. A score depends on the
-- target's profile, our roster and the scoring config and on nothing else, so a digest of
-- those three says whether stored predictions still stand. See src/pipeline/incremental.ts
-- for what the key deliberately does not cover.
CREATE TABLE IF NOT EXISTS scored (
  score_key         TEXT PRIMARY KEY,
  target_person_id  TEXT NOT NULL,
  config_version    TEXT NOT NULL,
  scored_at         TEXT NOT NULL,
  -- Zero is a real answer: this target was scored and no path cleared the floor. Without
  -- it every unreachable target would be rescored on every run, which is 98% of them.
  path_count        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scored_target ON scored(target_person_id);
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
