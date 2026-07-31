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
const llm = new LlmClient({ deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'), endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion });
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };

for (const [label, url] of [['Brex', 'https://www.linkedin.com/company/brexhq/'], ['Huntd', 'https://www.linkedin.com/company/huntd/']] as const) {
  const raw = await harvest.companyEmployees(url, app.pruning.smallCompanyMax);
  const { people } = await normalizeHarvestProfiles(raw, { side: 'external', aliases, llm, fetchedAt: '2026-07-31T00:00:00.000Z' });
  const withRecs = people.filter((p) => p.recommendations.length > 0);
  const total = withRecs.reduce((s, p) => s + p.recommendations.length, 0);
  console.log(`\n${label}: ${withRecs.length}/${people.length} profiles carry recommendations, ${total} total`);
  for (const p of withRecs.slice(0, 2)) {
    console.log(`  ${p.name}:`);
    for (const r of p.recommendations.slice(0, 3)) console.log(`     ${JSON.stringify(r)}`);
  }
  // The payoff: are any counterparties people we also hold?
  const slugs = new Set(people.map((p) => p.linkedinSlug).filter((s): s is string => s !== null));
  const internal = withRecs.flatMap((p) =>
    p.recommendations.filter((r) => slugs.has(r.counterpartySlug)).map((r) => `${p.name} <- ${r.counterpartySlug}`));
  console.log(`  recommendations between two people BOTH on this roster: ${internal.length}`);
  for (const x of internal.slice(0, 5)) console.log(`     ${x}`);
}
