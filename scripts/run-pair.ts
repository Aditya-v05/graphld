/**
 * The whole product from two profile urls and nothing else.
 *
 *   npx tsx scripts/run-pair.ts <our-profile-url> <target-profile-url>
 *
 * Companies are derived from the profiles themselves: the company page url comes
 * from the profile's own current position, never guessed from a name (see
 * docs/provider-shapes.md — `company/itshuntd` failed where `company/huntd` from
 * an employee's profile worked, and Apollo's name search returns the wrong
 * company outright). Domains and headcounts then come from those pages via
 * harvestapi/linkedin-company, so Apollo is not involved at all.
 *
 * Everything that can overlap does: both profiles arrive in one actor run, then
 * both employee rosters are fetched concurrently.
 */
import { existsSync, readFileSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadScoringConfig } from '../src/score/config.js';
import { isRecruitingPage, loadAliases, normalizeEntityName } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { companyEntities, isInvestorFirm, toCompanyDetails } from '../src/normalize/company.js';
import { estimateSizes } from '../src/normalize/unitsize.js';
import { buildPaths } from '../src/path/build.js';
import { rankPaths } from '../src/path/rank.js';
import { findBestPaths } from '../src/path/search.js';
import { isInvestorRole } from '../src/normalize/roles.js';
import { chooseEnrichment } from '../src/pipeline/lookup.js';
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
  const found: Array<{ url: string; name: string }> = [];
  for (const raw of [...arr(profile['currentPosition']), ...arr(profile['experience'])]) {
    const p = rec(raw);
    const url = p['companyLinkedinUrl'];
    const name = p['companyName'];
    if (typeof url === 'string' && url.trim() !== '') {
      found.push({ url: url.trim(), name: typeof name === 'string' ? name : '(unnamed)' });
    }
  }
  if (found.length === 0) return null;
  // Skip recruiting pages: see isRecruitingPage. A jobs page's headcount is its
  // follower count and its colleagues are not colleagues.
  return found.find((f) => !isRecruitingPage(f.name)) ?? found[0]!;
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
 * Company pages appearing in these raw profiles' histories, keyed by LinkedIn
 * company slug.
 *
 * Read from the raw records rather than from normalized affiliations because an
 * `Affiliation` keeps no company url — only a resolved entity id. Keying by slug
 * also makes the two sides directly intersectable: the slug is LinkedIn's own
 * identifier, so it needs no name matching and no alias resolution.
 */
/**
 * Every company-page url seen in the raw data, keyed by normalized company name.
 *
 * Needed because a normalized `Affiliation` keeps only a resolved entity id, not the
 * url it came from — and tier 3 has to fetch an investor's EMPLOYER roster, which
 * means turning a company name back into a page url.
 */
const urlByCompanyName = new Map<string, string>();

function companyPagesOf(raws: unknown[]): Map<string, { url: string; name: string }> {
  const out = new Map<string, { url: string; name: string }>();
  for (const raw of raws) {
    const o = rec(raw);
    for (const src of ['experience', 'currentPosition'] as const) {
      for (const e of arr(o[src])) {
        const pos = rec(e);
        const url = pos['companyLinkedinUrl'];
        if (typeof url !== 'string' || url.trim() === '') continue;
        const slug = /\/company\/([^/?;]+)/i.exec(url)?.[1]?.toLowerCase();
        if (!slug || out.has(slug)) continue;
        const nm = pos['companyName'];
        const label = typeof nm === 'string' ? nm : slug;
        out.set(slug, { url: url.trim(), name: label });
        const key = normalizeEntityName(label);
        if (key !== '' && !urlByCompanyName.has(key)) urlByCompanyName.set(key, url.trim());
      }
    }
  }
  return out;
}

// Our own roster once, shared by every target: in the real product this is the
// indexed side, read from the store rather than fetched at all.
lap('fetching our roster');
const ourRaw = await harvest.companyEmployees(ourEmployer.url, app.pruning.smallCompanyMax);
const ourNorm = await normalizeHarvestProfiles(ourRaw, { side: 'internal', aliases, llm, fetchedAt });
lap(`our side ${ourNorm.people.length} people`);

