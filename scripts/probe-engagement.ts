/**
 * Scratch probe: do any of the target list engage with our own team's posts?
 *
 * `harvestapi~linkedin-profile-posts` takes PROFILE urls and can return each post together
 * with its reactions and comments, so the two-stage "posts then engagers" pipeline is not
 * needed. Priced per post.
 */
import { existsSync, readFileSync } from 'node:fs';
import { HarvestClient } from '../src/providers/harvest.js';
import { DiskCache } from '../src/providers/cache.js';
import { requireEnv } from '../src/config.js';
import { readTargets } from '../src/pipeline/targets-csv.js';
import { canonicalSlug } from '../src/identity.js';
import { PersonIndex } from '../src/person-index.js';
import { globSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
const cache = new DiskCache('cache');
const client = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 3000, maxPolls: 300 });

const profiles = process.argv.slice(2).filter((a) => a.includes('linkedin.com'));
const raw = await client.runActor('harvestapi~linkedin-profile-posts', {
  targetUrls: profiles,
  maxPosts: 10,
  postedLimit: 'year',
  scrapeReactions: true,
  maxReactions: 60,
  scrapeComments: true,
  maxComments: 30,
}, `${profiles.length} profiles' posts`);

console.log(`posts returned: ${raw.length}`);

// Matched on the LINKEDIN INTERNAL ID, not the vanity slug.
//
// An engagement record identifies its actor by the opaque urn id and builds a url from it —
// "linkedin.com/in/ACoAAAKMjY8BiCUWN1CZogwtwWMejMW4ag9Ifs0" — so slug matching can never
// succeed and reports a confident zero. Every scraped profile carries the same id (100% of
// 400 checked), which makes this an exact join rather than a guess.
const { rows } = readTargets(readFileSync('devin-factory-users-merged.csv', 'utf8'));
const wantSlug = new Map<string, string>();
for (const r of rows) {
  const s = canonicalSlug(r.linkedinUrl);
  if (s !== null) wantSlug.set(s, `${r.name} @ ${r.company}`);
}
// The slug -> internal-id map is built from the PROFILE CACHE, not the store.
//
// `run-batch` does not persist its targets, so the store held only 1,880 externals — mostly
// stage-2 bridges — and just 197 of the 4,426 targets could be joined. A zero result on 4.5%
// of the list is not an answer. Every profile ever scraped is on disk with both its
// publicIdentifier and its urn id, so the full join is free.
const index = new PersonIndex<string>();
let cached = 0;
for (const file of globSync('cache/**/*.json')) {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
  for (const it of (Array.isArray(parsed) ? parsed : [parsed])) {
    if (it === null || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const pid = o['publicIdentifier'];
    const id = o['id'];
    if (typeof pid !== 'string' || typeof id !== 'string') continue;
    cached += 1;
    const label = wantSlug.get(pid.toLowerCase());
    // Registered under BOTH the urn and the slug, because an engagement record carries only
    // the urn while the CSV carries only the slug.
    if (label !== undefined) index.add({ linkedinId: id, linkedinSlug: pid }, label);
  }
}
console.log(`cache: ${cached} profile records indexed against ${wantSlug.size} target rows`);

let reactions = 0, comments = 0;
const hits: string[] = [];
for (const p of raw) {
  const o = p as Record<string, unknown>;
  const author = ((o['author'] ?? {}) as Record<string, unknown>)['name'] ?? '?';
  for (const [field, kind] of [['reactions', 'reaction'], ['comments', 'comment']] as const) {
    const list = Array.isArray(o[field]) ? (o[field] as Record<string, unknown>[]) : [];
    if (kind === 'reaction') reactions += list.length; else comments += list.length;
    for (const e of list) {
      const actor = (e['actor'] ?? e['author'] ?? e) as Record<string, unknown>;
      const found = index.find(
        typeof actor['id'] === 'string' ? actor['id']
          : typeof actor['linkedinUrl'] === 'string' ? actor['linkedinUrl'] : null,
      );
      if (found !== undefined) hits.push(`${kind.toUpperCase()}  ${found}  on a post by ${String(author)}`);
    }
  }
}
console.log(`engagers seen: ${reactions} reactions, ${comments} comments`);
for (const line of index.report('engager join', 0.0)) console.log(`  ${line}`);
console.log(`\nTARGET-LIST HITS: ${hits.length}`);
for (const h of [...new Set(hits)]) console.log(`   ${h}`);
if (raw.length > 0 && reactions + comments === 0) {
  console.log('\n(no engagement returned — check the field names on a raw post)');
  console.log(Object.keys((raw[0] ?? {}) as object).join(', '));
}
