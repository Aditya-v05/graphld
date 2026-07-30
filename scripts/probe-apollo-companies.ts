/**
 * Probe Apollo's company search, to learn whether a company NAME can be resolved
 * to a domain and a LinkedIn company URL.
 *
 * Why this matters: `graphld index` should take only a person's profile URL. A
 * Harvest profile scrape yields the employer's NAME and LinkedIn URL but no
 * domain — and the Apollo roster fetch filters by domain. So something has to turn
 * a name into a domain, and this endpoint is the candidate.
 *
 *   npx tsx scripts/probe-apollo-companies.ts "Gates Foundation"
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { requireEnv } from '../src/config.js';
import { BROWSER_HEADERS } from '../src/providers/http.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const name = process.argv[2];
if (!name) {
  console.error('usage: npx tsx scripts/probe-apollo-companies.ts "<company name>"');
  process.exit(2);
}

const headers = {
  ...BROWSER_HEADERS,
  cookie: requireEnv('APOLLO_COOKIE'),
  'x-csrf-token': requireEnv('APOLLO_CSRF_TOKEN'),
};

/** Candidate endpoints and bodies — we do not know which shape it wants. */
const attempts: Array<{ label: string; url: string; body: unknown }> = [
  {
    label: 'mixed_companies/search with q_organization_name',
    url: 'https://app.apollo.io/api/v1/mixed_companies/search',
    body: { q_organization_name: name, page: 1, per_page: 3, display_mode: 'explorer_mode' },
  },
  {
    label: 'mixed_companies/search with q_keywords',
    url: 'https://app.apollo.io/api/v1/mixed_companies/search',
    body: { q_keywords: name, page: 1, per_page: 3, display_mode: 'explorer_mode' },
  },
  {
    label: 'organizations/search with q_organization_name',
    url: 'https://app.apollo.io/api/v1/organizations/search',
    body: { q_organization_name: name, page: 1, per_page: 3 },
  },
];

for (const attempt of attempts) {
  const res = await fetch(attempt.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(attempt.body),
  });
  const text = await res.text();
  console.log(`\n=== ${attempt.label} → HTTP ${res.status} ===`);

  if (res.status !== 200) {
    console.log(text.slice(0, 300));
    continue;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.log('non-JSON body:', text.slice(0, 200));
    continue;
  }

  const root = parsed as Record<string, unknown>;
  console.log('top-level keys:', Object.keys(root).join(', '));

  for (const key of ['organizations', 'accounts', 'companies', 'mixed_companies']) {
    const arr = root[key];
    if (Array.isArray(arr) && arr.length > 0) {
      console.log(`\n${key}: ${arr.length} entries. First entry's useful fields:`);
      const o = arr[0] as Record<string, unknown>;
      for (const f of [
        'id', 'name', 'domain', 'primary_domain', 'website_url', 'linkedin_url',
        'estimated_num_employees', 'industry',
      ]) {
        if (o[f] !== undefined) console.log(`  ${f} =`, JSON.stringify(o[f])?.slice(0, 80));
      }
      mkdirSync('fixtures/raw', { recursive: true });
      writeFileSync('fixtures/raw/apollo-companies.json', JSON.stringify(parsed, null, 2));
      console.log('\nsaved fixtures/raw/apollo-companies.json');
      process.exit(0);
    }
  }
  console.log('parsed, but no recognisable company array');
}
