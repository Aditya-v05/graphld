/**
 * Batch stress: ONE input person, many targets — the real shape of the product.
 *
 * The input person is only a company selector. Champions come from their
 * company's roster, not from them, which is why two different Huntd employees as
 * input give identical results. That follows from the design decision that
 * internal contact cost is ~zero: if any colleague can be asked, there is no
 * reason to weight champions by closeness to the requester.
 *
 * The invariant this exists to check is BATCH ISOLATION. Targets share the
 * our-side roster, the company map and the entity map, so a leak between them
 * would be invisible in any single run and would corrupt every prospect list.
 * Each target is therefore scored twice — alone, and inside the batch — and the
 * two must agree to the last digit.
 *
 * Tier 1 only, deliberately: escalating a 35,000-person company's roster would
 * dominate the cost and tests nothing about batching.
 *
 *   npx tsx scripts/stress-batch.ts
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { loadAliases } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { companyEntities } from '../src/normalize/company.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { buildPaths } from '../src/path/build.js';
import { rankPaths } from '../src/path/rank.js';
import { canonicalSlug } from '../src/identity.js';
import { parentOf } from '../src/entities.js';
import type { Entity, Person } from '../src/types.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 3000, maxPolls: 200 });
const llm = new LlmClient({
  deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const now = { year: 2026, month: 7 };
const fetchedAt = '2026-07-31T00:00:00.000Z';

const INPUT = 'https://www.linkedin.com/in/tanush-shivanand-820533365/';
const OUR_COMPANY = 'https://www.linkedin.com/company/huntd/';

/**
 * A prospect list mixing cases that should path (shared employer, shared school,
 * shared project) with ones that should not, so both directions are measured.
 */
const TARGETS = [
  'https://www.linkedin.com/in/arnav-bathla-6b49ab194/',
  'https://www.linkedin.com/in/exavierselvaraj/',
  'https://www.linkedin.com/in/kanishq-sunil/',
  'https://www.linkedin.com/in/rakeshmn/',
  'https://www.linkedin.com/in/thervivek/',
  'https://www.linkedin.com/in/daawood/',
  'https://www.linkedin.com/in/anishls/',
  'https://www.linkedin.com/in/jaswanth-sridharan/',
  'https://www.linkedin.com/in/anirudh-s-1610/',
  'https://www.linkedin.com/in/sid200026/',
  'https://www.linkedin.com/in/sam-blond-791026b/',
  'https://www.linkedin.com/in/camilla-matias-06345a105/',
  'https://www.linkedin.com/in/davidtansf/',
  'https://www.linkedin.com/in/giberstein/',
];

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function companyUrlsIn(raws: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of raws) {
    const o = rec(raw);
    for (const src of ['experience', 'currentPosition'] as const) {
      for (const e of arr(o[src])) {
        const u = rec(e)['companyLinkedinUrl'];
        if (typeof u === 'string' && u.trim() !== '') out.add(u.trim());
      }
    }
  }
  return [...out];
}

// ------------------------------------------------------------- fetch once
lap(`scraping 1 input + ${TARGETS.length} targets in one actor run`);
const profilesRaw = await harvest.profiles([INPUT, ...TARGETS]);
lap(`got ${profilesRaw.length} profiles`);

const ourRosterRaw = await harvest.companyEmployees(OUR_COMPANY, app.pruning.smallCompanyMax);
lap(`our roster: ${ourRosterRaw.length} raw`);

// Every company touched by either side, resolved in one bulk call.
const allCompanyUrls = [...new Set([OUR_COMPANY, ...companyUrlsIn(profilesRaw), ...companyUrlsIn(ourRosterRaw)])];
lap(`resolving ${allCompanyUrls.length} company pages in one bulk call`);
const companiesRaw = await harvest.companyDetails(allCompanyUrls);
const companyMap = companyEntities(companiesRaw, aliases);
lap(`resolved ${companiesRaw.length}/${allCompanyUrls.length} company pages`);

const { people: ourPeople } = await normalizeHarvestProfiles(ourRosterRaw, { side: 'internal', aliases, llm, fetchedAt });
const { people: targetPeople } = await normalizeHarvestProfiles(profilesRaw, { side: 'external', aliases, llm, fetchedAt });
const bySlug = new Map(targetPeople.filter((p) => p.linkedinSlug !== null).map((p) => [p.linkedinSlug!, p]));
lap(`our side ${ourPeople.length} people, ${bySlug.size} targets normalized`);

