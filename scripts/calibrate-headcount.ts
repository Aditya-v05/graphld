/**
 * Headcount calibration for the segment the tool actually serves: companies of
 * roughly 100-1,000 people, and the enterprises they sell into.
 *
 * The question. LinkedIn publishes two numbers that both look like headcount:
 *
 *   employeeCount  — profiles that LIST the company, i.e. everyone ever there
 *   companySize    — a self-declared band for CURRENT employees
 *
 * `employeeCount` is what the pipeline uses, and it is inflated by alumni: 2,182
 * for HackerRank against a declared 201-500 that both Apollo (360) and Crunchbase
 * (251-500) corroborate. The one counter-example was Huntd, where employeeCount 18
 * matched a real roster count of 19 — but Huntd is a one-year-old 19-person
 * startup, well outside the target range, and a company that young has no alumni
 * to inflate anything.
 *
 * Why not count rosters here. Ground truth by direct count only works when the
 * fetch is near-complete, and `small_company_max` caps a roster at 120. For a
 * 100-1,000 person company that is a sample, so it cannot settle anything. What
 * can is agreement between sources that are independent of LinkedIn's
 * associated-member count:
 *
 *   - LinkedIn's own declared band  (the company's own claim)
 *   - Apollo's estimated_num_employees  (modelled over its contact database)
 *
 * Where those two agree, that is taken as the reference, and `employeeCount` is
 * measured against it. Two agreeing sources is not proof, and this is stated as a
 * ratio rather than a correction factor.
 *
 *   npx tsx scripts/calibrate-headcount.ts
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';
import { websiteToDomain } from '../src/normalize/company.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const app = loadAppConfig();
const cache = new DiskCache('cache');
const token = requireEnv('HARVEST_API_KEY');
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'),
  csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache,
  minDelayMs: app.pacing.minDelayMs,
  jitterMs: app.pacing.jitterMs,
});

const NOW_YEAR = 2026;

/** The segment: mid-market sellers and the enterprises they target. */
const BAND_MIN = 50;
const BAND_MAX = 20000;

/**
 * Candidates spanning founding years from the 1990s to the 2020s at mid-market
 * scale and up. Breadth of age is the point — the hypothesis under test is that
 * alumni inflation grows with age.
 */
const CANDIDATES = [
  // 2020s
  'monaco-gtm', 'clay-hq', 'hightouch', 'census-oss', 'lavender-ai', 'hex-technologies',
  // late 2010s
  'vercel', 'linear', 'retool', 'supabase', 'planetscale', 'temporaltechnologies',
  'dbtlabs', 'fivetran', 'brexhq', 'ramp', 'deel', 'rippling',
  // early-mid 2010s
  'hackerrank', 'getpostman', 'sentry', 'algolia', 'contentful', 'amplitude-analytics',
  'mixpanel', 'segment', 'airtable', 'notionhq', 'figma', 'gong-io', 'outreach-io',
  'apollo-io', 'zapier',
  // 2000s and earlier
  'ramco-systems', 'servicenow', 'jamf-software', 'pluralsight', 'smartbear', 'twilio',
  'atlassian', 'hubspot', 'zendesk',
];

interface Row {
  slug: string;
  name: string;
  employeeCount: number | null;
  bandLow: number | null;
  bandHigh: number | null;
  bandMid: number | null;
  foundedYear: number | null;
  domain: string | null;
  apollo: number | null;
}

/**
 * `automation-lab/linkedin-company-scraper`, chosen over the HarvestAPI company
 * actor purely on reliability, measured on the same six companies: 6/6 against
 * 103/116. Its headcount fields are byte-identical, so this is not a second
 * opinion — but it exposes `foundedYear` and `website` as flat fields, which is
 * what makes both the age test and the Apollo lookup possible.
 */
/** The sync endpoint caps at 300s and the actor costs ~7s per company, so batch. */
async function linkedinDetails(slugs: string[]): Promise<Row[]> {
  const BATCH = 8;
  const groups: string[][] = [];
  for (let i = 0; i < slugs.length; i += BATCH) groups.push(slugs.slice(i, i + BATCH));
  const results = await Promise.all(groups.map((g) => linkedinBatch(g)));
  return results.flat();
}

