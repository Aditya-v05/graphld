import type Database from 'better-sqlite3';
import type { Path } from '../types.js';

type Db = Database.Database;

export interface PredictionRow {
  createdAt: string;
  configVersion: string;
  targetPersonId: string;
  targetEntityId: string;
  championId: string;
  viaId: string | null;
  hops: number;
  score: number;
  /** The path's full edge array, `JSON.stringify`d — see `predictionRowsFor`. */
  edgesJson: string;
}

interface PredictionRowContext {
  createdAt: string;
  configVersion: string;
  targetPersonId: string;
  targetEntityId: string;
}

interface RawPredictionRow {
  created_at: string;
  config_version: string;
  target_person_id: string;
  target_entity_id: string;
  champion_id: string;
  via_id: string | null;
  hops: number;
  score: number;
  edges_json: string;
}

/**
 * Derive one prediction row per surfaced path.
 *
 * `edgesJson` snapshots the *entire* edge array — every factor value, not just
 * the final probability — at the moment the path is emitted. This is the
 * reason the `predictions` table exists at all (design doc §2, "One thing
 * kept despite being out of scope"): the underlying data mutates. People
 * change jobs, providers correct dates, headcounts move. If a feature vector
 * were reconstructed later from current data instead of read back from this
 * snapshot, a future outcome label would end up joined to features the model
 * never actually saw when it produced the score — a silent, fatal corruption
 * of any future calibration. Logging now, in full, is what makes that
 * calibration possible at all.
 *
 * `championId` is the first edge's `fromPersonId` — the person who starts the
 * path. `viaId` is the first edge's `toPersonId`, but only when the path has
 * more than one hop; a one-hop path has no intermediary, so `viaId` is `null`
 * rather than a misleading reference to the target themself. `hops` is simply
 * the edge count.
 */
export function predictionRowsFor(paths: Path[], ctx: PredictionRowContext): PredictionRow[] {
  return paths.map((path) => {
    const firstEdge = path.edges[0];
    if (!firstEdge) {
      throw new Error('predictionRowsFor: path has no edges');
    }
    return {
      createdAt: ctx.createdAt,
      configVersion: ctx.configVersion,
      targetPersonId: ctx.targetPersonId,
      targetEntityId: ctx.targetEntityId,
      championId: firstEdge.fromPersonId,
      viaId: path.edges.length > 1 ? firstEdge.toPersonId : null,
      hops: path.edges.length,
      score: path.score,
      edgesJson: JSON.stringify(path.edges),
    };
  });
}

/**
 * Append one prediction row. This always inserts, never upserts: the table is
 * a log of every prediction ever emitted, not a cache of the latest one, so
 * re-running the pipeline for the same target accumulates history rather than
 * overwriting it.
 */
export function logPrediction(db: Db, row: PredictionRow): void {
  db.prepare(
    `INSERT INTO predictions
       (created_at, config_version, target_person_id, target_entity_id,
        champion_id, via_id, hops, score, edges_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.createdAt,
    row.configVersion,
    row.targetPersonId,
    row.targetEntityId,
    row.championId,
    row.viaId,
    row.hops,
    row.score,
    row.edgesJson,
  );
}

export function countPredictions(db: Db): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM predictions').get() as { n: number };
  return row.n;
}

function toPredictionRow(raw: RawPredictionRow): PredictionRow {
  return {
    createdAt: raw.created_at,
    configVersion: raw.config_version,
    targetPersonId: raw.target_person_id,
    targetEntityId: raw.target_entity_id,
    championId: raw.champion_id,
    viaId: raw.via_id,
    hops: raw.hops,
    score: raw.score,
    edgesJson: raw.edges_json,
  };
}

/** Every prediction ever logged for `targetPersonId`, oldest first. */
export function loadPredictions(db: Db, targetPersonId: string): PredictionRow[] {
  const rows = db
    .prepare(
      `SELECT created_at, config_version, target_person_id, target_entity_id,
              champion_id, via_id, hops, score, edges_json
         FROM predictions WHERE target_person_id = ? ORDER BY id`,
    )
    .all(targetPersonId) as RawPredictionRow[];
  return rows.map(toPredictionRow);
}
