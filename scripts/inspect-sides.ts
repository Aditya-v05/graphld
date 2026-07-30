import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadAliases } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const app = loadAppConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache });
const llm = new LlmClient({
  deployment: app.azure.deployment,
  cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint,
  apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };

const raw = await harvest.companyEmployees('https://www.linkedin.com/company/huntd', 50);
const { people } = await normalizeHarvestProfiles(raw, {
  side: 'internal', aliases, llm, fetchedAt: new Date().toISOString(),
});

console.log(`=== ${people.length} Huntd-side people, affiliation counts ===\n`);
const hist = new Map<number, number>();
for (const p of people) {
  const n = p.affiliations.length;
  hist.set(n, (hist.get(n) ?? 0) + 1);
}
for (const [n, c] of [...hist.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${c} people have ${n} affiliation(s)`);
}

console.log('\n=== Mohan specifically ===');
const interesting = people.filter((p) => p.name.includes('Mohan'));

for (const p of interesting) {
  console.log(`\n${p.name} (${p.linkedinSlug}) — ${p.affiliations.length} affiliations`);
  for (const a of p.affiliations) {
    const s = a.interval.start.kind === 'known' ? String(a.interval.start.at.year) : a.interval.start.kind;
    const e = a.interval.end.kind === 'known' ? String(a.interval.end.at.year) : a.interval.end.kind;
    console.log(`   ${a.entityKind.padEnd(15)} ${a.entityId}`);
    console.log(`     role "${a.roleRaw}" size=${String(a.sizeEst)} basis=${String(a.sizeBasis)} (${s} -> ${e})`);
  }
}
