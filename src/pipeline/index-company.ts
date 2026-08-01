import type Database from 'better-sqlite3';
import type { Entity, Person, Side, YearMonth, FunctionShares } from '../types.js';
import type { ApolloClient } from '../providers/apollo.js';
import { DEFAULT_MAX_ROSTER_PAGES, mergeRosterPages, peopleSearchBody } from '../providers/apollo.js';
import type { HarvestClient } from '../providers/harvest.js';
import type { LlmClient } from '../providers/llm.js';
import { normalizeApolloPeople } from '../normalize/apollo.js';
import {
  applyApolloCounts, companyEntities, companyUrlEntities, withCompanyUrls,
} from '../normalize/company.js';
import { defaultHarvestAccessors, normalizeHarvestProfiles } from '../normalize/harvest.js';
import { mergePeople } from '../normalize/merge.js';
import { estimateSizes } from '../normalize/unitsize.js';
import { savePeople, saveEntities } from '../store/people.js';
import { canonicalSlug } from '../identity.js';
import { drainUnresolved, type AliasMap } from '../entities.js';
import { assertNotEmpty } from '../providers/errors.js';

type Db = Database.Database;

export interface IndexDeps {
  apollo: ApolloClient;
  harvest: HarvestClient;
  llm: LlmClient;
  db: Db;
  aliases: AliasMap;
  now: YearMonth;
  fetchedAt: string;
  /** Ceiling on Apollo roster pages. See `config/app.toml`'s `apollo.max_roster_pages`. */
  maxRosterPages: number;
  /** Ceiling on HarvestAPI company-employees rows. Defaults to 1000. */
  maxRosterEmployees?: number;
  /**
   * Headcount share per function, for sizing `company_function` slices. From
   * `config/scoring.toml`'s `[entity.function_share]`.
   */
  functionShares: FunctionShares;
}

/**
 * People and usable-URL counts per source, the union, and what Apollo adds
 * over HarvestAPI alone as a percentage of that union. This last number is
 * the whole point of running both indexers on the same leg: it tells whether
 * Apollo is worth the extra request here at all (see `graphld index`'s
 * "under 5%" hint in `src/cli/main.ts`).
 */
export interface CoverageReport {
  apolloPeople: number;
  apolloWithUrl: number;
  harvestPeople: number;
  harvestWithUrl: number;
  unionUrls: number;
  apolloOnlyUrls: number;
  apolloIncrementalPct: number;
  /** Apollo roster pages actually fetched (cache hits included). */
  apolloRosterPages: number;
  /** `pagination.total_pages` from the first page, or null if Apollo never reported one. */
  apolloRosterTotalPages: number | null;
  /**
   * True when `maxRosterPages` stopped the fetch before every reported page was
   * retrieved. A silent cap here would read as "we indexed everyone" when the
   * roster was only partially covered — see docs/provider-shapes.md.
   */
  apolloRosterTruncated: boolean;
}

function toRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** Distinct canonical slugs found among a list of candidate URL/identifier values. */
function slugSet(values: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const v of values) {
    const s = canonicalSlug(v ?? null);
    if (s) out.add(s);
  }
  return out;
}

/**
 * The slug for one HarvestAPI company-employees row. Reuses the same
 * accessor `normalizeHarvestProfiles` uses for a full profile, so a roster
 * row and a deep profile never disagree about which field carries the URL.
 */
function harvestEmployeeSlug(raw: unknown): string | null {
  const o = toRecord(raw);
  const url = defaultHarvestAccessors.linkedinUrl(o);
  const bare = defaultHarvestAccessors.publicIdentifier(o);
  return canonicalSlug(url) ?? canonicalSlug(bare);
}

function profileUrlFor(slug: string): string {
  return `https://www.linkedin.com/in/${slug}/`;
}

/**
 * Build or refresh the our-side index for one company.
 *
 * Three tiers, cheapest-and-broadest first: Apollo's roster for discovery and
 * firmographics, HarvestAPI's company-employees list for authoritative
 * profile URLs, then HarvestAPI's profile scraper for deep, dated history.
 * The first two are deduplicated on canonical slug *before* the third runs,
 * so a person present in both indexers is paid for once rather than twice.
 *
 * Coverage is measured regardless of the final merge: it answers whether
 * Apollo is worth keeping on this leg at all, independent of whatever the
 * merge does with the data.
 */