async function linkedinBatch(slugs: string[]): Promise<Row[]> {
  const res = await fetch(
    `https://api.apify.com/v2/acts/automation-lab~linkedin-company-scraper/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ companyUrls: slugs, maxCompanies: slugs.length }),
    },
  );
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error(`company scraper: ${JSON.stringify(body).slice(0, 240)}`);

  const out: Row[] = [];
  for (const raw of body) {
    const o = raw as Record<string, unknown>;
    const url = typeof o['linkedinUrl'] === 'string' ? o['linkedinUrl'] : '';
    const slug = /\/company\/([^/?;]+)/i.exec(url)?.[1]?.toLowerCase() ?? null;
    if (slug === null) continue;

    // "201-500 employees", "1,001-5,000 employees", "10,001+ employees"
    const band = typeof o['companySize'] === 'string' ? o['companySize'] : '';
    const nums = band.replace(/,/g, '').match(/\d+/g);
    const bandLow = nums?.[0] !== undefined ? Number(nums[0]) : null;
    const bandHigh = nums?.[1] !== undefined ? Number(nums[1]) : null;

    out.push({
      slug,
      name: typeof o['name'] === 'string' ? o['name'] : slug,
      employeeCount: typeof o['employeeCount'] === 'number' ? o['employeeCount'] : null,
      bandLow, bandHigh,
      bandMid: bandLow !== null && bandHigh !== null ? (bandLow + bandHigh) / 2 : bandLow,
      foundedYear: typeof o['foundedYear'] === 'number' ? o['foundedYear'] : null,
      domain: websiteToDomain(o['website']),
      apollo: null,
    });
  }
  return out;
}

/** Apollo's own estimate, keyed by domain. Independent of LinkedIn entirely. */
async function apolloHeadcount(domain: string): Promise<number | null> {
  try {
    const raw = (await apollo.search(peopleSearchBody({ domain, page: 1 }), `hc ${domain}`)) as Record<string, unknown>;
    const people = (raw['people'] ?? []) as Array<Record<string, unknown>>;
    for (const p of people.slice(0, 5)) {
      const org = (p['organization'] ?? {}) as Record<string, unknown>;
      const est = org['estimated_num_employees'];
      if (typeof est === 'number' && est > 0) return est;
    }
    return null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------- run

lap(`resolving ${CANDIDATES.length} LinkedIn company pages`);
const all = await linkedinDetails(CANDIDATES);
lap(`${all.length}/${CANDIDATES.length} resolved`);

const inSegment = all.filter(
  (r) => r.bandHigh !== null && r.bandHigh >= BAND_MIN && r.bandLow !== null && r.bandLow <= BAND_MAX,
);
lap(`${inSegment.length} in the ${BAND_MIN}-${BAND_MAX} segment`);

lap('fetching Apollo estimates');
for (const r of inSegment) {
  if (r.domain === null) continue;
  r.apollo = await apolloHeadcount(r.domain);
}
const withApollo = inSegment.filter((r) => r.apollo !== null && r.bandMid !== null && r.employeeCount !== null);
lap(`${withApollo.length} have both an Apollo estimate and a declared band`);

// --------------------------------------------------------------- report

console.log('\n' + '='.repeat(108));
console.log('name                 founded age    band          bandMid   apollo   empCount   emp/ref   agree?');
console.log('-'.repeat(108));

interface Point { age: number; ratio: number; name: string }
const points: Point[] = [];

for (const r of withApollo.sort((a, b) => (a.foundedYear ?? 0) - (b.foundedYear ?? 0))) {
  const age = r.foundedYear === null ? null : NOW_YEAR - r.foundedYear;
  // Band and Apollo are independent of associated-member count. Agreement means
  // Apollo lands inside the declared band.
  const agree = r.bandLow !== null && r.bandHigh !== null && r.apollo! >= r.bandLow && r.apollo! <= r.bandHigh;
  const ref = agree ? r.apollo! : null;
  const ratio = ref === null ? null : r.employeeCount! / ref;
  if (ratio !== null && age !== null) points.push({ age, ratio, name: r.name });

  console.log(
    `${r.name.slice(0, 20).padEnd(20)} ${String(r.foundedYear ?? '?').padStart(7)} ${String(age ?? '?').padStart(3)}  ` +
      `${`${String(r.bandLow)}-${String(r.bandHigh)}`.padEnd(13)} ${String(r.bandMid).padStart(7)}  ` +
      `${String(r.apollo).padStart(7)}   ${String(r.employeeCount).padStart(8)}   ` +
      `${(ratio === null ? '—' : `${ratio.toFixed(2)}x`).padStart(7)}   ${agree ? 'yes' : 'no'}`,
  );
}

console.log('-'.repeat(108));
console.log(`${points.length} companies where Apollo and the declared band agree (usable reference points)`);

if (points.length >= 4) {
  const sorted = [...points].sort((a, b) => a.age - b.age);
  const mid = Math.floor(sorted.length / 2);
  const young = sorted.slice(0, mid);
  const old = sorted.slice(mid);
  const mean = (xs: Point[]): number => xs.reduce((s, x) => s + x.ratio, 0) / xs.length;
  console.log(`\nalumni inflation of employeeCount vs the reference:`);
  console.log(`  overall mean ratio        ${mean(points).toFixed(2)}x`);
  console.log(`  younger half (age <= ${young[young.length - 1]!.age})   ${mean(young).toFixed(2)}x  (n=${young.length})`);
  console.log(`  older half   (age >= ${old[0]!.age})   ${mean(old).toFixed(2)}x  (n=${old.length})`);
  console.log(`\n  hypothesis: inflation grows with company age.`);
  console.log(`  ${mean(old) > mean(young) ? 'SUPPORTED' : 'NOT SUPPORTED'} by this set.`);
  console.log('\n  per-company ratios, oldest first:');
  for (const p of [...points].sort((a, b) => b.age - a.age)) {
    console.log(`    age ${String(p.age).padStart(2)}  ${p.ratio.toFixed(2)}x  ${p.name}`);
  }
}
lap('done');