// One bulk company-page call for everything that could matter: our own company,
// each target's, and every company appearing on both sides. Intersecting first
// keeps the batch small — a company only one side worked at can never carry a
// shared edge, so its size is never needed.
const ourPages = companyPagesOf(ourRaw);
const targetPages = new Map<string, { url: string; name: string }>();
for (const { rec: r } of targetRecs) {
  for (const [slug, v] of companyPagesOf([r])) targetPages.set(slug, v);
}
const wanted = new Map<string, { url: string; name: string }>();
wanted.set(
  /\/company\/([^/?;]+)/i.exec(ourEmployer.url)?.[1]?.toLowerCase() ?? 'ours',
  { url: ourEmployer.url, name: ourEmployer.name },
);
for (const [slug, v] of targetPages) {
  if (ourPages.has(slug)) wanted.set(slug, v);
}
for (const { rec: r } of targetRecs) {
  const emp = employerOf(r);
  if (emp) wanted.set(/\/company\/([^/?;]+)/i.exec(emp.url)?.[1]?.toLowerCase() ?? emp.name, emp);
}

lap(`resolving ${wanted.size} company page(s) in one bulk call`);
const companyRaw = await harvest.companyDetails([...wanted.values()].map((v) => v.url));
const companyMap = companyEntities(companyRaw, aliases);
lap(`resolved ${companyRaw.length}/${wanted.size} company page(s)`);
{
  const seen = new Set<string>();
  for (const e of companyMap.values()) {
    if (e.domain === null || seen.has(e.domain)) continue;
    seen.add(e.domain);
    lap(`  ${e.name}: ${e.headcountCurrent ?? '?'} employees (${e.domain})`);
  }
}

/**
 * Hop ceiling.
 *
 * Three, because beyond that a path stops being an introduction. "My colleague knows
 * someone who knows someone who knows the target" is a description of a social network,
 * not a route anybody will actually walk. Three covers the shape that motivated deep
 * search at all — Adrià -> Íñigo -> Luis -> Conor, our investor to his fund colleague to
 * the target's board — and stops there.
 *
 * The score already discourages length on its own, since every edge probability is below
 * 1, so this is a statement about usefulness rather than about arithmetic.
 */
const MAX_HOPS = 3;

interface TargetOutcome {
  slug: string;
  name: string;
  companyName: string;
  result: ReturnType<typeof rankPaths>;
  names: NameLookup;
  paths: ReturnType<typeof buildPaths>;
  tier: 1 | 2 | 3;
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
  const solo = await normalizeHarvestProfiles([targetRec], { side: 'external', aliases, llm, fetchedAt });
  const target = solo.people[0];
  if (!target) {
    console.log(`  ! ${slug}: could not normalize the profile; skipping`);
    return null;
  }

