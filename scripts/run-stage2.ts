/**
 * Stage 2: bridges for the targets that stage 1 could not reach at all.
 *
 * Stage 1 scores our side directly against each target. 207 of 489 shared no entity with
 * anybody on our side, and no amount of rescoring reaches those — they need a BRIDGE, a
 * third person who knows someone on our side and sits close to the target.
 *
 * The bridge has to be found inside the target's own company, and those companies are
 * enterprises: Citi alone is 139,754 people in Apollo. Fetching a bank is out, so the slice
 * is narrowed twice before anything is scraped:
 *
 *   1. Apollo does the discovery, and it is FREE — a session endpoint, no per-row cost. It
 *      returns a LinkedIn url for every person (25/25 on all three domains tested).
 *   2. The slice is filtered by the TARGET'S OWN TITLE PHRASE, not just their department.
 *      Department alone leaves 20,196 people at Citi, which is both unaffordable and a
 *      near-worthless edge. The title phrase leaves 407, and a shared named unit is small
 *      enough to be real evidence.
 *
 * Then only those urls are scraped, with the $4/1k profile scraper rather than the $8/1k
 * employees actor — half the price for the same histories.
 *
 * Usage:
 *   npx tsx scripts/run-stage2.ts --targets <unreachable.csv> --db <index.db>
 *                                 [--limit 30] [--slice 50] [--out dir] [--concurrency 8]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entity, Person } from '../src/types.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { DiskCache } from '../src/providers/cache.js';
import { LlmClient } from '../src/providers/llm.js';
import { chunk, mapLimit } from '../src/providers/pool.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import {
  applyApolloCounts, canonicalizeCompanyIds, companyCanonicalIds, companyEntities,
  companyUrlEntities, withCompanyUrls,
} from '../src/normalize/company.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { demoteFalseInvestorCohorts, scaleCohortSizes } from '../src/normalize/cohorts.js';
import { fillMissingHeadcounts } from '../src/pipeline/fill-sizes.js';
import { findBestPaths } from '../src/path/search.js';
import { rankPaths } from '../src/path/rank.js';
import { renderPath, type NameLookup } from '../src/path/render.js';
import { loadEntities, loadPeople, saveEntities, savePeople } from '../src/store/people.js';
import { openDb } from '../src/store/db.js';
import { loadAliases, normalizeEntityName } from '../src/entities.js';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { apolloDepartment, teamQueries } from '../src/pipeline/team-slice.js';
import { readTargets } from '../src/pipeline/targets-csv.js';
import { canonicalSlug } from '../src/identity.js';
import { PersonIndex } from '../src/person-index.js';

if (existsSync('.env')) process.loadEnvFile('.env');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
function required(name: string): string {
  const v = arg(name);
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
}

const targetsPath = required('targets');
const dbPath = required('db');
const limit = Number(arg('limit') ?? 0);          // 0 = all
const sliceCap = Number(arg('slice') ?? 50);      // people per target's team slice
const outDir = arg('out') ?? 'out-stage2';
const concurrency = Number(arg('concurrency') ?? 8);
/**
 * Refuse to scrape past this, in dollars. Stage 2 now runs automatically at the end of a
 * batch, so nothing stands between a big target list and a big invoice except this. Apollo
 * discovery is free and happens first, so the estimate below is exact rather than a guess —
 * the run stops before spending, not after.
 */
