/** Scratch: dump one person's normalized affiliations, to size up a source anchor. */
import { existsSync } from 'node:fs';
import { HarvestClient } from '../src/providers/harvest.js';
import { DiskCache } from '../src/providers/cache.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { loadAliases } from '../src/entities.js';
import { loadAppConfig, requireEnv } from '../src/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const url = process.argv[2]!;
const app = loadAppConfig();
const cache = new DiskCache('cache');
const client = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache });
const llm = new LlmClient({
  deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const raw = await client.profiles([url]);
const { people } = await normalizeHarvestProfiles(raw, {
  side: 'internal', aliases, llm, fetchedAt: new Date().toISOString(),
});
for (const p of people) {
  console.log(`${p.name} — ${p.affiliations.length} affiliations`);
  for (const a of p.affiliations) {
    const i = a.interval;
    const fmt = (e: typeof i.start): string =>
      e.kind === 'known' ? `${e.at.year}${e.at.month ? '-' + String(e.at.month).padStart(2, '0') : ''}` : e.kind;
    console.log(`  [${a.entityKind}] ${a.entityNameRaw} | ${a.roleRaw} | ${fmt(i.start)}→${fmt(i.end)} | size ${a.sizeEst ?? '?'}`);
  }
  console.log(`  recommendations: ${p.recommendations.length}`);
}
