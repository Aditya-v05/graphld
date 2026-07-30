import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';
if (existsSync('.env')) process.loadEnvFile('.env');
const app = loadAppConfig();
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'), csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache: new DiskCache('cache'), minDelayMs: app.pacing.minDelayMs, jitterMs: app.pacing.jitterMs,
});
for (const domain of ['ramco.com', 'gethuntd.com', 'layerup.dev']) {
  const t = Date.now();
  try {
    const raw = await apollo.search(peopleSearchBody({ domain, page: 1 }), `hc ${domain}`) as Record<string, unknown>;
    const pag = (raw['pagination'] ?? {}) as Record<string, unknown>;
    const people = (raw['people'] ?? []) as Array<Record<string, unknown>>;
    const org = (people[0]?.['organization'] ?? {}) as Record<string, unknown>;
    console.log(`${domain}: ${((Date.now()-t)/1000).toFixed(1)}s`);
    console.log(`   pagination.total_entries = ${String(pag['total_entries'])}`);
    console.log(`   organization.estimated_num_employees = ${String(org['estimated_num_employees'])}`);
    console.log(`   organization.name = ${String(org['name'])}`);
  } catch (e) {
    console.log(`${domain}: FAILED ${e instanceof Error ? e.message.slice(0,120) : String(e)}`);
  }
}
