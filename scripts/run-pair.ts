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
import { existsSync, readFileSync } from 'node:fs';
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

const [ourProfile, ...targetProfiles] = process.argv.slice(2);
if (!ourProfile || targetProfiles.length === 0) {
  console.error('usage: npx tsx scripts/run-pair.ts <our-profile-url> <target-profile-url> [more targets...]');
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

/**
 * Curated name -> domain overrides, consulted before Apollo's company-name
 * search. See data/company-domains.json for why this exists: Apollo's name
 * search cannot find Brex or ServiceNow, and without a domain there is no
 * headcount, and without a headcount the size factor goes neutral and inflates
 * every shared-employer edge at a large company.
 */
const domainOverrides: Record<string, string> = Object.fromEntries(
  Object.entries(
    JSON.parse(readFileSync('data/company-domains.json', 'utf8')) as Record<string, unknown>,
  )
    .filter(([k, v]) => !k.startsWith('_') && typeof v === 'string')
    .map(([k, v]) => [normalizeEntityName(k), v as string]),
);

/**
 * Employees at a company, from a domain-keyed Apollo people search.
 *
 * `estimated_num_employees` is preferred but frequently absent — it lives on a
 * person's `organization` object, which brex.com's results do not carry at all.
 * `pagination.total_entries` is the fallback: it counts Apollo's records rather
 * than current staff, so it runs high (2,431 records against an estimated 1,800
 * for Ramco; 12 against 7 for Huntd). That bias is the safe direction — a larger
 * denominator scores an overlap lower, so the fallback errs toward caution
 * rather than toward manufactured closeness.
 */
async function headcountForDomain(domain: string): Promise<number | null> {
  const raw = (await apollo.search(
    peopleSearchBody({ domain, page: 1 }),
    `headcount ${domain}`,
  )) as Record<string, unknown>;
  const people = (raw['people'] ?? []) as Array<Record<string, unknown>>;
  const org = (people[0]?.['organization'] ?? {}) as Record<string, unknown>;
  const est = org['estimated_num_employees'];
  if (typeof est === 'number' && est > 0) return est;
  const pag = (raw['pagination'] ?? {}) as Record<string, unknown>;
  const entries = pag['total_entries'];
  return typeof entries === 'number' && entries > 0 ? entries : null;
}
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

// One actor run for every profile. The ~8-15s actor startup dominates and is paid
// per run regardless of payload, so batching beats concurrency here: N urls in one
// run costs one startup, N concurrent runs cost N.
lap(`scraping ${1 + targetProfiles.length} profiles in one actor run`);
const profiles = await harvest.profiles([ourProfile, ...targetProfiles]);

const bySlug = new Map<string, Record<string, unknown>>();
for (const p of profiles) {
  const o = rec(p);
  const slug = canonicalSlug(typeof o['linkedinUrl'] === 'string' ? o['linkedinUrl'] : null);
  if (slug) bySlug.set(slug, o);
}

const ourSlug = canonicalSlug(ourProfile);
if (!ourSlug) {
  console.error(`not a LinkedIn profile url: ${ourProfile}`);
  process.exit(2);
}

const ourRec = bySlug.get(ourSlug);
if (!ourRec) {
  console.error(`scrape did not return our profile (got: ${[...bySlug.keys()].join(', ')})`);
  process.exit(1);
}

const ourEmployer = employerOf(ourRec);
if (!ourEmployer) {
  console.error('could not derive a company page url from our profile');
  process.exit(1);
}
lap(`our side: ${ourEmployer.name} (${ourEmployer.url})`);

// A target the scrape did not return is reported and dropped, never silently
// treated as "no path" — those are different claims.
const targetRecs: Array<{ slug: string; rec: Record<string, unknown> }> = [];
for (const url of targetProfiles) {
  const slug = canonicalSlug(url);
  if (!slug) {
    console.log(`  ! not a LinkedIn profile url, skipping: ${url}`);
    continue;
  }
  const r = bySlug.get(slug);
  if (!r) {
    console.log(`  ! scrape returned nothing for ${slug}, skipping`);
    continue;
  }
  targetRecs.push({ slug, rec: r });
}
if (targetRecs.length === 0) {
  console.error('no usable targets');
  process.exit(1);
}
lap(`${targetRecs.length} target(s): ${targetRecs.map((t) => t.slug).join(', ')}`);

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
  const override = domainOverrides[normalizeEntityName(name)];
  if (override) {
    const hc = await headcountForDomain(override);
    if (hc !== null) {
      lap(`target headcount ${hc} (${override}, curated domain)`);
      return hc;
    }
  }

  const slug = /\/company\/([^/?;]+)/i.exec(companyUrl)?.[1]?.toLowerCase() ?? null;
  const searchRaw = (await apollo.searchCompanies(name)) as Record<string, unknown>;
  const orgs = (searchRaw['organizations'] ?? []) as Array<Record<string, unknown>>;

  // Slug identity, never the first name-match: Apollo's search for "Huntd"
  // returns "Huntd Recruit", a different company entirely.
  const bySlugHit = orgs.find((o) => {
    const u = typeof o['linkedin_url'] === 'string' ? o['linkedin_url'] : '';
    return /\/company\/([^/?;]+)/i.exec(u)?.[1]?.toLowerCase() === slug;
  });
  const domain = typeof bySlugHit?.['primary_domain'] === 'string' ? bySlugHit['primary_domain'] : null;
  if (!domain) {
    console.log(
      `  ! no domain for ${companyUrl} (Apollo name search missed it, no curated override): ` +
        `its edges will be scored with an unknown size. Add it to data/company-domains.json.`,
    );
    return null;
  }

  const hc = await headcountForDomain(domain);
  if (hc !== null) lap(`target headcount ${hc} (apollo, ${domain})`);
  return hc;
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
        const want = normalizeEntityName(name);
        let domain = domainOverrides[want] ?? null;

        if (!domain) {
          const searchRaw = (await apollo.searchCompanies(name)) as Record<string, unknown>;
          const orgs = (searchRaw['organizations'] ?? []) as Array<Record<string, unknown>>;
          const hit = orgs.find(
            (o) => typeof o['name'] === 'string' && normalizeEntityName(o['name']) === want,
          );
          domain = typeof hit?.['primary_domain'] === 'string' ? hit['primary_domain'] : null;
        }
        if (!domain) {
          console.log(`  ! no domain for "${name}"; its edges keep an unknown size`);
          return null;
        }

        const est = await headcountForDomain(domain);
        if (est === null) return null;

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
// Our own roster once, shared by every target: in the real product this is the
// indexed side, read from the store rather than fetched at all.
lap('fetching our roster');
const ourRaw = await harvest.companyEmployees(ourEmployer.url, app.pruning.smallCompanyMax);
const ourNorm = await normalizeHarvestProfiles(ourRaw, { side: 'internal', aliases, llm, fetchedAt });
lap(`our side ${ourNorm.people.length} people`);

interface TargetOutcome {
  slug: string;
  name: string;
  companyName: string;
  result: ReturnType<typeof rankPaths>;
  names: NameLookup;
  paths: ReturnType<typeof buildPaths>;
  tier: 1 | 2;
}

async function solveTarget(slug: string, targetRec: Record<string, unknown>): Promise<TargetOutcome | null> {
  const employer = employerOf(targetRec);
  if (!employer) {
    console.log(`  ! ${slug}: no company page url on the profile; skipping`);
    return null;
  }

  // TIER 1 — the direct question, answerable from the target's own profile.
  //
  // A one-hop path is "someone on our side shares history with this person
  // personally", and the profile is already in hand from the batch scrape. Only
  // the *two-hop* search needs the target's colleagues, and that roster is the
  // most expensive fetch in the system: 120 Ramco Systems employees took 279
  // seconds against 8 for the scrape. Paying it before checking for a direct path
  // is 30x the latency for an answer already available.
  const [solo, headcount] = await Promise.all([
    normalizeHarvestProfiles([targetRec], { side: 'external', aliases, llm, fetchedAt }),
    headcountOf(employer.name, employer.url),
  ]);
  const target = solo.people[0];
  if (!target) {
    console.log(`  ! ${slug}: could not normalize the profile; skipping`);
    return null;
  }

  const companyAff = target.affiliations.find(
    (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
  );
  if (!companyAff) {
    console.log(`  ! ${slug}: no current company affiliation; skipping`);
    return null;
  }

  const solve = (colleagues: Person[], hc: number, extra: Entity[]) => {
    const entity: Entity = {
      id: companyAff.entityId,
      kind: 'company',
      name: companyAff.entityNameRaw,
      domain: null,
      headcountCurrent: hc,
      parentEntityId: null,
      aliases: [],
    };
    const entityMap = new Map<string, Entity>([[entity.id, entity]]);
    // Shared past employers, so their edges are sized rather than left unknown.
    // Added after the target's own company, which always wins on a collision.
    for (const e of extra) if (!entityMap.has(e.id)) entityMap.set(e.id, e);

    const internal = estimateSizes(ourNorm.people, entityMap, now, cfg.entity.functionShare);
    const externals = estimateSizes([target, ...colleagues], entityMap, now, cfg.entity.functionShare);
    const targetSized = externals.find((pp) => pp.linkedinSlug === slug)!;

    const paths = buildPaths({
      internal,
      target: targetSized,
      targetColleagues: externals.filter((pp) => pp.id !== targetSized.id),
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
  };

  const shared = await resolveSharedHeadcounts(ourNorm.people, [target]);
  let out = solve([], headcount ?? 1, shared);
  let tier: 1 | 2 = 1;
  lap(`${target.name} @ ${employer.name}: tier 1 — ${out.paths.length} direct, ${out.result.shown.length} above floor`);

  // TIER 2 — only when no direct path exists.
  if (out.result.shown.length === 0) {
    lap(`  escalating to ${employer.name} colleagues for two-hop paths`);
    const raw = await harvest.companyEmployees(employer.url, app.pruning.smallCompanyMax);
    const norm = await normalizeHarvestProfiles(raw, { side: 'external', aliases, llm, fetchedAt });
    const colleagues = norm.people.filter((pp) => pp.linkedinSlug !== slug);
    const shared2 = await resolveSharedHeadcounts(ourNorm.people, norm.people);
    out = solve(colleagues, headcount ?? norm.people.length, shared2);
    tier = 2;
    lap(`  tier 2 — ${colleagues.length} colleagues, ${out.paths.length} candidates, ${out.result.shown.length} above floor`);
  }

  return {
    slug, name: target.name, companyName: employer.name,
    result: out.result, names: out.names, paths: out.paths, tier,
  };
}

// Targets run concurrently: each is an independent chain of Apollo and Apify
// calls, and both clients cache and pace internally.
const outcomes = (await Promise.all(
  targetRecs.map(({ slug, rec: r }) => solveTarget(slug, r)),
)).filter((o): o is TargetOutcome => o !== null);

for (const o of outcomes) {
  console.log('\n' + '='.repeat(72));
  console.log(`${ourEmployer.name} → ${o.name} at ${o.companyName}   [tier ${o.tier}]`);
  console.log('='.repeat(72));
  console.log(renderResult(o.result, o.names));
  console.log(`\ncandidates considered: ${o.result.totalConsidered} | shown: ${o.result.shown.length} | champions: ${o.result.championCount}`);
  if (o.result.collapsed.length > 0) {
    for (const g of o.result.collapsed) {
      console.log(`  collapsed: ${g.count} via ${g.entityName} (best ${g.topScore.toFixed(3)})`);
    }
  }
  if (o.result.shown.length === 0 && o.paths.length > 0) {
    console.log('best candidates below the display floor:');
    for (const pp of o.paths.slice(0, 8)) {
      const e = pp.edges[0]!;
      const ev = e.evidence;
      const label = ev.kind === 'entity' ? `${ev.entityName} (${ev.entityKind}, size ${String(ev.sizeEst)})` : ev.kind;
      console.log(`  ${pp.score.toFixed(4)}  ${o.names.get(e.fromPersonId)} -> ${o.names.get(e.toPersonId)}  via ${label}`);
    }
  }
}
console.log('='.repeat(72));
lap('done');
