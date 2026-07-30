/**
 * The whole product, end to end, on real data.
 *
 * Both employee sets are already in the DiskCache from earlier probes, so the actor
 * runs are cache hits and this is fast. Normalizes both companies' people, builds
 * paths from our side to the target, ranks them, and renders the evidence.
 *
 *   npx tsx scripts/run-real.ts <our-company-url> <target-company-url> <target-profile-url>
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { loadAliases } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { buildPaths } from '../src/path/build.js';
import { rankPaths } from '../src/path/rank.js';
import { renderResult, type NameLookup } from '../src/path/render.js';
import { canonicalSlug } from '../src/identity.js';
import type { Entity, Person } from '../src/types.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const [ourUrl, targetUrl, targetProfile] = process.argv.slice(2);
if (!ourUrl || !targetUrl || !targetProfile) {
  console.error('usage: npx tsx scripts/run-real.ts <our-company-url> <target-company-url> <target-profile-url>');
  process.exit(2);
}

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 3000, maxPolls: 150 });
const llm = new LlmClient({
  deployment: app.azure.deployment,
  cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint,
  apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const now = { year: 2026, month: 7 };
const fetchedAt = new Date().toISOString();

lap('fetching both employee sets concurrently (cache hits expected)');
const [ourRaw, targetRaw] = await Promise.all([
  harvest.companyEmployees(ourUrl, 50),
  harvest.companyEmployees(targetUrl, 50),
]);
lap(`our side ${ourRaw.length} raw, target side ${targetRaw.length} raw`);

lap('normalizing both sides concurrently');
const [ourNorm, targetNorm] = await Promise.all([
  normalizeHarvestProfiles(ourRaw, { side: 'internal', aliases, llm, fetchedAt }),
  normalizeHarvestProfiles(targetRaw, { side: 'external', aliases, llm, fetchedAt }),
]);
lap(`normalized: ours ${ourNorm.people.length} (skipped ${ourNorm.skipped}), target ${targetNorm.people.length} (skipped ${targetNorm.skipped})`);

// The target company entity. Headcount from the roster we actually retrieved.
const targetSlug = canonicalSlug(targetProfile);
const target = targetNorm.people.find((p) => p.linkedinSlug === targetSlug);
if (!target) {
  console.error(`target ${targetSlug} not found among ${targetNorm.people.length} target-side people`);
  console.error('available:', targetNorm.people.map((p) => p.linkedinSlug).join(', '));
  process.exit(1);
}

const targetCompanyAff = target.affiliations.find(
  (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
);
if (!targetCompanyAff) {
  console.error('target has no current company affiliation');
  process.exit(1);
}

const entity: Entity = {
  id: targetCompanyAff.entityId,
  kind: 'company',
  name: targetCompanyAff.entityNameRaw,
  domain: null,
  headcountCurrent: targetNorm.people.length,
  parentEntityId: null,
  aliases: [],
};

const entityMap = new Map<string, Entity>([[entity.id, entity]]);
const internal: Person[] = estimateSizes(ourNorm.people, entityMap, now, cfg.entity.functionShare);
const externals: Person[] = estimateSizes(targetNorm.people, entityMap, now, cfg.entity.functionShare);
const targetSized = externals.find((p) => p.linkedinSlug === targetSlug)!;

lap(`building paths — ${internal.length} of ours x ${externals.length} of theirs`);
const paths = buildPaths({
  internal,
  target: targetSized,
  targetColleagues: externals.filter((p) => p.id !== targetSized.id),
  entity,
  now,
  ttlDays: app.ttlDays,
  cfg,
});
lap(`built ${paths.length} candidate paths`);

const result = rankPaths(paths, {
  floor: app.displayFloor,
  suppress: new Map(),
  maxPerChampion: cfg.maxPathsPerChampion,
});

const names: NameLookup = new Map<string, string>();
for (const p of [...internal, ...externals]) names.set(p.id, p.name);

console.log('\n' + '='.repeat(72));
console.log(renderResult(result, names));
console.log('='.repeat(72));

// Show what got collapsed or fell below the floor, so a thin result is legible.
console.log(`\ncandidates considered: ${result.totalConsidered}`);
console.log(`shown: ${result.shown.length} | champions: ${result.championCount}`);
if (result.collapsed.length > 0) {
  console.log('collapsed weak groups:');
  for (const g of result.collapsed) console.log(`  ${g.count} via ${g.entityName} (best ${g.topScore.toFixed(3)})`);
}
if (result.shown.length === 0 && paths.length > 0) {
  console.log('\ntop candidates below the display floor:');
  for (const p of paths.slice(0, 8)) {
    const e = p.edges[0]!;
    const ev = e.evidence;
    const label = ev.kind === 'entity' ? `${ev.entityName} (${ev.entityKind}, size ${String(ev.sizeEst)})` : ev.kind;
    console.log(`  ${p.score.toFixed(4)}  ${names.get(e.fromPersonId)} -> ${names.get(e.toPersonId)}  via ${label}`);
  }
}
lap('done');