  // A target between jobs still has shared history worth finding. Deepak Uppal
  // left Slack in April 2023 and lists nothing since, and skipping him lost every
  // DIRECT path to him — which is most of the value. Only the two-hop search needs
  // a current employer, to find colleagues.
  const companyAff =
    target.affiliations.find((a) => a.entityKind === 'company' && a.interval.end.kind === 'current') ??
    target.affiliations.find((a) => a.entityKind === 'company') ??
    null;
  if (companyAff === null) {
    console.log(`  ! ${slug}: no company history at all; skipping`);
    return null;
  }
  const hasCurrentEmployer = target.affiliations.some(
    (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
  );
  if (!hasCurrentEmployer) {
    console.log(`  ! ${slug}: lists no current employer — direct paths only, no colleague search`);
  }

  const solve = (colleagues: Person[]) => {
    // Every resolved company page, plus a fallback record for the target's own
    // employer in case its page did not resolve — buildPaths needs the entity.
    const entityMap = new Map<string, Entity>(companyMap);
    const entity: Entity =
      entityMap.get(companyAff.entityId) ?? {
        id: companyAff.entityId,
        kind: 'company',
        name: companyAff.entityNameRaw,
        domain: null,
        headcountCurrent: null,
        parentEntityId: null,
        aliases: [],
      };
    entityMap.set(entity.id, entity);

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
      limit: app.defaultLimit,
      suppress: new Map(),
      maxPerChampion: cfg.maxPathsPerChampion,
    });
    const names: NameLookup = new Map<string, string>();
    for (const pp of [...internal, ...externals]) names.set(pp.id, pp.name);
    return { result, names, paths };
  };

  let out = solve([]);
  let tier: 1 | 2 | 3 = 1;
  let tier2Colleagues: Person[] = [];
  lap(`${target.name} @ ${employer.name}: tier 1 — ${out.paths.length} direct, ${out.result.shown.length} above floor`);

  // TIER 2 — only when no direct path exists, and only when there is a current
  // employer whose colleagues could bridge.
  if (out.result.shown.length === 0 && hasCurrentEmployer) {
    // Guard the expensive fetch by the same rule the product uses. Without it a
    // large company's roster is pulled at ~1 profile/second: 120 Ramco Systems
    // employees took 279 seconds, and this script previously did that
    // unconditionally.
    const hc = companyMap.get(companyAff.entityId)?.headcountCurrent ?? null;
    const strategy = chooseEnrichment({
      headcount: hc,
      rosterSize: 0,
      companyUrl: employer.url,
      smallCompanyMax: app.pruning.smallCompanyMax,
    });
    if (strategy !== 'whole_roster') {
      lap(`  ${employer.name} has ~${String(hc ?? '?')} employees — too large to fetch whole; stopping at tier 1`);
      return { slug, name: target.name, companyName: employer.name, result: out.result, names: out.names, paths: out.paths, tier: 1 };
    }
    lap(`  escalating to ${employer.name} colleagues for two-hop paths`);
    const raw = await harvest.companyEmployees(employer.url, app.pruning.smallCompanyMax);
    const norm = await normalizeHarvestProfiles(raw, { side: 'external', aliases, llm, fetchedAt });
    const colleagues = norm.people.filter((pp) => pp.linkedinSlug !== slug);
    tier2Colleagues = colleagues;
    out = solve(colleagues);
    tier = 2;
    lap(`  tier 2 — ${colleagues.length} colleagues, ${out.paths.length} candidates, ${out.result.shown.length} above floor`);
  }

  // TIER 3 — expand the graph through investors, then search for paths of any length.
  //
  // The bounded expansion. Someone holding an investment or board seat is a member of
  // a fund, and a fund's other partners sit on other portfolio boards — which is a
  // genuine warm route that no amount of searching finds, because the fund's staff
  // are in no roster we fetch. Measured: Íñigo Laucirica is in Enginy's roster as
  // "Seed Investor @ Enginy", his employer is Samaipata, and Samaipata's Luis Garay
  // is a "Board Member @ Nory" — the exact bridge to Nory's founder.
  //
  // Only the EMPLOYERS of investor-role holders are expanded, never every company in
  // every history. That keeps the fetch count proportional to the number of investors
  // we already hold rather than to the size of the graph.
  // Which companies to expand, and why.
  //
  // Expansion exists because searching deeper finds nothing when the bridging person is
  // in no roster we fetch. Three rules, each bounded by something small, because the
  // naive version — every company in every history — is unbounded and was already shown
  // to cost 781 seconds and contribute nothing.
  //
  // Deliberately NOT a rule: "any shared past employer". If both sides worked somewhere,
  // they already match there directly and no expansion is needed. Expanding it would only
  // add third parties at that company, at the cost of a roster per past employer across
  // our whole side.
  const expansionTargets = new Map<string, { why: string; rule: string }>();
  const addTarget = (name: string, why: string, rule: string): void => {
    const url = urlByCompanyName.get(normalizeEntityName(name)) ?? null;
    if (url === null || expansionTargets.has(url)) return;
    expansionTargets.set(url, { why, rule });
  };

  for (const p of [...ourNorm.people, target]) {
    const holdsRelationshipRole = p.affiliations.some(
      (a) => a.entityKind === 'company_cohort' && /investors and board/i.test(a.entityId),
    );

    for (const a of p.affiliations) {
      if (a.entityKind !== 'company') continue;

      // RULE 1 — the employer of somebody holding an investment or board seat. Their
      // colleagues at that fund sit on other portfolio boards, which is how Samaipata
      // connected Enginy to Nory. Gated below on the employer actually being a fund.
      if (holdsRelationshipRole && a.interval.end.kind === 'current' && !isInvestorRole(a.roleRaw)) {
        addTarget(a.entityNameRaw, `${p.name} @ ${a.entityNameRaw}`, 'investor_fund');
      }

      // RULE 2 was "a company where one of OUR people holds a board or advisory seat",
      // and it is DELIBERATELY ABSENT after being built and measured.
      //
      // The reasoning was that people at that company are reachable through the seat. The
      // flaw is that it is bounded by nothing useful: Íñigo Laucirica alone sits on seven
      // boards, and he is one of 95 people on our side. It queued eleven rosters — Dcycle
      // 62, Imperia SCM 124, Konvo AI 20, Embat, PropHero, VIVLA and more — and pushed the
      // run past ten minutes.
      //
      // Worse, it cannot pay off. Expanding a specific portfolio company only helps if
      // that company touches the TARGET, and if it did, the two sides would already match
      // there directly without any expansion. A fund is different, and that is why rule 1
      // survives: a fund's partners sit on many boards, so the fund is a genuine hub with
      // high fan-out toward unknown companies. A single portfolio company is a leaf.
      //
      // The general lesson for any future rule: expansion has to be target-directed or a
      // hub, never "somewhere one of our people has a relationship".

      // RULE 3 — a company in the TARGET's own past. Whoever worked alongside them at a
      // previous small company knows them properly, which is the warmest kind of
      // introduction there is, and those people are in no roster we fetch. Bounded by the
      // length of one person's history.
      if (p.id === target.id && a.interval.end.kind !== 'current') {
        addTarget(a.entityNameRaw, `${target.name} previously at ${a.entityNameRaw}`, 'target_past_employer');
      }
    }
  }

  // Colleagues already fetched in tier 2, if it ran, are reused rather than refetched.
  const expanded: Person[] = [...tier2Colleagues];
  if (expansionTargets.size > 0) {
    // Gate the fetch on what the employer actually IS, not merely on employing
    // somebody with a board seat. The first version expanded all twelve candidates,
    // including Endeavor and YPO — a global nonprofit and a CEO membership network,
    // neither of them a fund whose partners share portfolio boards. They contributed
    // nothing and dominated the 781-second runtime.
    //
    // Two conditions, both cheap. The page must be small enough that we would fetch
    // its roster at all, which is what `small_company_max` already means and which a
    // fund passes (Samaipata is 34) while a global network does not. And it must not
    // be a company already in the graph, which skips our own employer and the
    // target's.
    const pages = await harvest.companyDetails([...expansionTargets.keys()]);
    const already = new Set([ourEmployer!.url, employer.url].map((u) => u.toLowerCase()));
    const keep: string[] = [];
    for (const [url, { why, rule }] of expansionTargets) {
      if (already.has(url.toLowerCase())) { lap(`     skip (already fetched) ${why}`); continue; }
      const page = pages.map(toCompanyDetails).find((d) => d !== null && d.slug !== null
        && url.toLowerCase().includes(d.slug)) ?? null;
      // Fall back to the company map, which already holds every page resolved earlier in
      // the run. Accenture was in there at 695,247 while the slug match above returned
      // null for it — and a null size then sailed through the gate below.
      const mapped = [...companyMap.values()].find(
        (e) => normalizeEntityName(e.name) === normalizeEntityName(why.split(' at ').pop() ?? ''),
      );
      const size = page?.headcount ?? mapped?.headcountCurrent ?? null;

      // The fund rule alone needs an industry check. Size kept Amphora (software), Mad
      // Egg (a restaurant group), La Salle Finance Society (a student society) and Clarbi
      // (consulting) — all small, none a fund whose partners share portfolio boards.
      // The other two rules are already bounded by something small and do not need it: a
      // board seat is a stated relationship, and the target's own past employer is one
      // entry in one history.
      if (rule === 'investor_fund' && !isInvestorFirm(page)) {
        lap(`     skip (${page?.industries[0] ?? 'unknown industry'}) ${why}`);
        continue;
      }
      // Every rule needs the size gate, and it FAILS CLOSED.
      //
      // It used to read `size !== null && size > max`, so an unknown size passed. That let
      // Accenture through at 695,247 people: its 750 profiles then consumed the whole
      // shared maxItems budget and starved Samaipata's 34, which was the roster holding
      // the answer. The run took 553 seconds and the result regressed from 0.76 to
      // nothing.
      //
      // Unknown size is now a refusal. A roster costs about a profile per second, so
      // fetching one blind is a bet with no ceiling, and the failure mode is not just cost
      // — it is crowding out the roster that mattered.
      if (size === null) {
        lap(`     skip (size unknown, refusing to fetch blind) ${why}`);
        continue;
      }
      if (size > app.pruning.smallCompanyMax) {
        lap(`     skip (${size} people, too large to fetch) ${why}`);
        continue;
      }
      keep.push(url);
      lap(`     expand [${rule}] ${why}${size === null ? '' : ` (${size} people)`}`);
    }

    if (keep.length > 0) {
      // ONE actor run for every remaining roster. Twelve separate runs took 781s;
      // an actor run costs a fixed startup regardless of payload and Apify queues
      // concurrent runs, so batching is the lever, not concurrency.
      // A per-company budget, not a shared one. The previous run reported exactly 250
      // people against maxItems 250 — sitting on the cap, which means a large roster in
      // the batch could have starved the small one that actually held the answer.
      // Every roster now has a known size, so the budget is the actual total rather than a
      // per-company guess — no company can starve another.
      const budget = app.pruning.smallCompanyMax * keep.length;
      const rosters = await harvest.companyEmployees(keep, budget).catch(() => []);
      const norm = await normalizeHarvestProfiles(rosters, { side: 'external', aliases, llm, fetchedAt });
      expanded.push(...norm.people.filter((p) => p.linkedinSlug !== slug));
      lap(`  tier 3: +${norm.people.length} people from ${keep.length} employer(s) in one run`);
    }
  }

  if (expanded.length > 0) {
    const entityMap = new Map<string, Entity>(companyMap);
    const internal = estimateSizes(ourNorm.people, entityMap, now, cfg.entity.functionShare);
    const inter = estimateSizes(expanded, entityMap, now, cfg.entity.functionShare);
    const ext = estimateSizes([target], entityMap, now, cfg.entity.functionShare);
    const deep = findBestPaths({
      internal, intermediates: inter, target: ext[0]!, cfg, now, maxHops: MAX_HOPS,
    });
    if (deep.length > 0) {
      const ranked = rankPaths(deep, {
        floor: app.displayFloor, limit: app.defaultLimit,
        suppress: new Map(), maxPerChampion: cfg.maxPathsPerChampion,
      });
      const names: NameLookup = new Map<string, string>();
      for (const pp of [...internal, ...inter, ...ext]) names.set(pp.id, pp.name);
      lap(`  tier 3: ${deep.length} candidates over <=${MAX_HOPS} hops, ${ranked.shown.length} above floor`);
      // Keep whichever search produced the warmer answer.
      const bestSoFar = out.result.shown[0]?.score ?? 0;
      if ((ranked.shown[0]?.score ?? 0) > bestSoFar) {
        return { slug, name: target.name, companyName: employer.name, result: ranked, names, paths: deep, tier: 3 };
      }
    }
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
  console.log(`\ncandidates considered: ${o.result.totalConsidered} | shown: ${o.result.shown.length} | champions above floor: ${o.result.championCount}`);
  if (o.result.championCount > o.result.shown.length) {
    console.log(`  (showing the strongest ${o.result.shown.length} of ${o.result.championCount})`);
  }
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
