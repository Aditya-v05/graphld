/**
 * Does the choice of headcount source actually change a score? Raw numbers differ,
 * but scoring reads a bucket, so only bucket disagreement matters.
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig, bucketFactor } from '../src/score/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient } from '../src/providers/apollo.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { toCompanyDetails } from '../src/normalize/company.js';
if (existsSync('.env')) process.loadEnvFile('.env');
const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache });
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'), csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache, minDelayMs: app.pacing.minDelayMs, jitterMs: app.pacing.jitterMs,
});

const SLUGS = [
  'hackerrank', 'brexhq', 'huntd', 'layerupai', 'monaco-gtm', 'ramco-systems', 'servicenow',
  'linear', 'supabase', 'planetscale', 'hex-technologies', 'algolia', 'contentful',
  'dbtlabs', 'fivetran', 'gong-io', 'ramp', 'deel', 'amplitude-analytics', 'airtable',
];
const TRUTH: Record<string, number> = { hackerrank: 664, huntd: 19, layerupai: 10 };

const pages = await harvest.companyDetails(SLUGS.map((s) => `https://www.linkedin.com/company/${s}/`));
const f = (n: number | null): number =>
  n === null ? cfg.entity.size.unknown : bucketFactor(n, cfg.entity.size.buckets, cfg.entity.size.above);

console.log('company              linkedIn  factor | apollo  factor | differ? | truth');
console.log('-'.repeat(88));
let differ = 0, total = 0, apolloMissing = 0;
for (const raw of pages) {
  const d = toCompanyDetails(raw);
  if (d === null || d.domain === null || d.headcount === null) continue;
  const ap = await apollo.headcountForDomain(d.domain).catch(() => null);
  if (ap === null) apolloMissing += 1;
  total += 1;
  const fl = f(d.headcount), fa = f(ap);
  const diff = fl !== fa;
  if (diff) differ += 1;
  const t = TRUTH[d.slug ?? ''];
  console.log(
    `${(d.name ?? '?').slice(0, 20).padEnd(20)} ${String(d.headcount).padStart(8)}  ${fl.toFixed(2)}   | ` +
      `${String(ap ?? '—').padStart(6)}  ${fa.toFixed(2)}   | ${(diff ? 'YES' : 'no').padEnd(7)} | ` +
      `${t === undefined ? '' : `${t} counted -> factor ${f(t).toFixed(2)}`}`,
  );
}
console.log('-'.repeat(88));
console.log(`${differ}/${total} companies land in a DIFFERENT size bucket depending on source`);
console.log(`${apolloMissing}/${total} have no Apollo coverage (LinkedIn fallback carries them)`);
