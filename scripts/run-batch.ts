/**
 * Batch warm paths: one indexed roster → many targets from a CSV.
 *
 * Stage 1 of docs/superpowers/specs/2026-08-01-batch-warm-paths-design.md — direct,
 * one-hop paths only. See that spec for why `lookup` run 500 times is the wrong shape
 * (40,000 profile scrapes, ~$160, ~11 hours, spent building the weakest edge in the
 * system) and for what stage 2 adds.
 *
 * Runs BOTH stages. Stage 1 scores our roster directly against every target; stage 2 then
 * takes the targets nobody here shares any history with and looks for a bridge inside the
 * target's own company. Stage 2 used to be a separate command, so the list it needs was
 * computed on every run and acted on never — 999 of 4,426 people stayed unreachable.
 *
 * Usage:
 *   npx tsx scripts/run-batch.ts --csv <file> --db <index.db> [--sample 500] [--seed 1]
 *                                [--out <dir>] [--concurrency 10] [--batch 25]
 *                                [--funds] [--rescore] [--aged-sizes]
 *                                [--no-stage2] [--stage2-max-spend 30]
 *
 * Stage 2 scrapes, so it costs money. Apollo discovery is free and runs first, which means
 * the estimate is exact rather than a guess: it stops before spending when the figure exceeds
 * `--stage2-max-spend`, and stage 1's output is already written and unaffected either way.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Edge, Entity, Path, Person } from '../src/types.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { DiskCache } from '../src/providers/cache.js';
import { LlmClient } from '../src/providers/llm.js';
import { chunk, mapLimit } from '../src/providers/pool.js';
import { normalizeHarvestProfiles, requestedSlugMap } from '../src/normalize/harvest.js';
import {
  applyApolloCounts, canonicalizeCompanyIds, companyCanonicalIds, companyEntities,
  companyUrlEntities, withCompanyUrls,
} from '../src/normalize/company.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { demoteFalseInvestorCohorts, scaleCohortSizes } from '../src/normalize/cohorts.js';
import { applyHistoricalRatios, fillHistoricalSizes, fillMissingHeadcounts } from '../src/pipeline/fill-sizes.js';
import { findBestPaths } from '../src/path/search.js';
import { fetchBudget, gateExpansion, investorFundCandidates } from './../src/pipeline/expand.js';
import { rankPaths } from '../src/path/rank.js';
import { renderPath, type NameLookup } from '../src/path/render.js';
import {
  loadCanonicalIds, loadEntities, loadPeople, saveCanonicalIds, saveEntities, savePeople,
} from '../src/store/people.js';
import { planReuse, rosterFingerprint } from '../src/pipeline/incremental.js';
import { openDb } from '../src/store/db.js';
import { logPrediction, predictionRowsFor } from '../src/store/predictions.js';
import { loadAliases, normalizeEntityName, parentOf } from '../src/entities.js';
import { PersonIndex } from '../src/person-index.js';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { bandFor } from '../src/score/band.js';
import { loadScoringConfig } from '../src/score/config.js';
import { readTargets, sampleAcrossCompanies, type TargetRow } from '../src/pipeline/targets-csv.js';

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

const csvPath = required('csv');
const dbPath = required('db');
const sampleSize = Number(arg('sample') ?? 500);
const seed = Number(arg('seed') ?? 1);
const outDir = arg('out') ?? 'out';
const concurrency = Number(arg('concurrency') ?? 10);
const batchSize = Number(arg('batch') ?? 25);
// Pull in the staff of the funds our own investors and advisors work at, as INTERMEDIATES.
// Not champions: a Flybridge partner is not our colleague, and reaching them needs our
// investor to make the introduction first. Modelling them as a middle hop says that
// honestly, and the score pays the extra hop.
const expandFunds = process.argv.includes('--funds');
// Recall a company's headcount FOR THE YEAR IN QUESTION rather than aging today's figure
// backwards. ON BY DEFAULT: aging divides today's headcount by 15% compound growth, which is
// a startup rate applied to century-old banks, and 646 of 669 recalled figures on a live run
// were LARGER than the aged guess. Verified against filings — JPMorgan 2020 aged to 137,048
// where the 10-K says 255,351, Twitter 2014 aged to 320 where the S-1 implies ~3,500. Since a
// too-small shared employer scores too high, the aged figure inflates every historical edge.
// `--aged-sizes` restores the old behaviour for comparison.
const useHistorical = !process.argv.includes('--aged-sizes');
/**
 * Recompute every score, but still skip refetching a profile the store already holds and
 * considers fresh. This is the acceptance harness for reuse: if `--rescore` does not
 * reproduce a fresh run byte for byte, the stored inputs are not equivalent to fetched ones
 * and no amount of caching on top of them is safe.
 */
const forceRescore = process.argv.includes('--rescore');
// Stage 2 runs automatically once stage 1 is done: the targets nobody on our side shares any
// history with need a BRIDGE, and computing that list and then not pursuing it was leaving
// 999 of 4,426 people permanently unreachable. `--no-stage2` skips it; `--stage2-max-spend`
// caps what it may scrape.
const skipStage2 = process.argv.includes('--no-stage2');
const stage2MaxSpend = arg('stage2-max-spend') ?? '30';