const maxSpend = Number(arg('max-spend') ?? 30);

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'), csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache, minDelayMs: app.pacing.minDelayMs, jitterMs: app.pacing.jitterMs,
});
const harvest = new HarvestClient({
  token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 3000, maxPolls: 400,
});
const llm = new LlmClient({
  deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const now = { year: 2026, month: 8 };
const fetchedAt = new Date().toISOString();

const db = openDb(dbPath);
const internalRaw = loadPeople(db, 'internal');
const storedEntities = loadEntities(db);

// The unreachable list is written by run-batch.ts with `target_*` column names.
const csvText = readFileSync(targetsPath, 'utf8')
  .replace(/^target_name,target_title,target_company,target_domain,target_headcount,target_url$/m,
    'First name,Job title,Company,Domain,Headcount,LinkedIn');
const { rows: allTargets } = readTargets(csvText);
const targetRows = limit > 0 ? allTargets.slice(0, limit) : allTargets;
lap(`our side ${internalRaw.length} people | ${targetRows.length} unreachable target(s) to attempt`);

// ---- 1. discover each target's team via Apollo (free) ----
interface Slice { row: (typeof targetRows)[number]; query: string | null; dept: string | null; urls: string[] }

const slices = await mapLimit(targetRows, 4, async (row): Promise<Slice> => {
  if (row.domain === null) return { row, query: null, dept: null, urls: [] };
  const queries = teamQueries(row.jobTitle);
  const dept = apolloDepartment(row.jobTitle);

  // Most specific phrase first, widening only if it returns nothing. A title that reduces to
  // pure rank ("Vice President") yields no phrase at all — then the department is the only
  // filter available, and if that is missing too the target is skipped rather than answered
  // by fetching a bank.
  for (const q of [...queries, null]) {
    if (q === null && dept === null) break;
    const body = peopleSearchBody({
      domain: row.domain, page: 1, perPage: 25,
      ...(q === null ? {} : { titles: [q] }),
      ...(dept === null ? {} : { departments: [dept] }),
    });
    const res = await apollo.search(body, `${row.domain} ${q ?? dept ?? ''}`).catch(() => null);
    const o = (res ?? {}) as Record<string, unknown>;
    const people = (Array.isArray(o['people']) ? o['people'] : []) as Record<string, unknown>[];
    const urls = people
      .map((p) => (typeof p['linkedin_url'] === 'string' ? p['linkedin_url'] : ''))
      .filter((u) => u !== '' && canonicalSlug(u) !== canonicalSlug(row.linkedinUrl))
      .slice(0, sliceCap);
    if (urls.length > 0) return { row, query: q, dept, urls };
  }
  return { row, query: null, dept, urls: [] };
});

const withTeam = slices.filter((s) => s.urls.length > 0);
const allUrls = [...new Set(withTeam.flatMap((s) => s.urls))];
lap(`Apollo found teams for ${withTeam.length}/${targetRows.length} targets → ${allUrls.length} distinct people to scrape`);
const estimate = (allUrls.length / 1000) * 4;
lap(`  estimated scrape cost: $${estimate.toFixed(2)} at $4/1k`);

if (allUrls.length === 0) {
  lap('nothing to scrape — stopping');
  process.exit(0);
}

/**
 * Stop before spending, not after.
 *
 * Apollo discovery is free and has already run, so this estimate is exact rather than a
 * guess. Stage 2 is now invoked automatically at the end of a batch, which means nothing
 * else stands between a large target list and a large invoice.
 */
if (estimate > maxSpend) {
  lap(`STOPPING: $${estimate.toFixed(2)} exceeds --max-spend $${maxSpend.toFixed(2)}. Nothing scraped.`);
  lap(`  Re-run with --max-spend ${Math.ceil(estimate)} to proceed, or --limit N for fewer targets.`);
  lap('  Already-cached urls cost nothing, so repeating a run you have paid for comes in far under.');
  process.exit(2);
}

// ---- 2. scrape the bridges, batched and concurrent ----
const batches = chunk(allUrls, 25);
let n = 0;
const bridgeRaw = (await mapLimit(batches, concurrency, async (urls) => {
  const out = await harvest.profiles(urls).catch(() => [] as unknown[]);
  n += 1;
  if (n % 10 === 0 || n === batches.length) lap(`  ${n}/${batches.length} batches`);
  return out;
})).flat();
lap(`scraped ${bridgeRaw.length} bridge profiles`);

const bridgeNorm = await normalizeHarvestProfiles(bridgeRaw, { side: 'external', aliases, llm, fetchedAt });
lap(`normalized ${bridgeNorm.people.length} bridges`);

// Also need the TARGETS themselves normalized — stage 1 already fetched them, so this is
// served from cache.
const targetRawAll = (await mapLimit(chunk(targetRows.map((r) => r.linkedinUrl), 25), concurrency,
  (urls) => harvest.profiles(urls).catch(() => [] as unknown[]))).flat();
const targetNorm = await normalizeHarvestProfiles(targetRawAll, { side: 'external', aliases, llm, fetchedAt });

// ---- 3. size the companies that matter ----
const entityMap = new Map<string, Entity>();
for (const e of storedEntities) entityMap.set(e.id, e);

const ourNames = new Set(internalRaw.flatMap((p) => p.affiliations
  .filter((a) => a.entityKind === 'company').map((a) => normalizeEntityName(a.entityNameRaw))));
const urlEntities = withCompanyUrls(new Map<string, Entity>(), companyUrlEntities([...bridgeRaw, ...targetRawAll], aliases));
for (const [id, e] of urlEntities) {
  const ex = entityMap.get(id);
  if (ex === undefined) entityMap.set(id, e);
  else if ((ex.linkedinUrl ?? null) === null) entityMap.set(id, { ...ex, linkedinUrl: e.linkedinUrl ?? null });
}
// Matched on normalised NAME, not entity id: ids derive from each side's own spelling, so an
// id intersection misses "JPMorgan Chase & Co." against "JPMorgan Chase" — and a missing
// headcount makes the size factor neutral, which INFLATES large-company edges.
const sharedUrls = [...urlEntities.values()]
  .filter((e) => ourNames.has(normalizeEntityName(e.name)))
  .map((e) => e.linkedinUrl).filter((u): u is string => u !== null && u !== undefined);

const canonicalIds = new Map<string, string>();
if (sharedUrls.length > 0) {
  const pages = (await mapLimit(chunk([...new Set(sharedUrls)].sort(), 10), concurrency,
    (u) => harvest.companyDetails(u).catch(() => [] as unknown[]))).flat();
  for (const [from, to] of companyCanonicalIds(pages, aliases)) canonicalIds.set(from, to);
  for (const [id, e] of applyApolloCounts(companyEntities(pages, aliases), new Map())) {
    const ex = entityMap.get(id);
    entityMap.set(id, ex === undefined ? e : {
      ...ex,
      headcountCurrent: e.headcountCurrent ?? ex.headcountCurrent,
      functionShares: e.functionShares ?? ex.functionShares ?? null,
      linkedinUrl: e.linkedinUrl ?? ex.linkedinUrl ?? null,
    });
  }
  lap(`sized ${sharedUrls.length} shared company page(s)`);
}

// ---- 4. score two hops, per target against ITS OWN team slice ----
// The size pass this stage never had. Stage 1 sized JPMorgan at ~103,628 people while this
// stage rendered the same employer as "JPMorgan Chase & Co. · size unknown", so one pair
// scored differently depending on which stage found them.
await fillMissingHeadcounts({
  llm, entities: entityMap,
  sides: [internalRaw, targetNorm.people, bridgeNorm.people],
  log: lap,
});

const correct = (people: Person[]): Person[] =>
  scaleCohortSizes(demoteFalseInvestorCohorts(people, entityMap), entityMap, cfg.entity.size.cohortShare);

const internal = estimateSizes(correct(canonicalizeCompanyIds(internalRaw, canonicalIds)), entityMap, now, cfg.entity.functionShare);
// One index per side, accepting a urn, a slug, a percent-encoded slug or a full url. Replaces
// two hand-rolled slug maps of exactly the kind that broke five joins elsewhere.
const bridgeIndex = new PersonIndex<Person>();
const bridgesBySlug = new Map<string, Person>();
for (const p of estimateSizes(correct(canonicalizeCompanyIds(bridgeNorm.people, canonicalIds)), entityMap, now, cfg.entity.functionShare)) {
  bridgeIndex.add(p, p);
  if (p.linkedinSlug !== null) bridgesBySlug.set(p.linkedinSlug, p);
}
const targetIndex = new PersonIndex<Person>();
for (const p of estimateSizes(correct(canonicalizeCompanyIds(targetNorm.people, canonicalIds)), entityMap, now, cfg.entity.functionShare)) {
  targetIndex.add(p, p);
}

const names: NameLookup = new Map<string, string>();
for (const p of [...internal, ...bridgesBySlug.values(), ...targetNorm.people]) names.set(p.id, p.name);

interface Found { name: string; title: string; company: string; url: string; score: number; rendered: string }
const found: Found[] = [];
let attempted = 0;
let noBridge = 0;

/**
 * Where a failed target actually failed.
 *
 * A bridge has to satisfy TWO conditions at once: share history with somebody on our side,
 * and share something with the target. Which of the two is missing decides whether spending
 * more money helps. If no bridge touches our side, a bigger slice raises the odds. If
 * bridges touch our side but not the target, the slice is the wrong PEOPLE rather than too
 * few of them, and a bigger slice buys nothing.
 *
 * Counted by entity-id intersection rather than by scoring — this is a diagnostic about
 * whether a connection exists at all, not about how strong it is.
 */
const internalEntityIds = new Set(internal.flatMap((p) => p.affiliations.map((a) => a.entityId)));
const diag = { noneTouchOurSide: 0, noneTouchTarget: 0, bothButBelowFloor: 0 };
const belowFloorScores: { url: string; name: string; company: string; best: number }[] = [];

for (const s of withTeam) {
  const target = targetIndex.find(s.row.linkedinUrl);
  if (target === undefined) continue;
  attempted += 1;

  // Only THIS target's teammates act as intermediates. Pooling every slice would let a
  // bridge at one bank stand between our side and a target at another, which is not a route
  // anybody can walk.
  const intermediates = s.urls
    .map((u) => bridgeIndex.find(u))
    .filter((p): p is Person => p !== undefined && p.id !== target.id);

  const targetIds = new Set(target.affiliations.map((a) => a.entityId));
  const touchOurSide = intermediates.filter((b) => b.affiliations.some((a) => internalEntityIds.has(a.entityId)));
  const touchTarget = intermediates.filter((b) => b.affiliations.some((a) => targetIds.has(a.entityId)));

  const paths = findBestPaths({ internal, intermediates, target, cfg, now, maxHops: 2 });
  const ranked = paths.length === 0 ? null : rankPaths(paths, {
    floor: app.displayFloor, limit: app.defaultLimit, suppress: new Map(),
    maxPerChampion: cfg.maxPathsPerChampion,
  });

  if (ranked === null || ranked.shown.length === 0) {
    noBridge += 1;
    if (touchOurSide.length === 0) diag.noneTouchOurSide += 1;
    else if (touchTarget.length === 0) diag.noneTouchTarget += 1;
    else {
      diag.bothButBelowFloor += 1;
      // Record how close it got. A chain was found; only the threshold rejected it, so this
      // is the number that decides whether a floor change is worth making — no further
      // fetching is involved either way.
      belowFloorScores.push({
        url: s.row.linkedinUrl, name: s.row.name, company: s.row.company,
        best: paths[0]?.score ?? 0,
      });
    }
    continue;
  }

  for (const p of ranked.shown) {
    found.push({
      name: s.row.name, title: s.row.jobTitle, company: s.row.company,
      url: s.row.linkedinUrl, score: p.score, rendered: renderPath(p, names),
    });
  }
}

for (const line of targetIndex.report('stage-2 target join')) lap(`  ${line}`);
for (const line of bridgeIndex.report('stage-2 bridge join')) lap(`  ${line}`);
lap(`attempted ${attempted} targets with a team slice: ${new Set(found.map((f) => f.url)).size} newly reachable, ${noBridge} still not`);
lap(`  of the ${noBridge} failures:`);
lap(`    ${diag.noneTouchOurSide} had NO bridge touching our side      <- a bigger slice could help`);
lap(`    ${diag.noneTouchTarget} had bridges touching our side but none touching the target  <- wrong people, not too few`);
lap(`    ${diag.bothButBelowFloor} had both but scored below the ${app.displayFloor} floor        <- more data will not help`);
if (belowFloorScores.length > 0) {
  const sorted = [...belowFloorScores].sort((a, b) => b.best - a.best);
  lap('  the near misses, best score first:');
  for (const b of sorted.slice(0, 12)) {
    lap(`    ${b.best.toFixed(3)}  ${b.name} @ ${b.company}`);
  }
  for (const f of [0.10, 0.05, 0.02]) {
    lap(`    a floor of ${f} would admit ${sorted.filter((b) => b.best >= f).length} of these ${sorted.length}`);
  }
}

// Persist the bridges and the sized entities.
//
// Without this the people a run paid to discover are gone the moment it exits, so nothing
// downstream can even show a bridge's LinkedIn url — the one thing needed to act on the
// lead. `savePeople` pins `internal`, so writing these as external cannot demote one of
// our own.
savePeople(db, [...bridgesBySlug.values(), ...targetNorm.people]);
saveEntities(db, [...entityMap.values()]);
lap(`persisted ${bridgesBySlug.size} bridge(s) and ${entityMap.size} entities`);

mkdirSync(outDir, { recursive: true });
const md: string[] = [
  `# Stage 2 — bridges into targets stage 1 could not reach`,
  '',
  `${new Set(found.map((f) => f.url)).size} of ${attempted} attempted are now reachable via a bridge.`,
  '',
];
const byUrl = new Map<string, Found[]>();
for (const f of found) {
  const l = byUrl.get(f.url);
  if (l === undefined) byUrl.set(f.url, [f]); else l.push(f);
}
for (const [, list] of [...byUrl.entries()].sort((a, b) => (b[1][0]?.score ?? 0) - (a[1][0]?.score ?? 0))) {
  const f = list[0]!;
  md.push(`## ${f.name} — ${f.title} @ ${f.company}`, f.url, '');
  for (const p of list.sort((a, b) => b.score - a.score)) {
    for (const line of p.rendered.split('\n')) md.push(`  ${line}`);
  }
  md.push('');
}
writeFileSync(join(outDir, 'bridges.md'), md.join('\n'));
lap(`wrote ${outDir}/bridges.md`);
