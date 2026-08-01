/** Scratch: does Apollo return a usable TEAM slice for enterprise domains? */
import { existsSync } from 'node:fs';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';
import { DiskCache } from '../src/providers/cache.js';
import { loadAppConfig, requireEnv } from '../src/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const app = loadAppConfig();
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'), csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache: new DiskCache('cache'),
  minDelayMs: app.pacing.minDelayMs, jitterMs: app.pacing.jitterMs,
});

const count = (r: unknown): { total: number; got: number; withUrl: number; sample: string[] } => {
  const o = (r ?? {}) as Record<string, unknown>;
  const people = (Array.isArray(o['people']) ? o['people'] : []) as Record<string, unknown>[];
  const pag = (o['pagination'] ?? {}) as Record<string, unknown>;
  return {
    total: Number(pag['total_entries'] ?? -1),
    got: people.length,
    withUrl: people.filter((p) => typeof p['linkedin_url'] === 'string' && p['linkedin_url'] !== '').length,
    sample: people.slice(0, 3).map((p) => `${String(p['name'])} — ${String(p['title'])}`),
  };
};

for (const domain of ['medidata.com', 'citi.com', 'extremenetworks.com']) {
  const plain = count(await apollo.search(peopleSearchBody({ domain, page: 1 }), `${domain} plain`));
  console.log(`\n${domain}`);
  console.log(`  no filter        total=${plain.total} got=${plain.got} withLinkedInUrl=${plain.withUrl}`);
  for (const s of plain.sample) console.log(`      ${s}`);
  for (const dept of ['engineering', 'information_technology', 'master_engineering_technical']) {
    try {
      const f = count(await apollo.search(peopleSearchBody({ domain, page: 1, departments: [dept] }), `${domain} ${dept}`));
      console.log(`  dept=${dept.padEnd(30)} total=${f.total} got=${f.got}`);
    } catch (e) { console.log(`  dept=${dept} FAILED ${String(e).slice(0, 80)}`); }
  }
}
