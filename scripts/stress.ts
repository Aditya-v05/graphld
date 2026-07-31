/**
 * Stress harness.
 *
 * Everything is fetched ONCE up front — one profiles() run for every profile, one
 * companyDetails() run for every company, one roster per company — and then the
 * scenarios are composed in memory. That way adding a scenario costs nothing, and
 * the pure pipeline (match, score, path) is exercised hard without paying an actor
 * run per case.
 *
 * Each scenario is checked against invariants rather than eyeballed. A scoring
 * system that silently emits a NaN, a score above 1, a path through the same
 * person twice, or different numbers on identical input is broken in a way no
 * amount of reading output would reliably catch.
 *
 *   npx tsx scripts/stress.ts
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

// ---------------------------------------------------------------- fixtures

const PROFILES = [
  'https://www.linkedin.com/in/tanush-shivanand-820533365/',
  'https://www.linkedin.com/in/ak5123/',
  'https://www.linkedin.com/in/davidtansf/',
  'https://www.linkedin.com/in/arnav-bathla-6b49ab194/',
  'https://www.linkedin.com/in/exavierselvaraj/',
  'https://www.linkedin.com/in/kanishq-sunil/',
  'https://www.linkedin.com/in/sam-blond-791026b/',
  'https://www.linkedin.com/in/camilla-matias-06345a105/',
];

const ROSTERS: Record<string, string> = {
  huntd: 'https://www.linkedin.com/company/huntd/',
  brex: 'https://www.linkedin.com/company/brexhq/',
  layerup: 'https://www.linkedin.com/company/layerupai/',
};

const COMPANY_PAGES = [
  'https://www.linkedin.com/company/huntd/',
  'https://www.linkedin.com/company/brexhq/',
  'https://www.linkedin.com/company/layerupai/',
  'https://www.linkedin.com/company/monaco-gtm/',
  'https://www.linkedin.com/company/ramco-systems/',
  'https://www.linkedin.com/company/servicenow/',
  'https://www.linkedin.com/company/hackerrank/',
];

lap(`fetching ${PROFILES.length} profiles, ${COMPANY_PAGES.length} company pages, ${Object.keys(ROSTERS).length} rosters`);
const [profilesRaw, companiesRaw, ...rosterRaws] = await Promise.all([
  harvest.profiles(PROFILES),
  harvest.companyDetails(COMPANY_PAGES),
  ...Object.values(ROSTERS).map((u) => harvest.companyEmployees(u, app.pruning.smallCompanyMax)),
]);

const companyMap = companyEntities(companiesRaw, aliases);
lap(`companies: ${[...new Set([...companyMap.values()].map((e) => `${e.name}=${e.headcountCurrent ?? '?'}`))].join(', ')}`);

const rosters = new Map<string, Person[]>();
await Promise.all(
  Object.keys(ROSTERS).map(async (key, i) => {
    const { people } = await normalizeHarvestProfiles(rosterRaws[i]!, { side: 'internal', aliases, llm, fetchedAt });
    rosters.set(key, people);
  }),
);
for (const [k, v] of rosters) lap(`roster ${k}: ${v.length} people`);

const { people: soloTargets } = await normalizeHarvestProfiles(profilesRaw, {
  side: 'external', aliases, llm, fetchedAt,
});
const bySlug = new Map(soloTargets.filter((p) => p.linkedinSlug !== null).map((p) => [p.linkedinSlug!, p]));
lap(`targets normalized: ${[...bySlug.keys()].join(', ')}`);

// ---------------------------------------------------------------- runner

interface Outcome {
  name: string;
  result: ReturnType<typeof rankPaths>;
  paths: ReturnType<typeof buildPaths>;
  internal: Person[];
  externals: Person[];
  target: Person;
}

function run(name: string, rosterKey: string, targetSlug: string): Outcome | { name: string; error: string } {
  const roster = rosters.get(rosterKey);
  const target = bySlug.get(targetSlug);
  if (!roster) return { name, error: `no roster ${rosterKey}` };
  if (!target) return { name, error: `no target ${targetSlug}` };

  const aff = target.affiliations.find((a) => a.entityKind === 'company' && a.interval.end.kind === 'current');
  if (!aff) return { name, error: `target ${targetSlug} has no current company` };

  const entityMap = new Map<string, Entity>(companyMap);
  const entity = entityMap.get(aff.entityId) ?? {
    id: aff.entityId, kind: 'company' as const, name: aff.entityNameRaw,
    domain: null, headcountCurrent: null, parentEntityId: null, aliases: [],
  };
  entityMap.set(entity.id, entity);

  const internal = estimateSizes(roster, entityMap, now, cfg.entity.functionShare);
  const externals = estimateSizes([target], entityMap, now, cfg.entity.functionShare);
  const targetSized = externals[0]!;

  const paths = buildPaths({
    internal, target: targetSized, targetColleagues: [], entity,
    now, ttlDays: app.ttlDays, cfg,
  });
  const result = rankPaths(paths, {
    floor: app.displayFloor, suppress: new Map(), maxPerChampion: cfg.maxPathsPerChampion,
  });
  return { name, result, paths, internal, externals, target: targetSized };
}

// ---------------------------------------------------------------- invariants

const failures: string[] = [];
const checks: string[] = [];
function check(scenario: string, label: string, ok: boolean, detail = ''): void {
  checks.push(`${scenario}/${label}`);
  if (!ok) failures.push(`✗ ${scenario}: ${label}${detail ? ` — ${detail}` : ''}`);
}

function verify(o: Outcome): void {
  const s = o.name;
  const all = o.paths;

  check(s, 'every score is a finite number in (0,1]',
    all.every((p) => Number.isFinite(p.score) && p.score > 0 && p.score <= 1),
    all.filter((p) => !(Number.isFinite(p.score) && p.score > 0 && p.score <= 1))
      .map((p) => String(p.score)).slice(0, 3).join(', '));

  check(s, 'shown are all at or above the display floor',
    o.result.shown.every((p) => p.score >= app.displayFloor),
    o.result.shown.filter((p) => p.score < app.displayFloor).map((p) => p.score.toFixed(4)).join(', '));

  check(s, 'shown are sorted descending',
    o.result.shown.every((p, i, arr) => i === 0 || arr[i - 1]!.score >= p.score));

  // Path score is a product of edge probabilities, so it cannot exceed any one
  // of them. A violation means the composition is wrong, not merely miscalibrated.
  check(s, 'path score never exceeds its weakest edge',
    all.every((p) => p.edges.every((e) => p.score <= e.probability + 1e-9)),
    all.find((p) => p.edges.some((e) => p.score > e.probability + 1e-9))?.score.toFixed(4) ?? '');

  check(s, 'every edge probability is finite and in (0,1]',
    all.every((p) => p.edges.every((e) => Number.isFinite(e.probability) && e.probability > 0 && e.probability <= 1)));

  check(s, 'no path visits the same person twice',
    all.every((p) => {
      const ids = [p.edges[0]!.fromPersonId, ...p.edges.map((e) => e.toPersonId)];
      return new Set(ids).size === ids.length;
    }));

  check(s, 'the target is never their own champion',
    all.every((p) => p.edges[0]!.fromPersonId !== o.target.id));

  check(s, 'every path terminates at the target',
    all.every((p) => p.edges[p.edges.length - 1]!.toPersonId === o.target.id));

  const perChampion = new Map<string, number>();
  for (const p of o.result.shown) {
    const c = p.edges[0]!.fromPersonId;
    perChampion.set(c, (perChampion.get(c) ?? 0) + 1);
  }
  check(s, `no champion shown more than maxPathsPerChampion (${cfg.maxPathsPerChampion})`,
    [...perChampion.values()].every((n) => n <= cfg.maxPathsPerChampion),
    [...perChampion.entries()].filter(([, n]) => n > cfg.maxPathsPerChampion).map(([c, n]) => `${c}=${n}`).join(', '));

  check(s, 'championCount equals distinct champions shown',
    o.result.championCount === perChampion.size,
    `${o.result.championCount} vs ${perChampion.size}`);

  // Sizes: a zero or negative headcount is a fabricated denominator, and a
  // function slice can never exceed the company it is a slice of.
  const affs = [...o.internal, ...o.externals].flatMap((p) => p.affiliations);
  check(s, 'sizeEst is null or a positive integer',
    affs.every((a) => a.sizeEst === null || (Number.isInteger(a.sizeEst) && a.sizeEst > 0)),
    affs.filter((a) => a.sizeEst !== null && !(Number.isInteger(a.sizeEst) && a.sizeEst > 0))
      .map((a) => `${a.entityId}=${String(a.sizeEst)}`).slice(0, 3).join(', '));

  const sizeById = new Map<string, number>();
  for (const a of affs) if (a.sizeEst !== null) sizeById.set(a.entityId, Math.max(sizeById.get(a.entityId) ?? 0, a.sizeEst));
  const oversize = affs.filter((a) => {
    if (a.entityKind !== 'company_function' || a.sizeEst === null) return false;
    const parent = parentOf(a.entityId);
    const ps = parent === null ? null : sizeById.get(parent) ?? null;
    return ps !== null && a.sizeEst > ps;
  });
  check(s, 'a function slice never exceeds its parent company', oversize.length === 0,
    oversize.map((a) => `${a.entityId}=${String(a.sizeEst)}`).slice(0, 3).join(', '));

  check(s, 'totalConsidered matches the candidate count',
    o.result.totalConsidered === all.length, `${o.result.totalConsidered} vs ${all.length}`);
}

// ---------------------------------------------------------------- scenarios

const SCENARIOS: Array<[string, string, string]> = [
  ['1 huntd→layerup (tiny/tiny, known 0.92)', 'huntd', 'arnav-bathla-6b49ab194'],
  ['2 huntd→ramco (tiny/1800, function slice)', 'huntd', 'exavierselvaraj'],
  ['3 huntd→servicenow (tiny/35k, artifact)', 'huntd', 'kanishq-sunil'],
  ['4 brex→monaco sam (1928/106)', 'brex', 'sam-blond-791026b'],
  ['5 brex→monaco camilla (1928/106)', 'brex', 'camilla-matias-06345a105'],
  ['6 brex→layerup (no plausible path)', 'brex', 'arnav-bathla-6b49ab194'],
  ['7 huntd→huntd insider (same company both sides)', 'huntd', 'tanush-shivanand-820533365'],
  ['8 brex→ramco (cross, both large)', 'brex', 'exavierselvaraj'],
];

console.log('\n' + '='.repeat(78));
const outcomes: Outcome[] = [];
for (const [name, roster, slug] of SCENARIOS) {
  const r = run(name, roster, slug);
  if ('error' in r) {
    console.log(`${name}\n   SKIPPED: ${r.error}`);
    continue;
  }
  verify(r);
  outcomes.push(r);
  const top = r.result.shown[0];
  console.log(
    `${name}\n   ${r.paths.length} candidates, ${r.result.shown.length} shown, ` +
      `${r.result.championCount} champions` +
      (top ? ` | top ${top.score.toFixed(3)} via ${top.edges.length} hop(s)` : ' | NO PATH'),
  );
  for (const p2 of r.result.shown.slice(0, 3)) {
    const e = p2.edges[0]!;
    const ev = e.evidence;
    const label = ev.kind === 'entity'
      ? `${ev.entityName} (${ev.entityKind}, ~${String(ev.sizeEst)})`
      : ev.kind === 'artifact' ? `artifact: ${ev.entityName}` : ev.kind;
    console.log(`      ${p2.score.toFixed(3)}  ${r.internal.find((x) => x.id === e.fromPersonId)?.name ?? e.fromPersonId} via ${label}`);
  }
}

// Determinism: identical input must give identical numbers. Without this a
// Map iteration order or a Date.now() creeping into scoring would go unnoticed.
console.log('\n' + '-'.repeat(78));
let driftFound = false;
for (const [name, roster, slug] of SCENARIOS.slice(0, 4)) {
  const a = run(name, roster, slug);
  const b = run(name, roster, slug);
  if ('error' in a || 'error' in b) continue;
  const sig = (o: Outcome): string =>
    o.result.shown.map((p) => `${p.edges[0]!.fromPersonId}:${p.score.toFixed(12)}`).join('|');
  const same = sig(a) === sig(b);
  check(name, 'identical input gives identical scores', same);
  if (!same) driftFound = true;
}
console.log(driftFound ? 'determinism: DRIFT DETECTED' : 'determinism: stable across repeat runs');

// Malformed and degenerate inputs must be rejected, never scored.
console.log('-'.repeat(78));
const BAD: Array<[string, string]> = [
  ['empty string', ''],
  ['not a linkedin url', 'https://example.com/in/nobody/'],
  ['company url, not a profile', 'https://www.linkedin.com/company/huntd/'],
  ['host spoof', 'https://evil.com/linkedin.com/in/jane/'],
  ['unknown slug', 'https://www.linkedin.com/in/definitely-not-a-real-person-99999/'],
];
for (const [label, url] of BAD) {
  const slug = canonicalSlug(url);
  const resolved = slug === null ? null : bySlug.get(slug) ?? null;
  const rejected = resolved === null;
  check('malformed', label, rejected, rejected ? '' : `resolved to ${resolved.name}`);
  console.log(`  ${rejected ? 'rejected' : 'ACCEPTED (BUG)'}: ${label} -> slug=${String(slug)}`);
}

console.log('\n' + '='.repeat(78));
console.log(`${checks.length} invariant checks across ${outcomes.length} scenarios`);
if (failures.length === 0) {
  console.log('ALL INVARIANTS HELD');
} else {
  console.log(`${failures.length} FAILURES:\n`);
  for (const f of failures) console.log(f);
}
console.log('='.repeat(78));
lap('done');
