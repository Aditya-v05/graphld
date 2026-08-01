/**
 * Can Apollo find the BRIDGES directly?
 *
 * A bridge is only useful if somebody on our side shares history with them. If Apollo can
 * filter on that history server-side, we never have to scrape a whole team to find out.
 */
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
const look = (r: unknown): string => {
  const o = (r ?? {}) as Record<string, unknown>;
  const people = (Array.isArray(o['people']) ? o['people'] : []) as Record<string, unknown>[];
  const pag = (o['pagination'] ?? {}) as Record<string, unknown>;
  const s = people.slice(0, 2).map((p) => `${String(p['name'])} (${String(p['title'])})`).join(' | ');
  return `total=${String(pag['total_entries'] ?? '?')} got=${people.length}  ${s}`;
};

console.log('--- title filter, to see if it narrows a huge company ---');
console.log('citi, no title      :', look(await apollo.search(peopleSearchBody({ domain: 'citi.com', page: 1 }), 'c0')));
console.log('citi, Data Engineer :', look(await apollo.search(peopleSearchBody({ domain: 'citi.com', page: 1, titles: ['Data Engineering'] }), 'c1')));

console.log('\n--- keyword sweep: can one query cover MANY domains at once? ---');
const domains = ['citi.com', 'medidata.com', 'extremenetworks.com'];
console.log('3 domains, no kw    :', look(await apollo.search(peopleSearchBody({ domain: domains[0]!, page: 1, domains }), 'm0')));

console.log('\n--- does q_keywords reach PAST employers / schools? ---');
for (const kw of ['Middlebury College', 'Nuance Communications', 'Digitas']) {
  console.log(`kw="${kw}"`.padEnd(30), ':', look(await apollo.search(
    peopleSearchBody({ domain: domains[0]!, page: 1, domains, keywords: kw }), `kw ${kw}`)));
}
