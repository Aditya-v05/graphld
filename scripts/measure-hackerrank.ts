/**
 * Count HackerRank's current employees directly from LinkedIn, independent of
 * every estimate and band. This is the only measurement that can settle whether
 * ~360 or ~709 is nearer the truth.
 */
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
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 5000, maxPolls: 400 });
const llm = new LlmClient({
  deployment: app.azure.deployment, cache, apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };

const MAX = 900;
const t = Date.now();
console.log(`fetching up to ${MAX} HackerRank employees (this is the expensive part)`);
const raw = await harvest.companyEmployees('https://www.linkedin.com/company/hackerrank/', MAX);
console.log(`[${((Date.now() - t) / 1000).toFixed(0)}s] roster returned ${raw.length} rows`);

const { people, skipped } = await normalizeHarvestProfiles(raw, {
  side: 'external', aliases, llm, fetchedAt: '2026-07-31T00:00:00.000Z',
});
console.log(`normalized ${people.length} (skipped ${skipped})`);

let current = 0;
let anyHr = 0;
for (const p of people) {
  const hr = p.affiliations.filter((a) => a.entityKind === 'company' && /hackerrank/i.test(a.entityId));
  if (hr.length === 0) continue;
  anyHr += 1;
  if (hr.some((a) => a.interval.end.kind === 'current')) current += 1;
}
console.log(`\nof ${people.length} people on HackerRank's roster:`);
console.log(`  ${anyHr} have a HackerRank position at all`);
console.log(`  ${current} have a CURRENT HackerRank position  <-- direct headcount count`);
console.log(`\nfor comparison:`);
console.log(`  LinkedIn employeeCount (associated members)   2182`);
console.log(`  Apollo current-employee records               708`);
console.log(`  Apollo estimated_num_employees                360`);
console.log(`  LinkedIn declared band                        201-500`);
console.log(`  Crunchbase band                               251-500`);
console.log(`\n  roster cap was ${MAX}; if the count is at the cap this is a FLOOR, not a total.`);