export async function indexCompany(
  deps: IndexDeps,
  opts: { domain: string; companyUrl: string; side: Side },
): Promise<{ indexed: number; coverage: CoverageReport; unresolvedEntities: string[] }> {
  drainUnresolved(); // start clean so the report describes only this run

  // Tier 1: Apollo roster — cheap, structured, gives firmographics. Paginated:
  // a real company's roster is frequently many pages (a probed company had
  // total_entries: 813), and page 1 alone would silently index a fraction of
  // it. See docs/provider-shapes.md.
  const rosterPages = await deps.apollo.searchAllPages(
    (page) => peopleSearchBody({ domain: opts.domain, page }),
    `${opts.domain} roster`,
    { maxPages: deps.maxRosterPages ?? DEFAULT_MAX_ROSTER_PAGES },
  );
  const apolloRaw = mergeRosterPages(rosterPages.responses);
  const apolloNorm = await normalizeApolloPeople(apolloRaw, {
    side: opts.side,
    aliases: deps.aliases,
    llm: deps.llm,
    fetchedAt: deps.fetchedAt,
  });
  assertNotEmpty(apolloNorm.people.length, `${opts.domain} Apollo roster`);

  // Tier 2: HarvestAPI company-employees. Not merely a list of URLs — it returns
  // each person's COMPLETE position and education history, confirmed on 20 of 20
  // Huntd and 10 of 10 Layerup employees, one of them with 43 positions. That is
  // what makes tier 3 below a top-up rather than a second full pass.
  const harvestEmployees = await deps.harvest.companyEmployees(opts.companyUrl, deps.maxRosterEmployees ?? 1000);
  assertNotEmpty(harvestEmployees.length, `${opts.domain} HarvestAPI employees`);

  const apolloSlugs = slugSet(apolloNorm.people.map((p) => p.linkedinUrlRaw));
  const harvestSlugs = new Set(
    harvestEmployees.map(harvestEmployeeSlug).filter((s): s is string => s !== null),
  );

  const union = new Set([...harvestSlugs, ...apolloSlugs]);
  const apolloOnlyUrls = [...apolloSlugs].filter((s) => !harvestSlugs.has(s)).length;

  const coverage: CoverageReport = {
    apolloPeople: apolloNorm.people.length,
    apolloWithUrl: apolloSlugs.size,
    harvestPeople: harvestEmployees.length,
    harvestWithUrl: harvestSlugs.size,
    unionUrls: union.size,
    apolloOnlyUrls,
    apolloIncrementalPct: union.size === 0 ? 0 : (apolloOnlyUrls / union.size) * 100,
    apolloRosterPages: rosterPages.pagesFetched,
    apolloRosterTotalPages: rosterPages.totalPages,
    apolloRosterTruncated: rosterPages.truncated,
  };

  // Tier 3: enrich ONLY the people Apollo found that HarvestAPI's roster missed.
  //
  // Tier 2 already returned full histories, so re-scraping everyone it covered
  // buys nothing and costs a per-profile scrape each. Indexing Brex this way
  // meant roughly a thousand redundant scrapes for data already in hand. The
  // deduplicated union is still the right *coverage* target; it is just that
  // most of it arrives enriched already.
  const needsScrape = [...apolloSlugs].filter((s) => !harvestSlugs.has(s)).sort();
  const profilesRaw = needsScrape.length === 0
    ? []
    : await deps.harvest.profiles(needsScrape.map(profileUrlFor));
  // The unmodified alias map, for the same reason as in `lookup`: an entity id
  // must not depend on which alias map a particular run happened to build.
  // Bridging Apollo's domain ids here stored our own company as
  // `company:domain:gethuntd.com` while a later lookup resolved it from a slug to
  // `company:name:huntd` — silently breaking the ex-colleague path, which is one
  // of the strongest kinds there is. `companyEntities` supplies the headcount
  // under every id spelling instead.
  const aliases = deps.aliases;

  // Both tiers of HarvestAPI data go through the same normalizer, so a roster row
  // and a topped-up profile can never disagree about how a position is read.
  const [rosterPeople, toppedUp] = await Promise.all([
    normalizeHarvestProfiles(harvestEmployees, {
      side: opts.side, aliases, llm: deps.llm, fetchedAt: deps.fetchedAt,
    }),
    normalizeHarvestProfiles(profilesRaw, {
      side: opts.side, aliases, llm: deps.llm, fetchedAt: deps.fetchedAt,
    }),
  ]);

  // Harvest first: it carries dated history, and mergePeople gives the
  // harvest-preferred side precedence on every contested field.
  const merged = mergePeople([rosterPeople.people, toppedUp.people, apolloNorm.people]);

  // The indexed company's own headcount, from its LinkedIn page. Apollo's
  // estimate is frequently absent — brex.com's people records carry no
  // `organization` object at all — and a company with no headcount has every
  // shared-employer edge scored with a neutral size factor.
  const entityMap = new Map<string, Entity>(apolloNorm.entities.map((e) => [e.id, e]));
  try {
    const details = await deps.harvest.companyDetails([opts.companyUrl]);
    const fromPages = companyEntities(details, aliases);

    // Apollo's current-employee count, preferred over LinkedIn's associated-member
    // count for the same reason as in `lookup`.
    const counts = new Map<string, number>();
    for (const e of fromPages.values()) {
      if (e.domain === null || counts.has(e.domain)) continue;
      try {
        const n = await deps.apollo.headcountForDomain(e.domain);
        if (n !== null) counts.set(e.domain, n);
      } catch { /* leave the LinkedIn figure */ }
    }

    for (const [id, e] of applyApolloCounts(fromPages, counts)) {
      const existing = entityMap.get(id);
      // The page is the authority on headcount; keep anything else Apollo knew.
      entityMap.set(
        id,
        existing === undefined
          ? e
          : {
              ...existing,
              headcountCurrent: e.headcountCurrent,
              functionShares: e.functionShares ?? existing.functionShares ?? null,
            },
      );
    }
  } catch {
    // A company page that will not resolve leaves size unknown, which scoring
    // already treats as uncertainty. It must not fail the whole index.
  }
  const withSizes: Person[] = estimateSizes(merged, entityMap, deps.now, deps.functionShares);

  // Company page urls from our people's raw positions, persisted for expansion.
  //
  // This is the only moment they exist. A lookup loads our side from SQLite with the
  // raw profiles long gone, so an url not saved here is unrecoverable — which is why
  // the employer of one of our own investors used to be a bare name that no expansion
  // rule could act on.
  const withUrls = withCompanyUrls(
    entityMap,
    companyUrlEntities([...harvestEmployees, ...profilesRaw], aliases),
  );

  // The whole map, not just Apollo's entities. The page-derived headcount and function
  // shares were computed above, used for sizing, and then dropped on the floor.
  saveEntities(deps.db, [...withUrls.values()]);
  savePeople(deps.db, withSizes);

  return { indexed: withSizes.length, coverage, unresolvedEntities: drainUnresolved() };
}
