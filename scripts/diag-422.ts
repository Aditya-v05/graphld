import { existsSync } from 'node:fs';
import { BROWSER_HEADERS } from '../src/providers/http.js';
import { peopleSearchBody } from '../src/providers/apollo.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const headers = {
  ...BROWSER_HEADERS,
  cookie: process.env['APOLLO_COOKIE'] ?? '',
  'x-csrf-token': process.env['APOLLO_CSRF_TOKEN'] ?? '',
};

const domain = process.argv[2] ?? 'itshuntd.com';

/** Try progressively simpler bodies to isolate which field Apollo rejects. */
const variants: Array<{ label: string; body: Record<string, unknown> }> = [
  { label: 'peopleSearchBody, per_page 100', body: peopleSearchBody({ domain, page: 1, perPage: 100 }) },
  { label: 'peopleSearchBody, per_page 25', body: peopleSearchBody({ domain, page: 1, perPage: 25 }) },
  {
    label: 'minimal: domains list + page + per_page',
    body: { q_organization_domains_list: [domain], page: 1, per_page: 25 },
  },
  {
    label: 'minimal + display_mode + context',
    body: {
      q_organization_domains_list: [domain], page: 1, per_page: 25,
      display_mode: 'explorer_mode', context: 'people-index-page',
    },
  },
];

for (const v of variants) {
  const res = await fetch('https://app.apollo.io/api/v1/mixed_people/search', {
    method: 'POST',
    headers,
    body: JSON.stringify(v.body),
  });
  const text = await res.text();
  console.log(`\n=== ${v.label} → HTTP ${res.status} ===`);
  if (res.status === 200) {
    const d = JSON.parse(text) as Record<string, unknown>;
    const people = (d['people'] as unknown[]) ?? [];
    console.log('  people:', people.length, '| pagination:', JSON.stringify(d['pagination']));
    console.log('  per_page sent:', v.body['per_page']);
    break;
  }
  console.log('  ', text.slice(0, 400).replace(/\n\s*/g, ' '));
}