// ------------------------------------------------------------- solve

interface Res {
  slug: string;
  name: string;
  company: string;
  shown: number;
  champions: number;
  top: number | null;
  topChampion: string | null;
  candidates: number;
  paths: ReturnType<typeof buildPaths>;
  result: ReturnType<typeof rankPaths>;
  internal: Person[];
  target: Person;
}

function solve(slug: string): Res | null {
  const target = bySlug.get(slug);
  if (!target) return null;
  const aff = target.affiliations.find((a) => a.entityKind === 'company' && a.interval.end.kind === 'current');
  if (!aff) return null;

  const entityMap = new Map<string, Entity>(companyMap);
  const entity = entityMap.get(aff.entityId) ?? {
    id: aff.entityId, kind: 'company' as const, name: aff.entityNameRaw,
    domain: null, headcountCurrent: null, parentEntityId: null, aliases: [],
  };
  entityMap.set(entity.id, entity);

  const internal = estimateSizes(ourPeople, entityMap, now, cfg.entity.functionShare);
  const externals = estimateSizes([target], entityMap, now, cfg.entity.functionShare);
  const paths = buildPaths({
    internal, target: externals[0]!, targetColleagues: [], entity,
    now, ttlDays: app.ttlDays, cfg,
  });
  const result = rankPaths(paths, {
    floor: app.displayFloor, suppress: new Map(), maxPerChampion: cfg.maxPathsPerChampion,
  });
  const top = result.shown[0];
  const nameOf = (id: string): string => internal.find((p) => p.id === id)?.name ?? id;
  return {
    slug, name: target.name, company: entity.name,
    shown: result.shown.length, champions: result.championCount,
    top: top ? top.score : null,
    topChampion: top ? nameOf(top.edges[0]!.fromPersonId) : null,
    candidates: paths.length, paths, result, internal, target: externals[0]!,
  };
}

// ------------------------------------------------------------- invariants

const failures: string[] = [];
let nChecks = 0;
function check(scope: string, label: string, ok: boolean, detail = ''): void {
  nChecks += 1;
  if (!ok) failures.push(`✗ ${scope}: ${label}${detail ? ` — ${detail}` : ''}`);
}

function verify(r: Res): void {
  const s = r.slug;
  check(s, 'scores finite and in (0,1]',
    r.paths.every((p) => Number.isFinite(p.score) && p.score > 0 && p.score <= 1));
  check(s, 'shown at or above floor', r.result.shown.every((p) => p.score >= app.displayFloor));
  check(s, 'shown sorted descending',
    r.result.shown.every((p, i, a) => i === 0 || a[i - 1]!.score >= p.score));
  check(s, 'score never exceeds weakest edge',
    r.paths.every((p) => p.edges.every((e) => p.score <= e.probability + 1e-9)));
  check(s, 'no path repeats a person',
    r.paths.every((p) => {
      const ids = [p.edges[0]!.fromPersonId, ...p.edges.map((e) => e.toPersonId)];
      return new Set(ids).size === ids.length;
    }));
  check(s, 'every path ends at the target',
    r.paths.every((p) => p.edges[p.edges.length - 1]!.toPersonId === r.target.id));
  check(s, 'target is never its own champion',
    r.paths.every((p) => p.edges[0]!.fromPersonId !== r.target.id));

  const per = new Map<string, number>();
  for (const p of r.result.shown) {
    const c = p.edges[0]!.fromPersonId;
    per.set(c, (per.get(c) ?? 0) + 1);
  }
  check(s, `champion cap (${cfg.maxPathsPerChampion})`,
    [...per.values()].every((n) => n <= cfg.maxPathsPerChampion));
  check(s, 'championCount matches distinct champions', r.result.championCount === per.size);

  const affs = [...r.internal, r.target].flatMap((p) => p.affiliations);
  check(s, 'sizeEst null or positive int',
    affs.every((a) => a.sizeEst === null || (Number.isInteger(a.sizeEst) && a.sizeEst > 0)));

  const sizeById = new Map<string, number>();
  for (const a of affs) if (a.sizeEst !== null) sizeById.set(a.entityId, Math.max(sizeById.get(a.entityId) ?? 0, a.sizeEst));
  check(s, 'function slice never exceeds its company',
    affs.every((a) => {
      if (a.entityKind !== 'company_function' || a.sizeEst === null) return true;
      const par = parentOf(a.entityId);
      const ps = par === null ? null : sizeById.get(par) ?? null;
      return ps === null || a.sizeEst <= ps;
    }));

  // A batch label fixes the window, so a batch edge must never be penalised for
  // a vague or zero-length overlap.
  const batchEdges = r.paths.flatMap((p) => p.edges).filter(
    (e) => e.evidence.kind === 'entity' && e.evidence.entityKind === 'accelerator_batch',
  );
  check(s, 'accelerator_batch edges are not duration-penalised',
    batchEdges.every((e) => e.factors.duration === 1 && e.factors.intervalConfidence === 1),
    batchEdges.filter((e) => e.factors.duration !== 1).map((e) => String(e.factors.duration)).join(', '));
}

