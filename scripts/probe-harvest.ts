/**
 * Probe the real HarvestAPI profile-scraper shape through the production client.
 *
 * Every accessor path in src/normalize/harvest.ts is an assumption. This prints the
 * observed shape so they can be corrected, and saves the raw response for
 * reference. Harvest is the only source of dated history, so these paths decide
 * whether any bridge edge exists at all.
 *
 *   npx tsx scripts/probe-harvest.ts <profile-url>
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';

if (existsSync('.env')) process.loadEnvFile('.env');

function shape(value: unknown, depth = 0, prefix = ''): string[] {
  if (depth > 3) return [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix} = [] (empty)`];
    return [
      `${prefix} = [${value.length} items]`,
      ...shape(value[0], depth + 1, `${prefix}[0]`),
    ];
  }
  if (value === null) return [`${prefix} = null`];
  if (typeof value !== 'object') {
    const shown = typeof value === 'string' ? `"${value.slice(0, 56)}"` : String(value);
    return [`${prefix} = ${typeof value} ${shown}`];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    shape(v, depth + 1, prefix ? `${prefix}.${k}` : k),
  );
}

const url = process.argv[2];
if (!url) {
  console.error('usage: npx tsx scripts/probe-harvest.ts <profile-url>');
  process.exit(2);
}

const harvest = new HarvestClient({
  token: requireEnv('HARVEST_API_KEY'),
  cache: new DiskCache('cache'),
  pollIntervalMs: 4000,
  maxPolls: 90,
});

console.log(`starting actor run for ${url} — this polls, so allow a minute or two`);
const items = await harvest.profiles([url]);

mkdirSync('fixtures/raw', { recursive: true });
writeFileSync('fixtures/raw/harvest-profile.json', JSON.stringify(items, null, 2));

console.log(`\ndataset items: ${items.length}`);
if (items.length === 0) {
  console.log('empty dataset — the actor ran but returned nothing for this input');
  process.exit(0);
}

const first = items[0] as Record<string, unknown>;
console.log('\ntop-level keys:', Object.keys(first).join(', '));

// The sections the normalizer depends on, and what each is actually called.
for (const candidates of [
  ['experience', 'positions', 'experiences'],
  ['education', 'educations', 'schools'],
  ['volunteering', 'volunteerExperience', 'volunteerExperiences'],
  ['publications', 'patents', 'projects'],
  ['recommendations', 'recommendationsGiven', 'recommendationsReceived'],
  ['skills', 'certifications', 'languages'],
]) {
  for (const name of candidates) {
    const v = first[name];
    if (v !== undefined) {
      console.log(`\n=== ${name} (${Array.isArray(v) ? `${v.length} items` : typeof v}) ===`);
      for (const line of shape(v, 1, name)) console.log('  ' + line);
    }
  }
}

console.log('\n=== identity-bearing fields ===');
for (const k of [
  'id', 'profileId', 'linkedinId', 'entityUrn', 'publicIdentifier', 'publicId',
  'vanityName', 'linkedinUrl', 'url', 'profileUrl', 'name', 'fullName',
  'firstName', 'lastName', 'headline', 'location',
]) {
  if (first[k] !== undefined) console.log(`  ${k} =`, JSON.stringify(first[k])?.slice(0, 90));
}

console.log('\nsaved fixtures/raw/harvest-profile.json');