const t0 = Date.now();
const lap = (msg: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

/**
 * The run records itself.
 *
 * Previously the web exporter reconstructed a timeline after the fact, and every part of it
 * was invented: paths were spread evenly (they are not), ordered by SCORE (implying the
 * pipeline finds the best leads first, which it does not — it scans in sample order), and
 * laid over a hardcoded two hours that had nothing to do with the run being exported.
 *
 * A recording produced by the thing being recorded cannot drift from it. This collects
 * facts only — phase boundaries, fetch progress, and the moment each path was found — and
 * `scripts/export-web-fixtures.ts` shapes them into the browser's event contract.
 */
interface RunTiming {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  phases: { stage: string; t: number }[];
  progress: { t: number; scanned: number; total: number }[];
  /** ms since start, keyed by target person id, in the order the scan reached them. */
  foundAt: Record<string, number>;
  rosterAt: Record<string, number>;
}
const timing: RunTiming = {
  startedAt: new Date(t0).toISOString(),
  finishedAt: '',
  durationMs: 0,
  phases: [],
  progress: [],
  foundAt: {},
  rosterAt: {},
};
const since = (): number => Date.now() - t0;
const phase = (stage: string): void => { timing.phases.push({ stage, t: since() }); };

const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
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

// ---- our side, from the store ----
phase('resolve_company');
const db = openDb(dbPath);
const internalRaw = loadPeople(db, 'internal');
if (internalRaw.length === 0) {
  throw new Error(`no internal people in ${dbPath} — run \`graphld index --me <profile> --db ${dbPath}\` first`);
}
const storedEntities = loadEntities(db);
phase('index_roster');
internalRaw.forEach((p, i) => { timing.rosterAt[p.id] = since() + i; });
lap(`our side: ${internalRaw.length} people, ${storedEntities.length} stored entities`);

// ---- targets ----
const { rows: allRows, skippedNoUrl } = readTargets(readFileSync(csvPath, 'utf8'));
const sample: TargetRow[] = sampleAcrossCompanies(allRows, sampleSize, seed);
const companies = new Set(sample.map((r) => r.company.trim().toLowerCase()));
lap(
  `targets: ${allRows.length} rows (${skippedNoUrl} without a url) → sampled ${sample.length} ` +
    `across ${companies.size} companies (seed ${seed})`,
);

// ---- fetch target profiles, batched AND concurrent ----
//
// Batching cuts start fees; concurrency cuts wall-clock. Both apply — see pool.ts for why
// the "Apify queues concurrent runs" note was wrong for this account.
phase('load_targets');

const storedExternal = new Map<string, Person>();
if (forceRescore) for (const p of loadPeople(db, 'external')) storedExternal.set(p.id, p);
const fingerprint = rosterFingerprint(internalRaw);
const preIndex = new PersonIndex<Person>();
for (const p of storedExternal.values()) preIndex.add(p, p);

const plan = planReuse(sample, {
  idOf: (r) => preIndex.find(r.linkedinUrl)?.id ?? null,
  storedProfile: (id) => storedExternal.get(id),
  scoredKeys: new Set<string>(),
  configVersion: cfg.version,
  rosterFingerprint: fingerprint,
  now,
  ttlDays: app.ttlDays,
  force: true,
});
if (forceRescore) lap(`plan: ${plan.skipFetch.size} already held, ${plan.rescore.length} to score`);

/**
 * A profile the store already holds and considers fresh does not need fetching again.
 *
 * Held profiles are merged back in below, so scoring still sees the whole list — the only
 * thing skipped is the provider round trip and the money it costs.
 */
const toFetch = forceRescore
  ? sample.filter((r) => {
      const id = preIndex.find(r.linkedinUrl)?.id;
      return id === undefined || !plan.skipFetch.has(id);
    })
  : sample;
const batches = chunk(toFetch.map((r) => r.linkedinUrl), batchSize);
lap(`fetching ${toFetch.length} profile(s) in ${batches.length} batches, ${concurrency} at a time`);
let done = 0;
const rawBatches = await mapLimit(batches, concurrency, async (urls) => {
  const out = await harvest.profiles(urls).catch((e: unknown) => {
    lap(`  batch failed (${String(e)}) — continuing without it`);
    return [] as unknown[];
  });
  done += 1;
  // Real fetch progress. This is where the wall clock actually goes on an uncached run.
  timing.progress.push({
    t: since(),
    scanned: Math.min(sample.length, done * batchSize),
    total: sample.length,
  });
  if (done % 5 === 0 || done === batches.length) lap(`  ${done}/${batches.length} batches`);
  return out;
});
const targetRaw = rawBatches.flat();
lap(`fetched ${targetRaw.length} profile records`);

const targetNorm = await normalizeHarvestProfiles(targetRaw, {
  side: 'external', aliases, llm, fetchedAt,
});
if (forceRescore) {
  const held = [...storedExternal.values()].filter((p) => plan.skipFetch.has(p.id));

  /**
   * Present people in the order the CSV lists them, not the order they happened to arrive.
   *
   * Several later steps are order-sensitive and none of them advertises it. The clearest is
   * `fillHistoricalSizes`, which does `ratios.set(entityId, …)` once per affiliation, last
   * writer wins — a company has many affiliations, each with its own aged figure, so
   * whichever is seen last decides the correction for everyone. Appending held profiles
   * after fetched ones moved Citi from 407,598 to 418,244, 2.6%, across 2,775 people.
   *
   * Fixing each site individually means finding them all, and changing which affiliation
   * wins is a scoring decision — taking the maximum was tried and moved 75 leads to 62.
   * Normalising the order costs nothing and makes the whole pipeline order-independent by
   * construction, because sample order is what a fresh run produces anyway.
   */
  const merged = new Map<string, Person>();
  for (const p of [...targetNorm.people, ...held]) merged.set(p.id, p);
  const ordered: Person[] = [];
  const seen = new Set<string>();
  const byUrl = new PersonIndex<Person>();
  for (const p of merged.values()) byUrl.add(p, p);
  for (const row of sample) {
    const p = byUrl.find(row.linkedinUrl);
    if (p === undefined || seen.has(p.id)) continue;
    seen.add(p.id);
    ordered.push(p);
  }
  // Anyone the CSV cannot address still has to be scored; append them deterministically.
  for (const p of [...merged.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!seen.has(p.id)) { seen.add(p.id); ordered.push(p); }
  }
  targetNorm.people = ordered;
  lap(`  merged ${held.length} held profile(s), reordered ${ordered.length} to sample order`);
}
lap(`normalized ${targetNorm.people.length} targets (${targetNorm.skipped} provider failures)`);

// ---- size the companies that appear on BOTH sides ----
//
// A shared employer scores very differently at 50 people than at 50,000, and without a real
// headcount the estimate falls back to a prior. This step is bounded by the number of
// SHARED companies, not by the target count.
const entityMap = new Map<string, Entity>();
for (const e of storedEntities) entityMap.set(e.id, e);
// Matched on the NORMALISED COMPANY NAME, not the entity id.
//
// Ids are derived from each side's own spelling, so "JPMorgan Chase & Co." and "JPMorgan
// Chase" resolve to different ids and an id intersection misses them entirely — which is
// exactly what `canonicalizeCompanyIds` exists to repair, and it runs later than this
// decision. The first version of this filter used ids, and the consequence was not a
// missing row but a WRONG one: with no headcount the size factor goes neutral, which
// INFLATES a large-company edge. The two highest-scoring results in the run were a
// seasonal intern at Merrill Lynch (0.92) and a JPMorgan engineering pair (0.89), both
// resting on "size unknown" — 74 of 515 evidence lines had no headcount at all.
const ourCompanyNames = new Set(
  internalRaw.flatMap((p) => p.affiliations
    .filter((a) => a.entityKind === 'company')
    .map((a) => normalizeEntityName(a.entityNameRaw))),
);
const targetUrls = withCompanyUrls(new Map<string, Entity>(), companyUrlEntities(targetRaw, aliases));
const sharedUrls = [...targetUrls.values()]
  .filter((e) => ourCompanyNames.has(normalizeEntityName(e.name)))
  .map((e) => e.linkedinUrl)
  .filter((u): u is string => u !== null && u !== undefined);

// Record every target-side url regardless, so repeat runs and stage 2 can address them.
for (const [id, e] of targetUrls) {
  const existing = entityMap.get(id);
  if (existing === undefined) entityMap.set(id, e);
  else if ((existing.linkedinUrl ?? null) === null) entityMap.set(id, { ...existing, linkedinUrl: e.linkedinUrl ?? null });
}

/**
 * Seeded from the store, so entity identity does not depend on how many profiles this run
 * happened to fetch. New spellings are added below; an existing claim is never re-decided.
 */
const canonicalIds = loadCanonicalIds(db);
if (canonicalIds.size > 0) lap(`canonical ids: ${canonicalIds.size} known from earlier runs`);
if (sharedUrls.length > 0) {
  lap(`resolving ${sharedUrls.length} company page(s) shared by both sides`);
  const pageBatches = chunk([...new Set(sharedUrls)].sort(), 10);
  const pages = (await mapLimit(pageBatches, concurrency, (urls) =>
    harvest.companyDetails(urls).catch(() => [] as unknown[]))).flat();
  const fromPages = companyEntities(pages, aliases);
  // First claim wins, matching `companyCanonicalIds`' own rule and keeping the stored
  // mapping stable across runs.
  for (const [from, to] of companyCanonicalIds(pages, aliases)) {
    if (!canonicalIds.has(from)) canonicalIds.set(from, to);
  }
  for (const [id, e] of applyApolloCounts(fromPages, new Map())) {
    const existing = entityMap.get(id);
    entityMap.set(id, existing === undefined ? e : {
      ...existing,
      headcountCurrent: e.headcountCurrent ?? existing.headcountCurrent,
      functionShares: e.functionShares ?? existing.functionShares ?? null,
      linkedinUrl: e.linkedinUrl ?? existing.linkedinUrl ?? null,
    });
  }
  lap(`  sized ${fromPages.size} entity id(s) from ${pages.length} page(s)`);
}

// ---- optionally, the funds our investors and advisors work at ----
let fundPeople: Person[] = [];
if (expandFunds) {
  const sized = estimateSizes(internalRaw, entityMap, now, cfg.entity.functionShare);
  const candidates = investorFundCandidates({ people: sized, entities: entityMap });
  lap(`fund expansion: ${candidates.length} candidate employer(s) of our investors/advisors`);
  if (candidates.length > 0) {
    const pages = (await mapLimit(chunk(candidates.map((c) => c.url).sort(), 10), concurrency,
      (u) => harvest.companyDetails(u).catch(() => [] as unknown[]))).flat();
    const gate = gateExpansion({
      candidates, pages, entities: entityMap, already: [], smallCompanyMax: app.pruning.smallCompanyMax,
    });
    for (const c of gate.keep) lap(`    fetch  ${c.why}`);
    for (const d of gate.skipped) lap(`    skip   (${d.reason}) ${d.candidate.why}`);
    if (gate.keep.length > 0) {
      const rosters = await harvest.companyEmployees(
        gate.keep.map((c) => c.url), fetchBudget(gate.keep, app.pruning.smallCompanyMax),
      ).catch(() => [] as unknown[]);
      const norm = await normalizeHarvestProfiles(rosters, { side: 'external', aliases, llm, fetchedAt });
      const ours = new Set(internalRaw.map((p) => p.id));
      fundPeople = norm.people.filter((p) => !ours.has(p.id));
      lap(`  +${fundPeople.length} people from ${gate.keep.length} fund(s)`);
    }
  }
}

// ---- corrections that need the employer, not just the title ----
//
// `matchUnit` sees a job title alone. Two of its cohorts are wrong in ways only the company
// can settle, and both produced the top result of a live run: a bare-"Partner" cohort at
// Oliver Wyman (a 7,000-person consultancy, 0.85, ranked first) and a flat 40-person
// "Microsoft Internship" shared by two people who interned 39 months apart (0.85).
// ---- last resort for size: ask the model ----
//
// After fund expansion, because the fund people bring their own employers with them. See
// src/pipeline/fill-sizes.ts for which companies are worth asking about and why the gate
// makes a wrong answer harmless.
await fillMissingHeadcounts({
  llm, entities: entityMap,
  sides: [internalRaw, targetNorm.people, fundPeople],
  log: lap,
});

let historicalRatios = new Map<string, number>();
if (useHistorical) {
  const r = await fillHistoricalSizes({
    llm, entities: entityMap, sides: [internalRaw, targetNorm.people, fundPeople], now,
    log: lap,
  });
  for (const ex of r.examples) lap(`    ${ex}`);
  // Keyed under the CANONICAL id as well as the raw one. Ratios are computed before
  // `canonicalizeCompanyIds` runs and applied after it, so a company whose id gets remapped
  // would silently keep its aged size — which is exactly what happened to Twitter: the
  // company edge stayed at ~319 while the correction sat unused under the old id.
  //
  // The key is `personId|entityId|startYear`, so the remap rewrites the middle segment
  // rather than the whole key. Neither a person id nor an entity id contains a pipe.
  historicalRatios = new Map(r.ratios);
  for (const [key, ratio] of r.ratios) {
    const parts = key.split('|');
    if (parts.length !== 3) continue;
    const canonical = canonicalIds.get(parts[1] as string);
    if (canonical !== undefined) historicalRatios.set(`${parts[0]}|${canonical}|${parts[2]}`, ratio);
  }
}

const correct = (people: Person[]): Person[] =>
  scaleCohortSizes(demoteFalseInvestorCohorts(people, entityMap), entityMap, cfg.entity.size.cohortShare);

// ---- score ----
// Historical ratios apply AFTER sizing, so a company's function slices and units are
// rescaled with it rather than keeping an aged base.
const internal = applyHistoricalRatios(estimateSizes(
  correct(canonicalizeCompanyIds(internalRaw, canonicalIds)), entityMap, now, cfg.entity.functionShare,
), historicalRatios);
const targets = applyHistoricalRatios(estimateSizes(
  correct(canonicalizeCompanyIds(targetNorm.people, canonicalIds)), entityMap, now, cfg.entity.functionShare,
), historicalRatios);

const fundIntermediates = fundPeople.length === 0 ? [] : applyHistoricalRatios(estimateSizes(
  correct(canonicalizeCompanyIds(fundPeople, canonicalIds)), entityMap, now, cfg.entity.functionShare,
), historicalRatios);
if (fundIntermediates.length > 0) lap(`scoring with ${fundIntermediates.length} fund intermediate(s)`);

/**
 * Persist everyone this run actually looked at.
 *
 * The batch driver fetched 4,426 target profiles and kept them in memory only, so the
 * store held our 168 plus whatever an earlier stage had left behind. That was survivable
 * while the output was a CSV — the CSV carries names inline — and became a real defect the
 * moment predictions started being logged: a prediction references people by id, and 70 of
 * the first 75 logged pointed at people the store had never heard of.
 *
 * `savePeople` pins `side` to internal where a row already says internal, so writing
 * externals here cannot repeat the conversion that once turned one of our own investors
 * into a target and collapsed his edge from 0.85 to 0.34.
 */
/**
 * Store people exactly as normalised — not sized, and not canonicalised.
 *
 * Both are DERIVED per run, and persisting either makes a reused profile stop being
 * equivalent to a freshly fetched one, which is the single property reuse depends on.
 *
 * Sizing, because `applyHistoricalRatios` multiplies `sizeEst`: reusing an already-sized
 * person multiplies it twice, companies look bigger, the size factor collapses. Measured
 * when this was wrong, twice: 75 leads became 31.
 *
 * Canonical ids, because `canonicalIds` is derived from the company set THIS run happened
 * to see, so a person canonicalised under one run's mapping can be wrong under the next.
 */
savePeople(db, [...targetNorm.people, ...fundPeople]);
lap(`persisted ${targetNorm.people.length} target(s) and ${fundPeople.length} intermediate(s), as normalised`);

/**
 * Persist what the run learned about companies.
 *
 * This was missing, and it is the reason reusing stored profiles produced a different
 * answer. Company LinkedIn urls are read out of the RAW provider payloads by
 * `companyUrlEntities` — an `Affiliation` does not carry one — and those urls are how the
 * pipeline knows which company pages to fetch. Pages supply headcounts, and headcount
 * drives the size factor, the widest lever in the model.
 *
 * So a run that fetched fewer profiles discovered fewer company urls, fetched fewer pages,
 * learned fewer headcounts, and scored the same people differently: 166 shared companies
 * became 153 and 75 leads became 58. Not because the people were wrong — the store
 * round-trips them exactly — but because everything the run had learned about their
 * EMPLOYERS was thrown away at the end of it.
 *
 * Worth doing on its own terms even without reuse: every run currently re-derives ~1,268
 * headcount estimates from the model and refetches company pages it already resolved once.
 */
const newIds = saveCanonicalIds(db, canonicalIds);
lap(`persisted canonical ids: ${canonicalIds.size} total, ${newIds} new`);
saveEntities(db, [...entityMap.values()]);
const sized = [...entityMap.values()].filter((e) => (e.headcountCurrent ?? null) !== null).length;
lap(`persisted ${entityMap.size} entities, ${sized} with a headcount`);

// ONE index, every identifier form, and it counts its own misses.
//
// Five separate joins broke in this codebase — percent-encoded slugs, renamed vanity urls,
// name-versus-slug entity ids, numeric company urls, and opaque urns on engagement records —
// each at a call site that hand-rolled its own matching, and each producing a confident wrong
// answer. See src/person-index.ts. The second half matters as much as the first: a miss is
// counted and reported, so a broken join stops looking like missing data.
const index = new PersonIndex<Person>();
for (const p of targets) index.add(p, p);
for (const [from, to] of requestedSlugMap(targetRaw)) index.addAlias(from, to);
const names: NameLookup = new Map<string, string>();
for (const p of [...internal, ...targets, ...fundIntermediates]) names.set(p.id, p.name);

interface Hit { row: TargetRow; target: Person; score: number; championId: string; rendered: string; path: Path }
const hits: Hit[] = [];

/**
 * Why each target ended where it did.
 *
 * "No path above the floor" hides two completely different situations, and conflating them
 * hides the only number that matters for what to do next. A target with ZERO shared
 * entities needs a BRIDGE — that is what stage 2 buys. A target that shared something and
 * scored 0.08 needs no more fetching at all; it is a scoring or threshold question.
 * Reporting one figure for both would make the stage 2 decision unmeasurable.
 */
const accounting = {
  unmatched: [] as string[],   // fetched but could not be tied back to the CSV row
  noOverlap: [] as string[],   // no shared entity with anyone on our side
  belowFloor: [] as { url: string; best: number }[],
  reachable: 0,
};
let scored = 0;
/** Diagnostic: the people exactly as scoring will see them. */
const dumpPeople = arg('dump-people');
if (dumpPeople !== undefined) {
  const rows = [...internal, ...targets, ...fundIntermediates]
    .map((p) => {
      const affs = [...p.affiliations]
        .map((a) => `${a.entityId}@${a.sizeEst ?? ''}`)
        .sort()
        .join(',');
      return `${p.id}\t${p.affiliations.length}\t${affs}`;
    })
    .sort();
  writeFileSync(dumpPeople, `${rows.join('\n')}\n`);
  lap(`dumped ${rows.length} people to ${dumpPeople}`);
}

/** Diagnostic: the entity map exactly as scoring will see it. */
const dumpEntities = arg('dump-entities');
if (dumpEntities !== undefined) {
  const rows = [...entityMap.values()]
    .map((e) => `${e.id}\t${e.headcountCurrent ?? ''}\t${e.kind}`)
    .sort();
  writeFileSync(dumpEntities, `${rows.join('\n')}\n`);
  lap(`dumped ${rows.length} entities to ${dumpEntities}`);
}

phase('scoring');

for (const row of sample) {
  const target = index.find(row.linkedinUrl);
  if (target === undefined) { accounting.unmatched.push(row.linkedinUrl); continue; }
  scored += 1;

  // One hop: no intermediates, so every path is a single edge from one of our people.
  const paths = findBestPaths({
    internal, intermediates: fundIntermediates, target, cfg, now,
    // Two hops only when fund staff are in play, since reaching one costs our investor's
    // introduction first. Without them this is strictly direct.
    maxHops: fundIntermediates.length > 0 ? 2 : 1,
  });
  if (paths.length === 0) { accounting.noOverlap.push(row.linkedinUrl); continue; }

  const ranked = rankPaths(paths, {
    floor: app.displayFloor, limit: app.defaultLimit,
    suppress: new Map(), maxPerChampion: cfg.maxPathsPerChampion,
  });
  if (ranked.shown.length === 0) {
    accounting.belowFloor.push({ url: row.linkedinUrl, best: paths[0]?.score ?? 0 });
    continue;
  }
  accounting.reachable += 1;
  // The real moment this path was found, at the point in the scan it was actually reached.
  // Scan order, not score order — the pipeline has no idea which leads are good until later.
  if (timing.foundAt[target.id] === undefined) timing.foundAt[target.id] = since();

  for (const p of ranked.shown) {
    const champion = p.edges[0]?.fromPersonId;
    if (champion === undefined) continue;
    hits.push({
      row, target, score: p.score, championId: champion,
      rendered: renderPath(p, names), path: p,
    });
  }
}

const near = accounting.belowFloor.filter((b) => b.best >= app.displayFloor / 2).length;
lap(`scored ${scored} of ${sample.length} sampled (${accounting.unmatched.length} unmatched, ${targetNorm.skipped} provider failures)`);
// An unmatched row is a target we PAID to fetch and then failed to tie back to its CSV
// entry, so it is silently absent from every count that follows. Naming a few makes the
// cause diagnosable instead of a mystery number.
for (const line of index.report('target join')) lap(`  ${line}`);
for (const u of accounting.unmatched.slice(0, 6)) lap(`    unmatched: ${u}`);
lap(`  reachable above floor : ${accounting.reachable}`);
lap(`  shared something, but below the ${app.displayFloor} floor : ${accounting.belowFloor.length} (${near} of them at least half the floor)`);
lap(`  no shared entity with anyone on our side : ${accounting.noOverlap.length}  <- only a BRIDGE reaches these`);

// ---- output ----
mkdirSync(outDir, { recursive: true });

const byTarget = new Map<string, Hit[]>();
for (const h of hits) {
  const list = byTarget.get(h.row.linkedinUrl);
  if (list === undefined) byTarget.set(h.row.linkedinUrl, [h]);
  else list.push(h);
}

const perTarget: string[] = [
  `# Warm paths — ${new Set(hits.map((h) => h.row.linkedinUrl)).size} of ${scored} targets reachable`,
  '',
  `Sample: ${sample.length} targets across ${companies.size} companies (seed ${seed}). One hop only.`,
  '',
];
for (const [, list] of [...byTarget.entries()].sort(
  (a, b) => (b[1][0]?.score ?? 0) - (a[1][0]?.score ?? 0),
)) {
  const first = list[0]!;
  perTarget.push(`## ${first.row.name} — ${first.row.jobTitle} @ ${first.row.company}`);
  perTarget.push(`${first.row.linkedinUrl}`);
  perTarget.push('');
  for (const h of list.sort((a, b) => b.score - a.score)) {
    perTarget.push(`- **${h.score.toFixed(2)}** via ${names.get(h.championId) ?? h.championId}`);
    for (const line of h.rendered.split('\n')) perTarget.push(`    ${line}`);
  }
  perTarget.push('');
}
writeFileSync(join(outDir, 'by-target.md'), perTarget.join('\n'));

const byChampion = new Map<string, Hit[]>();
for (const h of hits) {
  const list = byChampion.get(h.championId);
  if (list === undefined) byChampion.set(h.championId, [h]);
  else list.push(h);
}
const perChampion: string[] = ['# Who can open what', ''];
for (const [id, list] of [...byChampion.entries()].sort((a, b) => b[1].length - a[1].length)) {
  perChampion.push(`## ${names.get(id) ?? id} — ${list.length} reachable`);
  for (const h of list.sort((a, b) => b.score - a.score)) {
    perChampion.push(`- ${h.score.toFixed(2)}  ${h.row.name} (${h.row.jobTitle} @ ${h.row.company})`);
  }
  perChampion.push('');
}
writeFileSync(join(outDir, 'by-champion.md'), perChampion.join('\n'));

// A machine-readable form, for deciding stage 2 against numbers rather than estimates.
/**
 * The full lead export: one row per reachable target, every hop and every factor.
 *
 * Written from the scored `Path` rather than by re-parsing the rendered markdown, so the
 * numbers are the ones scoring actually used — the same `sizeEst` that fed the size bucket,
 * not a value recovered from prose.
 *
 * `flags` carries the failure patterns that produced every bad top-ranked lead in this
 * project's history: an unsized entity, a guessed-tiny one, no real overlap, or a shared
 * employer so large the match means nothing. A blank flags column is the claim worth trusting.
 */
const urlById = new Map<string, string>();
const roleById = new Map<string, string>();
for (const p of [...internal, ...targets, ...fundIntermediates]) {
  const u = p.linkedinUrlRaw ?? (p.linkedinSlug === null ? null : `https://www.linkedin.com/in/${p.linkedinSlug}`);
  if (u !== null) urlById.set(p.id, u);
  const cur = p.affiliations.find((a) => a.entityKind === 'company' && a.interval.end.kind === 'current');
  if (cur !== undefined) roleById.set(p.id, `${cur.roleRaw} @ ${cur.entityNameRaw}`);
}
const band = (n: number): string => bandFor(n, app.bands);

interface HopCols {
  entity: string; kind: string; size: string; basis: string;
  months: string; fromRole: string; toRole: string; note: string;
}
const hopCols = (e: Edge | undefined): HopCols => {
  const blank: HopCols = { entity: '', kind: '', size: '', basis: '', months: '', fromRole: '', toRole: '', note: '' };
  if (e === undefined) return blank;
  const ev = e.evidence;
  if (ev.kind === 'entity') {
    return {
      entity: ev.entityName, kind: ev.entityKind,
      size: ev.sizeEst === null ? 'unknown' : String(ev.sizeEst),
      basis: ev.sizeBasis ?? '',
      months: ev.months > 0 ? String(ev.months) : `no overlap, ${ev.gapMonths}mo apart`,
      fromRole: ev.fromRole, toRole: ev.toRole, note: '',
    };
  }
  if (ev.kind === 'colleague') {
    return { ...blank, entity: ev.entityName, kind: 'colleague', fromRole: ev.fromRole, toRole: ev.toRole };
  }
  if (ev.kind === 'artifact') {
    return { ...blank, entity: ev.entityName, kind: `artifact:${ev.artifactKind}`, note: 'proof-grade, bypasses size' };
  }
  return { ...blank, kind: ev.kind };
};

const flagsFor = (h: Hit): string => {
  const out: string[] = [];
  for (const e of h.path.edges) {
    const ev = e.evidence;
    if (ev.kind !== 'entity') continue;
    if (ev.sizeEst === null) out.push('size unknown');
    else if (ev.sizeEst >= 20000) out.push(`huge shared entity (${ev.sizeEst})`);
    else if (ev.sizeEst <= 60 && ev.sizeBasis === 'kind_prior') out.push(`guessed tiny entity (${ev.sizeEst})`);
    // Two months, not six. An earlier threshold of six contradicted the duration curve
    // itself: `[entity.duration]` scores a 6-month overlap at 0.95 — near-neutral — because
    // half a year of standups makes two people colleagues. Flagging what the scorer treats as
    // fine sent a good lead (3 months in a 170-person EY unit) to the suspect pile. Two
    // months is where the curve still discounts (0.55), and where the value is usually a
    // year-only measurement artifact rather than a real short stint.
    if (ev.months === 0) out.push('never overlapped');
    else if (ev.months <= 2) out.push(`very short overlap (${ev.months}mo)`);
    if (ev.intervalConfidence < 0.6) out.push('low-confidence dates');
  }
  return [...new Set(out)].join('; ');
};

const cell = (s: string): string => `"${String(s).replace(/"/g, '""')}"`;
const header = [
  'rank', 'score', 'band', 'hops',
  'champion', 'champion_url', 'champion_current_role',
  'bridge', 'bridge_url', 'bridge_current_role',
  'target', 'target_title', 'target_company', 'target_company_headcount', 'target_url',
  'hop1_shared_entity', 'hop1_kind', 'hop1_size', 'hop1_size_basis', 'hop1_overlap', 'hop1_champion_role', 'hop1_other_role',
  'hop2_shared_entity', 'hop2_kind', 'hop2_size', 'hop2_size_basis', 'hop2_overlap', 'hop2_bridge_role', 'hop2_target_role',
  'flags', 'full_evidence',
];
const csvOut = [header.join(',')];
const bestPerTarget = new Map<string, Hit>();
for (const h of hits) {
  const prev = bestPerTarget.get(h.row.linkedinUrl);
  if (prev === undefined || h.score > prev.score) bestPerTarget.set(h.row.linkedinUrl, h);
}
let rank = 0;
for (const h of [...bestPerTarget.values()].sort((a, b) => b.score - a.score)) {
  rank += 1;
  const hops = h.path.edges.length;
  const bridgeId = hops > 1 ? h.path.edges[0]?.toPersonId ?? null : null;
  const a = hopCols(h.path.edges[0]);
  const b = hopCols(h.path.edges[1]);
  csvOut.push([
    String(rank), h.score.toFixed(4), cell(band(h.score)), String(hops),
    cell(names.get(h.championId) ?? ''), cell(urlById.get(h.championId) ?? ''), cell(roleById.get(h.championId) ?? ''),
    cell(bridgeId === null ? '' : names.get(bridgeId) ?? ''),
    cell(bridgeId === null ? '' : urlById.get(bridgeId) ?? ''),
    cell(bridgeId === null ? '' : roleById.get(bridgeId) ?? ''),
    cell(h.row.name), cell(h.row.jobTitle), cell(h.row.company), String(h.row.headcount ?? ''), cell(h.row.linkedinUrl),
    cell(a.entity), cell(a.kind), cell(a.size), cell(a.basis), cell(a.months), cell(a.fromRole), cell(a.toRole),
    cell(b.entity), cell(b.kind), cell(b.size), cell(b.basis), cell(b.months), cell(b.fromRole), cell(b.toRole),
    cell(flagsFor(h)), cell(h.rendered.replace(/\s*\n\s*/g, ' | ')),
  ].join(','));
}
writeFileSync(join(outDir, 'paths.csv'), csvOut.join('\n'));

phase('complete');
timing.finishedAt = new Date().toISOString();
timing.durationMs = since();
writeFileSync(join(outDir, 'run-timing.json'), `${JSON.stringify(timing, null, 2)}\n`);
lap(`recorded ${Object.keys(timing.foundAt).length} find time(s) over ${(timing.durationMs / 1000).toFixed(1)}s`);

/**
 * Log every path to the predictions table.
 *
 * This was missing, and the omission was expensive in a way that only showed up much
 * later. `lookup` has logged predictions since the store was built; the batch driver never
 * did — so the largest run to date, 4,405 targets and 75 paths, wrote a CSV and threw away
 * every Edge. The prediction table exists precisely so a prediction can be joined against
 * an outcome once outcomes exist, and the run that most needed grading left 19 rows in the
 * log, all of them from single-target CLI lookups.
 *
 * A CSV is not a substitute. It flattens each hop into columns and drops `factors`
 * entirely, so a logged row can be re-examined against a changed model and a CSV row
 * cannot.
 */
{
  const createdAt = new Date().toISOString();
  let logged = 0;
  for (const h of bestPerTarget.values()) {
    const cur = h.target.affiliations.find(
      (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
    );
    for (const row of predictionRowsFor([h.path], {
      createdAt,
      configVersion: cfg.version,
      targetPersonId: h.target.id,
      targetEntityId: cur?.entityId ?? '',
    })) {
      logPrediction(db, row);
      logged += 1;
    }
  }
  lap(`logged ${logged} prediction(s) at config version ${cfg.version}`);
}

// The targets that only a BRIDGE can reach, as stage 2's input. Written as a CSV rather
// than a count because stage 2 has to act on them one by one, and because it lets the
// stage 2 cost be computed from the real list instead of estimated.
const rowByUrl = new Map(sample.map((r) => [r.linkedinUrl, r] as const));
const unreach = ['target_name,target_title,target_company,target_domain,target_headcount,target_url'];
for (const url of accounting.noOverlap) {
  const r = rowByUrl.get(url);
  if (r === undefined) continue;
  const cell = (x: string): string => `"${x.replace(/"/g, '""')}"`;
  unreach.push([
    cell(r.name), cell(r.jobTitle), cell(r.company), cell(r.domain ?? ''),
    String(r.headcount ?? ''), cell(r.linkedinUrl),
  ].join(','));
}
writeFileSync(join(outDir, 'unreachable.csv'), unreach.join('\n'));

lap(`wrote ${outDir}/by-target.md, ${outDir}/by-champion.md, ${outDir}/paths.csv, ${outDir}/unreachable.csv`);
console.log(`\n${hits.length} path(s) above the display floor of ${app.displayFloor}.`);

/**
 * Stage 2, in the same command.
 *
 * Stage 1 can only reach a target our own side already shares history with. The rest — 999
 * of 4,426 on the real run — need a third person who knows someone here and sits close to the
 * target. That list was being written to unreachable.csv and then never acted on, so those
 * people stayed unreachable no matter how many times the batch was re-run.
 *
 * Invoked as a child process rather than merged in. Stage 2 is a complete, working program
 * with its own clients, discovery, sizing and rendering; folding 350 lines of it into this
 * file would mean two copies of the same logic, and today has already produced two path
 * builders and two band definitions that drifted apart. One implementation, composed.
 *
 * It gates its own spending — Apollo discovery is free, so it knows the exact scrape cost
 * before paying it and stops rather than proceeds when that exceeds the cap.
 */
if (skipStage2) {
  lap('stage 2 skipped (--no-stage2)');
} else if (accounting.noOverlap.length === 0) {
  lap('stage 2 not needed — every target shared something with our side');
} else {
  const stage2Out = join(outDir, 'stage2');
  lap(`\n--- stage 2: ${accounting.noOverlap.length} target(s) only a bridge can reach ---`);
  const r = spawnSync(process.execPath, [
    ...process.execArgv,
    fileURLToPath(new URL('run-stage2.ts', import.meta.url)),
    '--targets', join(outDir, 'unreachable.csv'),
    '--db', dbPath,
    '--out', stage2Out,
    '--max-spend', stage2MaxSpend,
  ], { stdio: 'inherit', env: process.env });

  if (r.status === 2) {
    lap('stage 2 stopped at its spend cap — raise --stage2-max-spend to proceed');
  } else if (r.status !== 0) {
    // Stage 1's results are already written and valid; a stage-2 failure must not discard them.
    lap(`stage 2 exited ${r.status ?? 'on a signal'} — stage 1 output above is unaffected`);
  } else {
    lap(`stage 2 done — see ${stage2Out}/bridges.md`);
  }
}
