/**
 * Scrape two profiles in one actor run and report what history they share.
 *
 * This is the core question the product answers, reduced to its smallest form: do
 * these two people have any entity in common, and when. Batching both URLs into a
 * single run rather than two is the parallel path — an Apify run polls, so two runs
 * cost roughly twice the wall clock for no benefit.
 *
 *   npx tsx scripts/probe-pair.ts <urlA> <urlB>
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { requireEnv } from '../src/config.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const urls = process.argv.slice(2);
if (urls.length !== 2) {
  console.error('usage: npx tsx scripts/probe-pair.ts <urlA> <urlB>');
  process.exit(2);
}

const t0 = Date.now();
const lap = (label: string): void =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}`);

const harvest = new HarvestClient({
  token: requireEnv('HARVEST_API_KEY'),
  cache: new DiskCache('cache'),
  pollIntervalMs: 3000,
  maxPolls: 120,
});

lap(`starting one actor run for ${urls.length} profiles`);
const items = await harvest.profiles(urls);
lap(`actor run complete — ${items.length} dataset items`);

mkdirSync('fixtures/raw', { recursive: true });
writeFileSync('fixtures/raw/pair.json', JSON.stringify(items, null, 2));

interface Aff {
  who: string;
  kind: string;
  name: string;
  slug: string | null;
  role: string;
  start: string;
  end: string;
}

function endText(d: unknown): string {
  if (d === null || typeof d !== 'object') return '?';
  const o = d as Record<string, unknown>;
  return typeof o['text'] === 'string' ? o['text'] : String(o['year'] ?? '?');
}

const all: Aff[] = [];
for (const raw of items) {
  const p = raw as Record<string, unknown>;
  if (p['status'] !== undefined && p['status'] !== 200) {
    console.log(`\n!! ${String(p['query'] ?? p['originalQuery'])} -> ${String(p['error'])}`);
    continue;
  }
  const who = `${String(p['firstName'] ?? '')} ${String(p['lastName'] ?? '')}`.trim();
  console.log(`\n=== ${who} (${String(p['publicIdentifier'] ?? '?')}) ===`);
  console.log(`    ${String(p['headline'] ?? '')}`);

  for (const e of (p['experience'] as Record<string, unknown>[]) ?? []) {
    const a: Aff = {
      who,
      kind: 'company',
      name: String(e['companyName'] ?? '?'),
      slug: (e['companyUniversalName'] as string) ?? null,
      role: String(e['position'] ?? '?'),
      start: endText(e['startDate']),
      end: endText(e['endDate']),
    };
    all.push(a);
    console.log(`  work  ${a.name} [${a.slug ?? 'no-slug'}] — ${a.role} (${a.start} → ${a.end})`);
  }
  for (const e of (p['education'] as Record<string, unknown>[]) ?? []) {
    const a: Aff = {
      who,
      kind: 'school',
      name: String(e['schoolName'] ?? '?'),
      slug: (e['schoolId'] as string) ?? null,
      role: [e['degree'], e['fieldOfStudy']].filter(Boolean).join(' ') || '—',
      start: endText(e['startDate']),
      end: endText(e['endDate']),
    };
    all.push(a);
    console.log(`  study ${a.name} [id ${a.slug ?? '?'}] — ${a.role} (${a.start} → ${a.end})`);
  }
}

const people = [...new Set(all.map((a) => a.who))];
console.log('\n=== shared entities ===');
if (people.length < 2) {
  console.log('need two successful profiles to compare');
} else {
  const key = (a: Aff): string => `${a.kind}:${(a.slug ?? a.name).toLowerCase()}`;
  const byPerson = new Map<string, Set<string>>();
  for (const a of all) {
    const s = byPerson.get(a.who) ?? new Set<string>();
    s.add(key(a));
    byPerson.set(a.who, s);
  }
  const [x, y] = people as [string, string];
  const shared = [...(byPerson.get(x) ?? [])].filter((k) => byPerson.get(y)?.has(k));
  if (shared.length === 0) {
    console.log('none — no entity appears on both profiles');
  } else {
    for (const k of shared) {
      console.log(`\n  ${k}`);
      for (const a of all.filter((z) => key(z) === k)) {
        console.log(`    ${a.who}: ${a.role} (${a.start} → ${a.end})`);
      }
    }
  }
}
lap('done');
