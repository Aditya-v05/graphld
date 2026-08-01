/**
 * Batch warm paths: one indexed roster → many targets from a CSV.
 *
 * Stage 1 of docs/superpowers/specs/2026-08-01-batch-warm-paths-design.md — direct,
 * one-hop paths only. See that spec for why `lookup` run 500 times is the wrong shape
 * (40,000 profile scrapes, ~$160, ~11 hours, spent building the weakest edge in the
 * system) and for what stage 2 adds.
 *
 * Usage:
 *   npx tsx scripts/run-batch.ts --csv <file> --db <index.db> [--sample 500] [--seed 1]
 *                                [--out <dir>] [--concurrency 10] [--batch 25]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entity, Person } from '../src/types.js';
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
import { estimateHeadcounts } from '../src/normalize/llm-size.js';
import { demoteFalseInvestorCohorts, scaleCohortSizes } from '../src/normalize/cohorts.js';
import { findBestPaths } from '../src/path/search.js';
import { fetchBudget, gateExpansion, investorFundCandidates } from './../src/pipeline/expand.js';
import { rankPaths } from '../src/path/rank.js';
import { renderPath, type NameLookup } from '../src/path/render.js';
import { loadEntities, loadPeople } from '../src/store/people.js';
import { openDb } from '../src/store/db.js';
import { loadAliases, normalizeEntityName, parentOf } from '../src/entities.js';
import { loadAppConfig, requireEnv } from '../src/config.js';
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

const t0 = Date.now();
const lap = (msg: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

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
const db = openDb(dbPath);
const internalRaw = loadPeople(db, 'internal');
if (internalRaw.length === 0) {
  throw new Error(`no internal people in ${dbPath} — run \`graphld index --me <profile> --db ${dbPath}\` first`);
}
const storedEntities = loadEntities(db);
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
const batches = chunk(sample.map((r) => r.linkedinUrl), batchSize);
lap(`fetching ${sample.length} profiles in ${batches.length} batches, ${concurrency} at a time`);
let done = 0;
const rawBatches = await mapLimit(batches, concurrency, async (urls) => {
  const out = await harvest.profiles(urls).catch((e: unknown) => {
    lap(`  batch failed (${String(e)}) — continuing without it`);
    return [] as unknown[];
  });
  done += 1;
  if (done % 5 === 0 || done === batches.length) lap(`  ${done}/${batches.length} batches`);
  return out;
});
const targetRaw = rawBatches.flat();
lap(`fetched ${targetRaw.length} profile records`);

const targetNorm = await normalizeHarvestProfiles(targetRaw, {
  side: 'external', aliases, llm, fetchedAt,
});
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

const canonicalIds = new Map<string, string>();
if (sharedUrls.length > 0) {
  lap(`resolving ${sharedUrls.length} company page(s) shared by both sides`);
  const pageBatches = chunk([...new Set(sharedUrls)].sort(), 10);
  const pages = (await mapLimit(pageBatches, concurrency, (urls) =>
    harvest.companyDetails(urls).catch(() => [] as unknown[]))).flat();
  const fromPages = companyEntities(pages, aliases);
  for (const [from, to] of companyCanonicalIds(pages, aliases)) canonicalIds.set(from, to);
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
// Runs AFTER fund expansion, because the fund people bring their own employers with them and
// those employers need sizing too.
//
// Two jobs. The first is the obvious one: a company appearing on both sides with no headcount
// falls back to a prior, and a prior is a guess. The second is subtler and was found the hard
// way — an employer hosting a bare-"Partner" investor cohort needs a size so that
// `demoteFalseInvestorCohorts` can tell a fund from a consultancy. Oliver Wyman sat between
// two fund people rather than between our side and a target, so its page was never fetched,
// the demotion could not fire, and two of its partners held the top score at 0.85.
//
// `estimateHeadcounts` accepts an answer only if it makes a company LARGER than the unknown
// prior assumes, which is exactly the direction that triggers a demotion. A hallucination here
// can only remove a fabricated cohort or lower a score, never invent one.
{
  const targetIds = new Set(targetNorm.people.flatMap((p) => p.affiliations.map((a) => a.entityId)));
  const needSize = new Map<string, string>();  // entity id -> name to ask about

  for (const p of internalRaw) {
    for (const a of p.affiliations) {
      if (a.entityKind !== 'company' || !targetIds.has(a.entityId)) continue;
      if ((entityMap.get(a.entityId)?.headcountCurrent ?? null) !== null) continue;
      needSize.set(a.entityId, a.entityNameRaw);
    }
  }

  // Employers hosting an "Investors and Board" cohort, from every side — that is where the
  // fund-or-consultancy question gets decided.
  for (const p of [...internalRaw, ...targetNorm.people, ...fundPeople]) {
    for (const a of p.affiliations) {
      if (a.entityKind !== 'company_cohort' || !/investors and board/i.test(a.entityId)) continue;
      const parentId = parentOf(a.entityId);
      if (parentId === null) continue;
      const e = entityMap.get(parentId);
      if ((e?.headcountCurrent ?? null) !== null || (e?.industries ?? undefined) !== undefined) continue;
      // The cohort's own name carries the company: "Oliver Wyman Investors and Board".
      needSize.set(parentId, a.entityNameRaw.replace(/\s*Investors and Board\s*$/i, '').trim());
    }
  }

  if (needSize.size > 0) {
    lap(`asking the model for ${needSize.size} headcount(s) no page could supply`);
    const est = await estimateHeadcounts(llm, [...needSize.values()]);
    let applied = 0;
    for (const [id, name] of needSize) {
      const e = est.get(name.trim());
      if (e === undefined) continue;
      const existing = entityMap.get(id);
      entityMap.set(id, existing === undefined
        ? { id, kind: 'company', name, domain: null, headcountCurrent: e.headcount, parentEntityId: null, aliases: [] }
        : { ...existing, headcountCurrent: e.headcount });
      applied += 1;
    }
    lap(`  applied ${applied}, declined or rejected by the gate ${needSize.size - applied}`);
  }
}

const correct = (people: Person[]): Person[] =>
  scaleCohortSizes(demoteFalseInvestorCohorts(people, entityMap), entityMap, cfg.entity.size.cohortShare);

// ---- score ----
const internal = estimateSizes(
  correct(canonicalizeCompanyIds(internalRaw, canonicalIds)), entityMap, now, cfg.entity.functionShare,
);
const targets = estimateSizes(
  correct(canonicalizeCompanyIds(targetNorm.people, canonicalIds)), entityMap, now, cfg.entity.functionShare,
);

const fundIntermediates = fundPeople.length === 0 ? [] : estimateSizes(
  correct(canonicalizeCompanyIds(fundPeople, canonicalIds)), entityMap, now, cfg.entity.functionShare,
);
if (fundIntermediates.length > 0) lap(`scoring with ${fundIntermediates.length} fund intermediate(s)`);

const bySlug = new Map(targets.map((p) => [p.linkedinSlug, p] as const));
const names: NameLookup = new Map<string, string>();
for (const p of [...internal, ...targets, ...fundIntermediates]) names.set(p.id, p.name);

interface Hit { row: TargetRow; target: Person; score: number; championId: string; rendered: string }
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

for (const row of sample) {
  const slug = row.linkedinUrl.toLowerCase().replace(/\/+$/, '').split('/').pop() ?? '';
  const target = bySlug.get(slug) ?? targets.find((p) => p.linkedinUrlRaw === row.linkedinUrl);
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

  for (const p of ranked.shown) {
    const champion = p.edges[0]?.fromPersonId;
    if (champion === undefined) continue;
    hits.push({
      row, target, score: p.score, championId: champion,
      rendered: renderPath(p, names),
    });
  }
}

const near = accounting.belowFloor.filter((b) => b.best >= app.displayFloor / 2).length;
lap(`scored ${scored} of ${sample.length} sampled (${accounting.unmatched.length} unmatched, ${targetNorm.skipped} provider failures)`);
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
const csvOut = ['score,champion,target_name,target_title,target_company,target_headcount,target_url'];
for (const h of hits.sort((a, b) => b.score - a.score)) {
  const cell = (s: string): string => `"${s.replace(/"/g, '""')}"`;
  csvOut.push([
    h.score.toFixed(4), cell(names.get(h.championId) ?? h.championId), cell(h.row.name),
    cell(h.row.jobTitle), cell(h.row.company), String(h.row.headcount ?? ''), cell(h.row.linkedinUrl),
  ].join(','));
}
writeFileSync(join(outDir, 'paths.csv'), csvOut.join('\n'));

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
