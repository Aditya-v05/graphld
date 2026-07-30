/**
 * Compare what HarvestAPI's company-employees actor knows against Apollo.
 *
 * This is the whole justification for running two indexers. Apollo reported 1
 * person at Huntd and 5 at Layerup; if Harvest sees more, the union is what makes
 * a small-company index viable at all.
 *
 *   npx tsx scripts/probe-employees.ts <company-linkedin-url> [maxItems]
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const url = process.argv[2];
const maxItems = Number(process.argv[3] ?? 50);
if (!url) {
  console.error('usage: npx tsx scripts/probe-employees.ts <company-linkedin-url> [maxItems]');
  process.exit(2);
}

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const harvest = new HarvestClient({
  token: requireEnv('HARVEST_API_KEY'),
  cache: new DiskCache('cache'),
  pollIntervalMs: 3000,
  maxPolls: 150,
});

lap(`company-employees run for ${url}`);
const items = await harvest.companyEmployees(url, maxItems);
lap(`complete — ${items.length} items`);

mkdirSync('fixtures/raw', { recursive: true });
writeFileSync('fixtures/raw/harvest-employees.json', JSON.stringify(items, null, 2));

if (items.length === 0) {
  console.log('empty — actor ran but returned nothing for this company');
  process.exit(0);
}

const first = items[0] as Record<string, unknown>;
console.log('\nfirst item keys:', Object.keys(first).join(', '));

console.log('\n--- employees ---');
let withUrl = 0;
for (const raw of items) {
  const e = raw as Record<string, unknown>;
  if (e['status'] !== undefined && e['status'] !== 200) {
    console.log(`  !! ${String(e['error'])}`);
    continue;
  }
  const name = [e['firstName'], e['lastName']].filter(Boolean).join(' ') || String(e['name'] ?? '?');
  const link = (e['linkedinUrl'] ?? e['url'] ?? e['publicIdentifier']) as string | undefined;
  if (link) withUrl += 1;
  console.log(`  ${name} — ${String(e['position'] ?? e['headline'] ?? '?')}`);
  if (link) console.log(`      ${link}`);
}
console.log(`\n${withUrl}/${items.length} have a usable profile url`);
lap('done');
