/**
 * The whole product from two profile urls and nothing else.
 *
 *   npx tsx scripts/run-pair.ts <our-profile-url> <target-profile-url>
 *
 * Both companies are derived from the profiles themselves — the company slug is
 * taken from the profile's own current position, never guessed from a name (see
 * docs/provider-shapes.md: `company/itshuntd` failed, `company/huntd` from an
 * employee's profile worked, and Apollo's name search returned the wrong
 * company outright).
 *
 * Everything that can overlap does: both profiles arrive in one actor run, then
 * both employee rosters are fetched concurrently.
 */
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { loadAliases, normalizeEntityName } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { ApolloClient, peopleSearchBody } from '../src/providers/apollo.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { buildPaths } from '../src/path/build.js';
import { rankPaths } from '../src/path/rank.js';
import { renderResult, type NameLookup } from '../src/path/render.js';
import { canonicalSlug } from '../src/identity.js';
import type { Entity, Person } from '../src/types.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const [ourProfile, targetProfile] = process.argv.slice(2);
if (!ourProfile || !targetProfile) {
  console.error('usage: npx tsx scripts/run-pair.ts <our-profile-url> <target-profile-url>');
  process.exit(2);
}

const t0 = Date.now();
const lap = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const app = loadAppConfig();
const cfg = loadScoringConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({
  token: requireEnv('HARVEST_API_KEY'), cache, pollIntervalMs: 3000, maxPolls: 200,
});
const apollo = new ApolloClient({
  cookie: requireEnv('APOLLO_COOKIE'),
  csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
  cache,
  minDelayMs: app.pacing.minDelayMs,
  jitterMs: app.pacing.jitterMs,
});
const llm = new LlmClient({
  deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const now = { year: 2026, month: 7 };
const fetchedAt = new Date().toISOString();

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** The company page url and display name from a profile's current position. */
function employerOf(profile: Record<string, unknown>): { url: string; name: string } | null {
  const candidates = [...arr(profile['currentPosition']), ...arr(profile['experience'])];
  for (const raw of candidates) {
    const p = rec(raw);
    const url = p['companyLinkedinUrl'];
    const name = p['companyName'];
    if (typeof url === 'string' && url.trim() !== '') {
      return { url: url.trim(), name: typeof name === 'string' ? name : '(unnamed)' };
    }
  }
  return null;
}

// One actor run for both profiles: the ~15s actor startup dominates, so batching
// beats running two concurrently.
lap('scraping both profiles in one actor run');
const profiles = await harvest.profiles([ourProfile, targetProfile]);

const bySlug = new Map<string, Record<string, unknown>>();
for (const p of profiles) {
  const o = rec(p);
  const slug = canonicalSlug(typeof o['linkedinUrl'] === 'string' ? o['linkedinUrl'] : null);
  if (slug) bySlug.set(slug, o);
}

const ourSlug = canonicalSlug(ourProfile);
const targetSlug = canonicalSlug(targetProfile);
if (!ourSlug || !targetSlug) {
  console.error('one of the inputs is not a LinkedIn profile url');
  process.exit(2);
}

const ourRec = bySlug.get(ourSlug);
const targetRec = bySlug.get(targetSlug);
if (!ourRec || !targetRec) {
  console.error(`scrape did not return both profiles (got: ${[...bySlug.keys()].join(', ')})`);
  process.exit(1);
}

const ourEmployer = employerOf(ourRec);
const targetEmployer = employerOf(targetRec);
if (!ourEmployer || !targetEmployer) {
  console.error('could not derive a company page url from one of the profiles');
  process.exit(1);
}
lap(`our side: ${ourEmployer.name} (${ourEmployer.url})`);
lap(`target:   ${targetEmployer.name} (${targetEmployer.url})`);

/**
 * The target company's true headcount, from Apollo.
 *
 * This cannot be taken from the number of people the roster fetch returned, and
 * getting that wrong swings the score more than any other single input. Size is
 * the whole basis of how much a shared affiliation is worth: two people at an
 * 8-person startup is near-proof they knew each other, two people at a
 * 1,800-person enterprise is barely evidence. Ramco Systems measured live at
 * `estimated_num_employees: 1800` while the capped roster held 120 — reading
 * headcount off the roster scored a 1,800-person company as if it had ~69.
 *
 * `estimated_num_employees` is absent from the company-search endpoint, so the
 * value comes from a one-page people search. `total_entries` is the fallback,
 * being a count of Apollo's own records rather than an estimate of the company
 * (2,431 records against 1,800 employees for Ramco).
 */
async function headcountOf(name: string, companyUrl: string): Promise<number | null> {
  const slug = /\/company\/([^/?;]+)/i.exec(companyUrl)?.[1]?.toLowerCase() ?? null;
  const searchRaw = (await apollo.searchCompanies(name)) as Record<string, unknown>;
  const orgs = (searchRaw['organizations'] ?? []) as Array<Record<string, unknown>>;

  // Slug identity, never the first name-match: Apollo's search for "Huntd"
  // returns "Huntd Recruit", a different company entirely.
  const bySlug = orgs.find((o) => {
    const u = typeof o['linkedin_url'] === 'string' ? o['linkedin_url'] : '';
    return /\/company\/([^/?;]+)/i.exec(u)?.[1]?.toLowerCase() === slug;
  });
  const domain = typeof bySlug?.['primary_domain'] === 'string' ? bySlug['primary_domain'] : null;
  if (!domain) {
    console.log(`  ! no Apollo domain matched ${companyUrl}; size will fall back to roster count`);
    return null;
  }

  const peopleRaw = (await apollo.search(
    peopleSearchBody({ domain, page: 1 }),
    `headcount ${domain}`,
  )) as Record<string, unknown>;
  const people = (peopleRaw['people'] ?? []) as Array<Record<string, unknown>>;
  const org = (people[0]?.['organization'] ?? {}) as Record<string, unknown>;
  const est = org['estimated_num_employees'];
  if (typeof est === 'number' && est > 0) {
    lap(`target headcount ${est} (apollo, ${domain})`);
    return est;
  }
  const total = (peopleRaw['pagination'] ?? {}) as Record<string, unknown>;
  const entries = total['total_entries'];
  if (typeof entries === 'number' && entries > 0) {
    lap(`target headcount ~${entries} (apollo record count, ${domain})`);
    return entries;
  }
  return null;
}

/**
 * Headcounts for the companies a path might actually run through.
 *
 * Sizing only the target's current employer leaves every *past* shared employer
 * at `size unknown`, which is the neutral 0.85 factor — and past employers are
 * where most paths live. Measured: Mohan Sundar and the target overlapped at
 * HackerRank for 5 months, scored with no size at all, while Apollo has
 * HackerRank exactly (hackerrank.com). Size is the dominant term in the entity
 * scorer, so leaving it unknown discards the main thing that separates "two of
 * eight people" from "two of two thousand".
 *
 * Only the intersection is looked up: a company one side alone worked at can
 * never carry a shared edge, so its size is never needed. That keeps this to a
 * couple of requests.
 *
 * Matching is by exact normalized name, and declines otherwise. There is no
 * company slug on a normalized affiliation to match on, and a loose match here
 * is worse than no match: attaching the wrong company's headcount silently
 * rescores the edge. Apollo's search for "ServiceNow" returns only "ServiceNow
 * AI Research" and "ServiceNow Early Careers", and declining is the right
 * answer there.
 */
async function resolveSharedHeadcounts(ours: Person[], theirs: Person[]): Promise<Entity[]> {
  const companiesOf = (people: Person[]): Map<string, string> => {
    const m = new Map<string, string>();
    for (const p of people) {
      for (const a of p.affiliations) {
        if (a.entityKind === 'company' && a.entityNameRaw.trim() !== '') m.set(a.entityId, a.entityNameRaw);
      }
    }
    return m;
  };

  const oursCos = companiesOf(ours);
  const theirsCos = companiesOf(theirs);
  const shared = [...theirsCos.entries()].filter(([id]) => oursCos.has(id));
  if (shared.length === 0) return [];

  lap(`resolving headcount for ${shared.length} shared compan${shared.length === 1 ? 'y' : 'ies'}`);

  const resolved = await Promise.all(
    shared.map(async ([id, name]): Promise<Entity | null> => {
      try {
        const searchRaw = (await apollo.searchCompanies(name)) as Record<string, unknown>;
        const orgs = (searchRaw['organizations'] ?? []) as Array<Record<string, unknown>>;
        const want = normalizeEntityName(name);
        const hit = orgs.find(
          (o) => typeof o['name'] === 'string' && normalizeEntityName(o['name']) === want,
        );
        const domain = typeof hit?.['primary_domain'] === 'string' ? hit['primary_domain'] : null;
        if (!domain) return null;

        const peopleRaw = (await apollo.search(
          peopleSearchBody({ domain, page: 1 }),
          `headcount ${domain}`,
        )) as Record<string, unknown>;
        const people = (peopleRaw['people'] ?? []) as Array<Record<string, unknown>>;
        const org = (people[0]?.['organization'] ?? {}) as Record<string, unknown>;
        const est = org['estimated_num_employees'];
        if (typeof est !== 'number' || est <= 0) return null;

        lap(`  ${name}: ${est} (${domain})`);
        return {
          id, kind: 'company', name, domain,
          headcountCurrent: est, parentEntityId: null, aliases: [],
        };
      } catch {
        // A miss on one shared company must not sink the lookup; that edge simply
        // keeps its honest unknown size.
        return null;
      }
    }),
  );
  return resolved.filter((e): e is Entity => e !== null);
}

// TIER 1 — the direct question, answerable from the target's own profile.
//
// A one-hop path is "someone on our side shares history with the target
// personally". The target's profile is already in hand from the scrape above, so
// this costs nothing beyond our own roster, which in the real product is indexed
// once and read from the store. Only the *two-hop* search needs the target's
// colleagues, and that roster is the single most expensive fetch in the system:
// measured live, 120 Ramco Systems employees took 279 seconds against 8 seconds
// for the profile scrape. Paying it before checking whether a direct path exists
// is 30x the latency for an answer already available.
lap('tier 1: our roster + the target profile + apollo headcount, concurrently');
const [ourRaw, targetSolo, targetHeadcount] = await Promise.all([
  harvest.companyEmployees(ourEmployer.url, app.pruning.smallCompanyMax),
  normalizeHarvestProfiles([targetRec], { side: 'external', aliases, llm, fetchedAt }),
  headcountOf(targetEmployer.name, targetEmployer.url),
]);
const ourNorm = await normalizeHarvestProfiles(ourRaw, { side: 'internal', aliases, llm, fetchedAt });
lap(`our side ${ourNorm.people.length} people, target profile normalized`);

let target = targetSolo.people[0];
if (!target) {
  console.error(`could not normalize the target profile ${targetSlug}`);
  process.exit(1);
}

// Colleagues stay empty until tier 2 proves they are needed.
const targetNorm: { people: Person[] } = { people: [target] };

const targetCompanyAff = target.affiliations.find(
  (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
);
if (!targetCompanyAff) {
  console.error('target has no current company affiliation');
  process.exit(1);
}

/** Rank and render one tier's worth of people. */
function solve(colleagues: Person[], headcount: number, extra: Entity[] = []): {
  result: ReturnType<typeof rankPaths>;
  names: NameLookup;
  paths: ReturnType<typeof buildPaths>;
} {
  const entity: Entity = {
    id: targetCompanyAff!.entityId,
    kind: 'company',
    name: targetCompanyAff!.entityNameRaw,
    domain: null,
    headcountCurrent: headcount,
    parentEntityId: null,
    aliases: [],
  };
  const entityMap = new Map<string, Entity>([[entity.id, entity]]);
  // Shared past employers, so their edges are sized rather than left unknown.
  // Registered after the target's own company so that entity always wins if a
  // shared lookup happened to resolve the same id.
  for (const e of extra) if (!entityMap.has(e.id)) entityMap.set(e.id, e);
  const internal = estimateSizes(ourNorm.people, entityMap, now, cfg.entity.functionShare);
  const externals = estimateSizes([target!, ...colleagues], entityMap, now, cfg.entity.functionShare);
  const targetSized = externals.find((p) => p.linkedinSlug === targetSlug)!;

  const paths = buildPaths({
    internal,
    target: targetSized,
    targetColleagues: externals.filter((p) => p.id !== targetSized.id),
    entity,
    now,
    ttlDays: app.ttlDays,
    cfg,
  });
  const result = rankPaths(paths, {
    floor: app.displayFloor,
    suppress: new Map(),
    maxPerChampion: cfg.maxPathsPerChampion,
  });
  const names: NameLookup = new Map<string, string>();
  for (const pp of [...internal, ...externals]) names.set(pp.id, pp.name);
  return { result, names, paths };
}

const sharedEntities = await resolveSharedHeadcounts(ourNorm.people, [target]);
let { result, names, paths } = solve([], targetHeadcount ?? 1, sharedEntities);
lap(`tier 1: ${paths.length} direct candidates, ${result.shown.length} above the floor`);

// TIER 2 — only when no direct path exists. This is where the expensive roster
// fetch lives, and it is skipped entirely whenever tier 1 already answered.
if (result.shown.length === 0) {
  lap(`tier 1 found nothing; escalating to ${targetEmployer.name} colleagues for two-hop paths`);
  const targetRaw = await harvest.companyEmployees(targetEmployer.url, app.pruning.smallCompanyMax);
  lap(`target side ${targetRaw.length} raw`);
  const targetNorm = await normalizeHarvestProfiles(targetRaw, {
    side: 'external', aliases, llm, fetchedAt,
  });
  lap(`normalized ${targetNorm.people.length} colleagues (skipped ${targetNorm.skipped})`);
  const colleagues = targetNorm.people.filter((p) => p.linkedinSlug !== targetSlug);
  const shared2 = await resolveSharedHeadcounts(ourNorm.people, targetNorm.people);
  ({ result, names, paths } = solve(colleagues, targetHeadcount ?? targetNorm.people.length, shared2));
  lap(`tier 2: ${paths.length} candidates, ${result.shown.length} above the floor`);
} else {
  lap('tier 1 answered — skipped the colleague roster entirely');
}

console.log('\n' + '='.repeat(72));
console.log(`${ourEmployer.name} → ${target.name} at ${targetEmployer.name}`);
console.log('='.repeat(72));
console.log(renderResult(result, names));
console.log('='.repeat(72));

console.log(`\ncandidates considered: ${result.totalConsidered}`);
console.log(`shown: ${result.shown.length} | champions: ${result.championCount}`);
if (result.collapsed.length > 0) {
  console.log('collapsed weak groups:');
  for (const g of result.collapsed) console.log(`  ${g.count} via ${g.entityName} (best ${g.topScore.toFixed(3)})`);
}
if (result.shown.length === 0 && paths.length > 0) {
  console.log('\nbest candidates below the display floor:');
  for (const pp of paths.slice(0, 10)) {
    const e = pp.edges[0]!;
    const ev = e.evidence;
    const label = ev.kind === 'entity' ? `${ev.entityName} (${ev.entityKind}, size ${String(ev.sizeEst)})` : ev.kind;
    console.log(`  ${pp.score.toFixed(4)}  ${names.get(e.fromPersonId)} -> ${names.get(e.toPersonId)}  via ${label}`);
  }
}
lap('done');
