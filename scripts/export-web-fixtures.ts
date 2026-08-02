/**
 * Turn a completed run into the two files the web build reads.
 *
 * All the IO lives here; the shaping is `buildGraphPayload`, which is pure and tested
 * without a database. Nothing in this script decides anything — if you find yourself
 * adding a threshold or a band name below, it belongs in config.
 *
 * A run is identified by a timestamp window because there is no `runs` table yet:
 * `predictions` records `created_at` per row and nothing groups them. The backend spine
 * adds a real run id and `--since` goes away.
 *
 *   npx tsx scripts/export-web-fixtures.ts \
 *     --db .cache/blitzy.db --since 2026-08-01T00:00:00Z \
 *     --org "Blitzy" --org-url https://www.linkedin.com/company/blitzy \
 *     --targets-total 4405
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Edge, Entity, Person } from '../src/types.js';
import { openDb } from '../src/store/db.js';
import { loadEntities, loadPeople } from '../src/store/people.js';
import { loadAppConfig } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import {
  buildGraphPayload, personNodeId, type LeadInput, type RunEvent, type RunStage,
} from '../src/web/payload.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
function required(name: string): string {
  const v = arg(name);
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

const dbPath = required('db');
const since = required('since');
const orgName = required('org');
const orgUrl = arg('org-url') ?? '';
const targetsTotal = Number(required('targets-total'));
const outDir = arg('out') ?? 'fixtures/web';

const app = loadAppConfig();
const scoring = loadScoringConfig();
const db = openDb(dbPath);

const people = new Map<string, Person>();
for (const p of loadPeople(db)) people.set(p.id, p);
const entities = new Map<string, Entity>();
for (const e of loadEntities(db)) entities.set(e.id, e);

interface Row {
  created_at: string;
  target_person_id: string;
  champion_id: string;
  via_id: string | null;
  hops: number;
  score: number;
  edges_json: string;
}

const rows = db
  .prepare(
    `SELECT created_at, target_person_id, champion_id, via_id, hops, score, edges_json
       FROM predictions WHERE created_at >= ? ORDER BY score DESC`,
  )
  .all(since) as Row[];

/**
 * One lead per (champion, bridge, target). A re-run logs a fresh prediction rather than
 * replacing the old one, so without this the same pair appears once per run that scored it
 * — and the graph would draw the same lead several times at slightly different scores.
 * Rows arrive score-descending, so the first sighting is the best one.
 */
const best = new Map<string, LeadInput>();
let skippedUnknownPerson = 0;
for (const r of rows) {
  const key = `${r.champion_id}|${r.via_id ?? ''}|${r.target_person_id}`;
  if (best.has(key)) continue;
  if (!people.has(r.champion_id) || !people.has(r.target_person_id)) {
    // A prediction whose people are no longer in the store cannot be rendered. Counted and
    // reported rather than dropped silently — an unexplained gap between the prediction
    // count and the lead count is exactly the kind of thing that hides a broken join.
    skippedUnknownPerson += 1;
    continue;
  }
  best.set(key, {
    championId: r.champion_id,
    viaId: r.via_id,
    targetId: r.target_person_id,
    hops: r.hops,
    score: r.score,
    edges: JSON.parse(r.edges_json) as Edge[],
  });
}

const leads = [...best.values()].filter((l) => l.score >= app.displayFloor);

const payload = buildGraphPayload({
  run: {
    id: `run-${since.slice(0, 10)}`,
    orgName,
    orgLinkedinUrl: orgUrl,
    targetsTotal,
    status: 'complete',
    startedAt: since,
    finishedAt: rows[0]?.created_at ?? since,
  },
  bands: app.bands,
  displayFloor: app.displayFloor,
  edgeClamp: scoring.edgeClamp,
  leads,
  people,
  entities,
});

/**
 * The recording, read from what the run itself wrote.
 *
 * Everything below used to be invented, and each invention was wrong in its own way. Paths
 * were spread evenly across the run — they are not. They were ordered by SCORE, which says
 * the pipeline finds the best leads first; it scans in sample order and has no idea which
 * leads are good until afterwards. And the whole thing was laid over a hardcoded two hours
 * that bore no relation to the run being exported.
 *
 * `scripts/run-batch.ts` now records phase boundaries, fetch progress and the moment each
 * path was found. This turns those facts into the browser's event contract and invents
 * nothing. Without the file it refuses rather than falling back to a plausible fiction —
 * that fallback is exactly how the fiction stayed invisible.
 */
