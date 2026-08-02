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
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Edge, Entity, Person } from '../src/types.js';
import { openDb } from '../src/store/db.js';
import { loadEntities, loadPeople } from '../src/store/people.js';
import { loadAppConfig } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { buildGraphPayload, type LeadInput, type RunEvent } from '../src/web/payload.js';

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
 * A recording of the run, synthesised from what was stored.
 *
 * `predictions` keeps no per-target timestamp, so `progress` ticks are interpolated
 * linearly across the run. That paces the replay; it never invents a result. Every
 * `path_found` references a lead that exists in the payload, which is asserted below.
 */
const DURATION_MS = 2 * 60 * 60 * 1000;
const events: RunEvent[] = [{ t: 0, type: 'stage', stage: 'resolve_company' }];
events.push({ t: 1_500, type: 'stage', stage: 'index_roster' });

const champions = [...new Set(payload.leads.map((l) => l.championId))];
champions.forEach((id, i) => {
  events.push({ t: 2_000 + i * 40, type: 'roster_person', nodeId: id });
});

const rosterDone = 2_000 + champions.length * 40 + 500;
events.push({ t: rosterDone, type: 'stage', stage: 'load_targets' });
events.push({ t: rosterDone + 200, type: 'targets_loaded', count: targetsTotal });
events.push({ t: rosterDone + 400, type: 'stage', stage: 'scoring' });

const span = DURATION_MS - rosterDone - 400;
payload.leads.forEach((l, i) => {
  const t = rosterDone + 400 + Math.round(((i + 1) / (payload.leads.length + 1)) * span);
  events.push({ t, type: 'path_found', leadId: l.id });
});
for (let i = 1; i <= 60; i += 1) {
  const t = rosterDone + 400 + Math.round((i / 60) * span);
  events.push({
    t,
    type: 'progress',
    scanned: Math.round((i / 60) * targetsTotal),
    total: targetsTotal,
  });
}
events.push({ t: DURATION_MS, type: 'stage', stage: 'complete' });
events.sort((a, b) => a.t - b.t);

// Fail loudly rather than shipping a replay that references a lead nobody can render.
const leadIds = new Set(payload.leads.map((l) => l.id));
for (const e of events) {
  if (e.type === 'path_found' && !leadIds.has(e.leadId)) {
    throw new Error(`event references unknown lead ${e.leadId}`);
  }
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
console.log(`wrote ${graphPath} and ${eventsPath} (${events.length} events)`);
