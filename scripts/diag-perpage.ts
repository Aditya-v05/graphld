import { existsSync } from 'node:fs';
import { BROWSER_HEADERS } from '../src/providers/http.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const headers = {
  ...BROWSER_HEADERS,
  cookie: process.env['APOLLO_COOKIE'] ?? '',
  'x-csrf-token': process.env['APOLLO_CSRF_TOKEN'] ?? '',
};

async function tryPerPage(domain: string, perPage: number): Promise<string> {
  const res = await fetch('https://app.apollo.io/api/v1/mixed_people/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      q_organization_domains_list: [domain],
      page: 1,
      per_page: perPage,
      display_mode: 'explorer_mode',
      context: 'people-index-page',
    }),
  });
  const text = await res.text();
  if (res.status !== 200) return `HTTP ${res.status} ${text.slice(0, 60)}`;
  const d = JSON.parse(text) as Record<string, unknown>;
  const pag = d['pagination'] as Record<string, unknown>;
  return `ok — returned ${((d['people'] as unknown[]) ?? []).length}, per_page echoed ${pag['per_page']}, total ${pag['total_entries']}`;
}

console.log('=== per_page ceiling on the app endpoint ===');
for (const n of [25, 50, 51, 75, 100]) {
  console.log(`  per_page ${String(n).padEnd(4)} -> ${await tryPerPage('apollo.io', n)}`);
}

console.log('\n=== how much does Apollo know about each company ===');
for (const domain of ['itshuntd.com', 'uselayerup.com', 'apollo.io']) {
  console.log(`  ${domain.padEnd(18)} -> ${await tryPerPage(domain, 25)}`);
}