// ------------------------------------------------------------- run

const slugs = TARGETS.map((u) => canonicalSlug(u)).filter((s): s is string => s !== null);

// Pass A: each target alone.
const alone = new Map<string, Res>();
for (const s of slugs) {
  const r = solve(s);
  if (r) alone.set(s, r);
}
// Pass B: the whole batch, in order, then again reversed.
const batch = new Map<string, Res>();
for (const s of slugs) {
  const r = solve(s);
  if (r) batch.set(s, r);
}
const reversed = new Map<string, Res>();
for (const s of [...slugs].reverse()) {
  const r = solve(s);
  if (r) reversed.set(s, r);
}

const sig = (r: Res): string =>
  r.result.shown.map((p) => `${p.edges[0]!.fromPersonId}:${p.score.toFixed(12)}`).join('|');

console.log('\n' + '='.repeat(92));
console.log('one input person (Tanush @ Huntd) → 14 targets, tier 1');
console.log('='.repeat(92));
console.log('score  champs  cand  target                          company                  top champion');
console.log('-'.repeat(92));

const rows = [...alone.values()].sort((a, b) => (b.top ?? -1) - (a.top ?? -1));
for (const r of rows) {
  verify(r);
  const b = batch.get(r.slug);
  const v = reversed.get(r.slug);
  if (b) check(r.slug, 'batch isolation: same result inside a batch', sig(r) === sig(b));
  if (v) check(r.slug, 'batch isolation: order-independent', sig(r) === sig(v));
  console.log(
    `${(r.top === null ? '  —  ' : r.top.toFixed(3)).padStart(5)}  ` +
      `${String(r.champions).padStart(6)}  ${String(r.candidates).padStart(4)}  ` +
      `${r.name.slice(0, 30).padEnd(30)}  ${r.company.slice(0, 22).padEnd(22)}  ` +
      `${(r.topChampion ?? '—').slice(0, 22)}`,
  );
}

// ------------------------------------------------------------- aggregate

console.log('\n' + '-'.repeat(92));
const withPath = rows.filter((r) => r.shown > 0);
console.log(`coverage: ${withPath.length}/${rows.length} targets have at least one path above the floor`);

const champCounts = new Map<string, number>();
for (const r of withPath) if (r.topChampion) champCounts.set(r.topChampion, (champCounts.get(r.topChampion) ?? 0) + 1);
const ranked = [...champCounts.entries()].sort((a, b) => b[1] - a[1]);
console.log('champion concentration (how often each person is the best route):');
for (const [c, n] of ranked) {
  console.log(`  ${String(n).padStart(2)}/${withPath.length}  ${c}`);
}
if (ranked.length > 0 && withPath.length > 0) {
  const share = ranked[0]![1] / withPath.length;
  console.log(`  top champion carries ${(share * 100).toFixed(0)}% of the list` +
    (share > 0.6 ? ' — concentrated: this is close to "always ask one person"' : ''));
}
const distinctChampions = new Set<string>();
for (const r of withPath) for (const p of r.result.shown) distinctChampions.add(p.edges[0]!.fromPersonId);
console.log(`${distinctChampions.size} of ${ourPeople.length} colleagues appear as a champion somewhere`);

console.log('\n' + '='.repeat(92));
console.log(`${nChecks} invariant checks across ${rows.length} targets`);
if (failures.length === 0) console.log('ALL INVARIANTS HELD');
else { console.log(`${failures.length} FAILURES:\n`); for (const f of failures) console.log(f); }
console.log('='.repeat(92));
lap('done');