const timingPath = arg('timing');
if (timingPath === undefined || !existsSync(timingPath)) {
  throw new Error(
    'missing --timing <run-timing.json>. It is written next to paths.csv by ' +
    'scripts/run-batch.ts. Without it there is no honest timeline to export, and a ' +
    'synthesised one is worse than none.',
  );
}

interface RunTiming {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  phases: { stage: string; t: number }[];
  progress: { t: number; scanned: number; total: number }[];
  foundAt: Record<string, number>;
  rosterAt: Record<string, number>;
}
const timing = JSON.parse(readFileSync(timingPath, 'utf8')) as RunTiming;

const events: RunEvent[] = [];
for (const ph of timing.phases) {
  events.push({ t: ph.t, type: 'stage', stage: ph.stage as RunStage });
}

// Roster arrivals, but only for champions that actually carry a lead — the graph holds no
// node for the other 133, so announcing them would reference something unrenderable.
const championIds = new Set(payload.leads.map((l) => l.championId));
for (const [personId, t] of Object.entries(timing.rosterAt)) {
  const nodeId = personNodeId(personId);
  if (championIds.has(nodeId)) events.push({ t, type: 'roster_person', nodeId });
}

const loadT = timing.phases.find((p) => p.stage === 'load_targets')?.t ?? 0;
events.push({ t: loadT, type: 'targets_loaded', count: targetsTotal });
for (const p of timing.progress) {
  events.push({ t: p.t, type: 'progress', scanned: p.scanned, total: p.total });
}

// Real find times, in the order the scan reached them.
const leadByTarget = new Map(payload.leads.map((l) => [l.targetId, l.id]));
let unmatchedFinds = 0;
for (const [personId, t] of Object.entries(timing.foundAt)) {
  const leadId = leadByTarget.get(personNodeId(personId));
  if (leadId === undefined) { unmatchedFinds += 1; continue; }
  events.push({ t, type: 'path_found', leadId });
}
events.sort((a, b) => a.t - b.t);

// Fail loudly rather than shipping a replay that references a lead nobody can render.
const leadIds = new Set(payload.leads.map((l) => l.id));
for (const e of events) {
  if (e.type === 'path_found' && !leadIds.has(e.leadId)) {
    throw new Error(`event references unknown lead ${e.leadId}`);
  }
}

const foundEvents = events.filter((e) => e.type === 'path_found').length;
if (foundEvents !== payload.leads.length) {
  throw new Error(
    `recording has ${foundEvents} find(s) but the payload has ${payload.leads.length} lead(s) — ` +
    'the timing file and the database disagree about the same run',
  );
}

mkdirSync(outDir, { recursive: true });
const graphPath = `${outDir}/graph.json`;
const eventsPath = `${outDir}/events.jsonl`;
mkdirSync(dirname(graphPath), { recursive: true });
writeFileSync(graphPath, `${JSON.stringify(payload, null, 2)}\n`);
writeFileSync(eventsPath, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);

const byBand = new Map<string, number>();
for (const l of payload.leads) byBand.set(l.band, (byBand.get(l.band) ?? 0) + 1);

console.log(`predictions since ${since} : ${rows.length}`);
console.log(`  distinct champion/bridge/target : ${best.size}`);
console.log(`  above display floor ${app.displayFloor}          : ${payload.leads.length}`);
if (skippedUnknownPerson > 0) console.log(`  SKIPPED, person not in store    : ${skippedUnknownPerson}`);
console.log(`nodes ${payload.nodes.length} · links ${payload.links.length} · reachable ${payload.run.reachable} · dust ${payload.dustCount}`);
console.log(`bands: ${[...byBand].map(([k, v]) => `${v} ${k}`).join(' · ')}`);
const finds = Object.values(timing.foundAt).sort((a, b) => a - b);
console.log(
  `recording: ${(timing.durationMs / 1000).toFixed(1)}s real, ` +
  `${events.length} events, finds ${(finds[0] ?? 0) / 1000}s..${(finds[finds.length - 1] ?? 0) / 1000}s`,
);
if (unmatchedFinds > 0) console.log(`  ${unmatchedFinds} recorded find(s) had no lead in the payload`);
console.log(`wrote ${graphPath} and ${eventsPath}`);
