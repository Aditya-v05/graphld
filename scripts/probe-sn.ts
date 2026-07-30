import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient } from '../src/providers/apollo.js';
if (existsSync('.env')) process.loadEnvFile('.env');
const app = loadAppConfig();
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'), csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache: new DiskCache('cache'), minDelayMs: app.pacing.minDelayMs, jitterMs: app.pacing.jitterMs,
});
for (const name of ['ServiceNow', 'HackerRank']) {
  const raw = await apollo.searchCompanies(name) as Record<string, unknown>;
  const orgs = (raw['organizations'] ?? []) as Array<Record<string, unknown>>;
  console.log(`\n"${name}" -> ${orgs.length} candidates`);
  for (const o of orgs.slice(0, 3)) {
    console.log(`   ${String(o['name'])} | ${String(o['primary_domain'])} | ${String(o['linkedin_url'])}`);
  }
}
