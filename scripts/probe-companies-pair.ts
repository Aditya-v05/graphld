/**
 * Resolve two people's employers and fetch both rosters, concurrently.
 *
 * The product question is never "do these two people share history" — it is "does
 * anyone at my company share history with anyone at theirs". This measures the
 * reachable surface on both sides before any enrichment is paid for.
 *
 *   npx tsx scripts/probe-companies-pair.ts "<Company A>" "<Company B>"
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { BROWSER_HEADERS } from '../src/providers/http.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const names = process.argv.slice(2);
if (names.length !== 2) {
  console.error('usage: npx tsx scripts/probe-companies-pair.ts "<Company A>" "<Company B>"');
  process.exit(2);
}

const t0 = Date.now();
const lap = (label: string): void =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}`);

const headers = {
  ...BROWSER_HEADERS,
  cookie: requireEnv('APOLLO_COOKIE'),
  'x-csrf-token': requireEnv('APOLLO_CSRF_TOKEN'),
};

interface Org { name: string; primary_domain: string | null; linkedin_url: string | null }

async function resolveCompany(name: string): Promise<Org | null> {
  const res = await fetch('https://app.apollo.io/api/v1/mixed_companies/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      q_organization_name: name, page: 1, per_page: 5, display_mode: 'explorer_mode',
    }),
  });
  if (res.status !== 200) return null;
  const d = (await res.json()) as { organizations?: Org[] };
  const orgs = d.organizations ?? [];
  // Prefer an exact normalized-name match over Apollo's own ranking.
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return orgs.find((o) => norm(o.name) === norm(name)) ?? orgs[0] ?? null;
}

const cfg = loadAppConfig();
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'),
  csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache: new DiskCache('cache'),
  minDelayMs: cfg.pacing.minDelayMs,
  jitterMs: cfg.pacing.jitterMs,
});

lap('resolving both companies concurrently');
const [a, b] = await Promise.all(names.map(resolveCompany));
lap('resolved');

for (const [label, org] of [[names[0], a], [names[1], b]] as const) {
  console.log(`\n  ${label} -> ${org ? `${org.name} | ${org.primary_domain} | ${org.linkedin_url}` : 'NOT FOUND'}`);
}

if (!a?.primary_domain || !b?.primary_domain) {
  lap('cannot fetch rosters without both domains');
  process.exit(0);
}

lap('fetching both rosters concurrently');
const [ra, rb] = await Promise.all([
  apollo.search(peopleSearchBody({ domain: a.primary_domain, page: 1, perPage: 100 }), `${a.name} roster`),
  apollo.search(peopleSearchBody({ domain: b.primary_domain, page: 1, perPage: 100 }), `${b.name} roster`),
]);
lap('rosters fetched');

for (const [org, raw] of [[a, ra], [b, rb]] as const) {
  const root = raw as Record<string, unknown>;
  const people = (root['people'] as Record<string, unknown>[]) ?? [];
  const pag = root['pagination'] as Record<string, unknown> | undefined;
  console.log(`\n=== ${org.name} (${org.primary_domain}) ===`);
  console.log(`    apollo knows ${pag?.['total_entries'] ?? '?'} people; this page has ${people.length}`);
  const withUrl = people.filter((p) => typeof p['linkedin_url'] === 'string');
  console.log(`    ${withUrl.length} have a linkedin url (enrichable)`);
  for (const p of people.slice(0, 25)) {
    console.log(`      ${String(p['name'])} — ${String(p['title'] ?? '?')}`);
  }
  if (people.length > 25) console.log(`      … and ${people.length - 25} more`);
}
lap('done');
