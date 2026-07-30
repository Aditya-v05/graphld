/**
 * Probe the real Apollo response shape through the production client.
 *
 * Every accessor path in src/normalize/apollo.ts was written against an assumed
 * shape. This prints the observed one so those assumptions can be corrected, and
 * saves the raw response to fixtures/raw/ for reference.
 *
 *   npx tsx scripts/probe-apollo.ts <domain>
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';

if (existsSync('.env')) process.loadEnvFile('.env');

/** Key names and value types, so the shape is readable without dumping payloads. */
function shape(value: unknown, depth = 0, prefix = ''): string[] {
  if (depth > 2) return [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix} = [] (empty)`];
    return [
      `${prefix} = [${value.length} items]`,
      ...shape(value[0], depth + 1, `${prefix}[0]`),
    ];
  }
  if (value === null) return [`${prefix} = null`];
  if (typeof value !== 'object') {
    const shown = typeof value === 'string' ? `"${value.slice(0, 48)}"` : String(value);
    return [`${prefix} = ${typeof value} ${shown}`];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    shape(v, depth + 1, prefix ? `${prefix}.${k}` : k),
  );
}

const domain = process.argv[2];
if (!domain) {
  console.error('usage: npx tsx scripts/probe-apollo.ts <domain>');
  process.exit(2);
}

const cfg = loadAppConfig();
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'),
  csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache: new DiskCache('cache'),
  minDelayMs: cfg.pacing.minDelayMs,
  jitterMs: cfg.pacing.jitterMs,
});

const check = await apollo.authCheck();
if (!check.ok) {
  console.error(check.reason);
  process.exit(1);
}

const raw = await apollo.search(
  peopleSearchBody({ domain, page: 1, perPage: 3 }),
  `${domain} probe`,
);

mkdirSync('fixtures/raw', { recursive: true });
writeFileSync('fixtures/raw/apollo-people.json', JSON.stringify(raw, null, 2));

const root = raw as Record<string, unknown>;
console.log('top-level keys:', Object.keys(root).join(', '));

for (const key of ['people', 'contacts', 'mixed_people']) {
  const arr = root[key];
  if (Array.isArray(arr)) {
    console.log(`\n${key}: ${arr.length} entries`);
    if (arr.length > 0) {
      console.log('\n--- first entry, observed shape ---');
      for (const line of shape(arr[0])) console.log('  ' + line);
    }
    break;
  }
}

const pagination = root['pagination'];
if (pagination) console.log('\npagination:', JSON.stringify(pagination));
console.log('\nsaved fixtures/raw/apollo-people.json');
