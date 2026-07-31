import type { Entity, Person, Seniority } from '../types.js';
import type { AppConfig } from '../config.js';
import type { ScoringConfig } from '../score/config.js';
import { DEFAULT_MAX_ROSTER_PAGES, mergeRosterPages, peopleSearchBody } from '../providers/apollo.js';
import { normalizeApolloPeople } from '../normalize/apollo.js';
import {
  applyApolloCounts, canonicalizeCompanyIds, companyCanonicalIds, companyEntities,
} from '../normalize/company.js';
import { normalizeHarvestProfiles } from '../normalize/harvest.js';
import { mergePeople } from '../normalize/merge.js';
import { estimateSizes } from '../normalize/unitsize.js';
import { pruneRoster } from './prune.js';
import { buildPaths } from '../path/build.js';
import { rankPaths, type RankedResult } from '../path/rank.js';
import { renderResult, type NameLookup } from '../path/render.js';
import { loadPeople, saveEntities, savePeople } from '../store/people.js';
import { logPrediction, predictionRowsFor } from '../store/predictions.js';
import { canonicalSlug } from '../identity.js';
import { assertNotEmpty, AuthExpiredError } from '../providers/errors.js';
import type { IndexDeps } from './index-company.js';

export interface LookupDeps extends IndexDeps {
  cfg: ScoringConfig;
  app: AppConfig;
}

export interface LookupResult {
  result: RankedResult;
  target: Person;
  entity: Entity;
  rendered: string;
  /** Eligible target-roster members the pruning cap left unenriched. */
  skipped: number;
  /**
   * True when `maxRosterPages` stopped the target-roster fetch before every
   * reported page was retrieved. A truncated roster can miss the target
   * entirely (see the "was not present in the roster" error below) or under-
   * count colleagues for pruning, so this is surfaced rather than left silent.
   */
  rosterTruncated: boolean;
  /** Which enrichment path ran. See `chooseEnrichment`. */
  enrichment: EnrichmentStrategy;
}

export type EnrichmentStrategy = 'whole_roster' | 'shortlist';

/**
 * Which enrichment path to take for a target company.
 *
 * `whole_roster` — take every employee from HarvestAPI's company-employees
 * actor, which returns each person's complete position and education history.
 * One actor run covers discovery *and* enrichment, so it is both cheaper and
 * strictly more informative than the shortlist path at small headcounts. It
 * also avoids the shortlist's real hazard: a seniority floor discards the
 * junior person who happens to be the actual connection, and at a 20-person
 * company the founder's first engineer is exactly that person.
 *
 * `shortlist` — Apollo roster, pruned to those worth deep enrichment, then a
 * targeted per-profile scrape. The only affordable path once a company is large
 * enough that fetching every history would dominate the cost.
 *
 * Requires a company page url, because that is how the actor is addressed;
 * without one the shortlist path is the only option available.
 */
export function chooseEnrichment(opts: {
  headcount: number | null;
  rosterSize: number;
  companyUrl: string | null;
  smallCompanyMax: number;
}): EnrichmentStrategy {
  if (opts.companyUrl === null) return 'shortlist';
  // Apollo's estimate is the authority on size when present. Falling back to the
  // number of people Apollo actually returned would be badly wrong in the one
  // direction that matters: Apollo knew 1 of 20 Huntd employees, so a missing
  // estimate must not be read as "1 person, definitely small" — but it is still
  // a better floor than assuming a company is large.
  const size = opts.headcount ?? opts.rosterSize;
  return size <= opts.smallCompanyMax ? 'whole_roster' : 'shortlist';
}

/**
 * One target, end to end: fetch the target company's Apollo roster, find the
 * target on it, prune to a shortlist worth the cost of deep enrichment,
 * enrich only that shortlist, then build and rank paths from our own side
 * (already indexed and loaded from the store) to the target.
 */
export async function lookup(
  deps: LookupDeps,
  opts: {
    targetUrl: string;
    targetDomain: string;
    limit?: number;
    /** The target company's LinkedIn page url; enables the whole-roster path. */
    targetCompanyUrl?: string | null;
  },
): Promise<LookupResult> {
  const targetSlug = canonicalSlug(opts.targetUrl);
  if (!targetSlug) throw new Error(`not a LinkedIn profile url: ${opts.targetUrl}`);

  // Target company roster: cheap, structured, gives us the target's identity
  // and firmographics before anything is enriched. Paginated for the same
  // reason as indexCompany: a one-page fetch would silently cover only a
  // fraction of a real company, which here can mean wrongly reporting that
  // the target has left rather than that the roster was incomplete.
  const rosterPages = await deps.apollo.searchAllPages(
    (page) => peopleSearchBody({ domain: opts.targetDomain, page }),
    `${opts.targetDomain} roster`,
    { maxPages: deps.maxRosterPages ?? DEFAULT_MAX_ROSTER_PAGES },
  );
  const rosterRaw = mergeRosterPages(rosterPages.responses);
  const rosterNorm = await normalizeApolloPeople(rosterRaw, {
    side: 'external',
    aliases: deps.aliases,
    llm: deps.llm,
    fetchedAt: deps.fetchedAt,
  });
  assertNotEmpty(rosterNorm.people.length, `${opts.targetDomain} roster`);

  // The roster search is domain-filtered, so every person on it resolves to
  // the same one company entity.
  const entity = rosterNorm.entities[0];
  if (!entity) throw new Error(`no organisation resolved for ${opts.targetDomain}`);

  // The target comes from THEIR OWN PROFILE, not from a roster.
  //
  // Requiring them to appear on Apollo's roster was a hard dependency on a
  // truncated list: Ramco Systems has 2,431 Apollo records against a 40-page cap
  // of 1,000, so a real current employee was simply absent and the lookup failed
  // outright — reporting an auth problem, for a live session. The profile is
  // already in the cache, having been scraped to resolve the company, so this is
  // free. The roster is now needed only to find COLLEAGUES for two-hop paths.
  const targetProfileRaw = await deps.harvest.profiles([opts.targetUrl]);
  const targetSolo = await normalizeHarvestProfiles(targetProfileRaw, {
    side: 'external',
    aliases: deps.aliases,
    llm: deps.llm,
    fetchedAt: deps.fetchedAt,
  });
  const profileTarget = targetSolo.people.find((p) => p.linkedinSlug === targetSlug);
  if (!profileTarget) {
    throw new Error(
      `could not scrape a profile for ${opts.targetUrl} ` +
        `(${targetSolo.skipped} item(s) were provider failures). The person may not exist, ` +
        `or the profile may be private.`,
    );
  }

  const shallowTarget = rosterNorm.people.find((p) => p.linkedinSlug === targetSlug);

  const enrichment = chooseEnrichment({
    headcount: entity.headcountCurrent,
    rosterSize: rosterNorm.people.length,
    companyUrl: opts.targetCompanyUrl ?? null,
    smallCompanyMax: deps.app.pruning.smallCompanyMax,
  });


  // Deliberately the unmodified alias map, NOT one bridged with Apollo's
  // domain-derived ids.
  //
  // Bridging rewrote a Harvest position's entity id to Apollo's
  // `company:domain:...` form. That unified the two providers within a single run,
  // but index and lookup are separate runs with different alias maps: our side was
  // indexed without the target company in its bridge, so it stored
  // `company:name:layerupai`, while the target side resolved the same company to
  // `company:domain:uselayerup.com`. Same company, two ids, ZERO candidate paths —
  // and the CLI reported "no strong path" for a pair the scripts scored at 0.92.
  //
  // Every test missed it because tests normalize both sides in one call with one
  // alias map, which is exactly the condition the bug needs to be absent.
  //
  // Bridging is also no longer needed: `companyEntities` registers a company page
  // under its domain, name AND slug ids, so one headcount reaches affiliations
  // however they spelled the company, without mutating identity.
  const aliases = deps.aliases;

  // `shallow` is whatever Apollo knew, merged under the deep records so that
  // anyone Apollo saw and Harvest missed still appears (with a thin history).
  const canonicalIds = new Map<string, string>();
  let deepRaw: unknown[];
  let shallow: Person[];
  let skipped: number;

  if (enrichment === 'whole_roster') {
    deepRaw = await deps.harvest.companyEmployees(
      opts.targetCompanyUrl!,
      deps.app.pruning.smallCompanyMax,
    );
    shallow = rosterNorm.people;
    skipped = 0;
  } else {
    // Pruning is relative to the target's function and seniority, so it uses the
    // profile-derived record when the roster does not contain them — which is
    // routine once a company is large enough to exceed the page cap.
    const pruned = pruneRoster(rosterNorm.people, shallowTarget ?? profileTarget, entity.id, {
      seniorityFloor: deps.app.pruning.seniorityFloor as Seniority,
      maxEnrich: deps.app.pruning.maxEnrich,
    });
    const urls = pruned.shortlist.map((p) => p.linkedinUrlRaw).filter((u): u is string => u !== null);
    deepRaw = await deps.harvest.profiles(urls);
    shallow = pruned.shortlist;
    skipped = pruned.skipped;
  }

  const { people: deep } = await normalizeHarvestProfiles(deepRaw, {
    side: 'external',
    aliases,
    llm: deps.llm,
    fetchedAt: deps.fetchedAt,
  });

  const entityMap = new Map<string, Entity>(rosterNorm.entities.map((e) => [e.id, e]));

  /**
   * Every company page appearing in the target-side raw data, keyed by url.
   *
   * A shared edge requires the company to be in the TARGET's history, so
   * collecting from the target side alone covers the whole intersection — which
   * matters because our own people are loaded from the store and carry no raw
   * company urls to collect from.
   *
   * Without this, only the target's *current* employer was ever sized and every
   * shared PAST employer fell into the unknown-size bucket, which is where most
   * paths actually live. HackerRank rendered as "size unknown" and Mohan Sundar's
   * path scored 0.63 where the same pair scores 0.815 with the real headcount.
   */
  const companyPageUrls = (raws: unknown[]): string[] => {
    const out = new Set<string>();
    for (const raw of raws) {
      const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      for (const key of ['experience', 'currentPosition'] as const) {
        const list = Array.isArray(o[key]) ? (o[key] as unknown[]) : [];
        for (const e of list) {
          const pos = e !== null && typeof e === 'object' ? (e as Record<string, unknown>) : {};
          const u = pos['companyLinkedinUrl'];
          if (typeof u === 'string' && u.trim() !== '') out.add(u.trim());
        }
      }
    }
    return [...out];
  };

  // The target company's own LinkedIn page, registered under every id spelling an
  // affiliation might have resolved to.
  //
  // Two separate failures made this necessary. Apollo discovers the company by
  // domain, so its entity is `company:domain:uselayerup.com`, while a HarvestAPI
  // position carries no domain and resolves via the company slug to
  // `company:name:layerupai`. Nothing bridged them, so the size lookup missed
  // entirely. And Apollo frequently has no headcount at all, while the page always
  // does. `companyEntities` registers the domain, name and slug ids together,
  // which is what makes one headcount reach affiliations from either provider.
  {
    const urls = new Set(companyPageUrls([...targetProfileRaw, ...deepRaw]));
    if (opts.targetCompanyUrl !== undefined && opts.targetCompanyUrl !== null) urls.add(opts.targetCompanyUrl);
    try {
      const pages = urls.size === 0 ? [] : await deps.harvest.companyDetails([...urls].sort());
      const fromPages = companyEntities(pages, aliases);
      // Collapse every spelling of each company onto one id, so two people whose
      // positions name the same employer differently actually match. Measured live:
      // Intel appeared as both `Intel` (5,907) and `Intel Corporation` (41,796).
      for (const [from, to] of companyCanonicalIds(pages, aliases)) canonicalIds.set(from, to);

      // Apollo's current-employee count per domain, which beats LinkedIn's
      // associated-member count by a wide margin on the one company counted
      // directly: 708 against >= 664 enumerated, where LinkedIn said 2,182.
      // Failures leave the LinkedIn figure in place rather than blanking the size.
      const counts = new Map<string, number>();
      const domains = [...new Set([...fromPages.values()].map((e) => e.domain).filter((d): d is string => d !== null))];
      await Promise.all(domains.map(async (d) => {
        try {
          const n = await deps.apollo.headcountForDomain(d);
          if (n !== null) counts.set(d, n);
        } catch { /* leave the LinkedIn figure */ }
      }));

      for (const [id, e] of applyApolloCounts(fromPages, counts)) {
        const existing = entityMap.get(id);
        // The page is authoritative for headcount AND for the measured function
        // distribution; anything else Apollo knew is kept. Dropping functionShares
        // here silently reinstated the invented prior for every company Apollo had
        // also discovered.
        entityMap.set(
          id,
          existing === undefined
            ? e
            : {
                ...existing,
                headcountCurrent: e.headcountCurrent ?? existing.headcountCurrent,
                functionShares: e.functionShares ?? existing.functionShares ?? null,
              },
        );
      }
    } catch {
      // A page that will not resolve leaves size unknown, which scoring already
      // treats as uncertainty. It must not fail the lookup.
    }
  }

  // `profileTarget` goes first: it is the deepest record we have for the one
  // person the whole lookup is about, and mergePeople gives the earlier side
  // precedence on contested fields.
  const externals = estimateSizes(
    canonicalizeCompanyIds(mergePeople([[profileTarget], deep, shallow]), canonicalIds),
    entityMap, deps.now, deps.functionShares,
  );

  // The target is guaranteed present: their own profile was folded into the
  // external set, so this cannot fail for a merely incomplete roster.
  const target = externals.find((p) => p.linkedinSlug === targetSlug);
  if (!target) throw new Error(`target ${targetSlug} disappeared during normalisation`);

  // Sized HERE, not at index time. Our people are indexed against our own
  // company's entities, but the edge that decides a lookup is at the TARGET's
  // company — whose size is only knowable now. Loading them pre-sized meant every
  // affiliation at the target company kept `sizeEst: null` and fell into the
  // unknown-size bucket, which is the one term that does the discriminating.
  // Mohan Sundar's Layerup stint scored 0.92 through the script path and produced
  // no path at all through the CLI for exactly this reason.
  const internal = estimateSizes(
    canonicalizeCompanyIds(loadPeople(deps.db, 'internal'), canonicalIds),
    entityMap, deps.now, deps.functionShares,
  );

  // The entity used for MATCHING is taken from the target's own current-company
  // affiliation, not from Apollo.
  //
  // Colleague edges at the target company are matched by entity id, so that id
  // has to be the one the people's affiliations actually carry. Apollo discovers
  // the company by domain (`company:domain:acme.com`) while a HarvestAPI position
  // resolves it from its slug (`company:name:acme corp`); passing Apollo's id here
  // matched nothing and silently produced no colleague edges at all. Taking it
  // from the target's own affiliation guarantees agreement, because both sides of
  // the comparison were normalized from the same provider.
  //
  // Headcount still comes from the entity map, which `companyEntities` populated
  // under the domain, name and slug ids alike.
  const targetAff = target.affiliations.find(
    (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
  );
  const pathEntity: Entity =
    (targetAff === undefined ? undefined : entityMap.get(targetAff.entityId)) ??
    (targetAff === undefined
      ? entity
      : {
          id: targetAff.entityId,
          kind: 'company',
          name: targetAff.entityNameRaw,
          domain: entity.domain,
          headcountCurrent: entity.headcountCurrent,
          parentEntityId: null,
          aliases: [],
        });

  const paths = buildPaths({
    internal,
    target,
    targetColleagues: externals.filter((p) => p.id !== target.id),
    entity: pathEntity,
    now: deps.now,
    ttlDays: deps.app.ttlDays,
    cfg: deps.cfg,
  });

  const suppress = new Map<string, string>();
  for (const p of internal) {
    if (p.possibleDuplicate) suppress.set(p.id, p.possibleDuplicate);
  }

  const result = rankPaths(paths, {
    floor: deps.app.displayFloor,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    suppress,
    maxPerChampion: deps.cfg.maxPathsPerChampion,
  });

  // Persist what was fetched, so a repeat lookup for this target is cheap.
  saveEntities(deps.db, rosterNorm.entities);
  savePeople(deps.db, externals);

  // Log one row per shown path. Not a feedback system yet — just the
  // snapshot that makes one possible later (see src/store/predictions.ts).
  for (const row of predictionRowsFor(result.shown, {
    createdAt: deps.fetchedAt,
    configVersion: deps.cfg.version,
    targetPersonId: target.id,
    targetEntityId: entity.id,
  })) {
    logPrediction(deps.db, row);
  }

  const names: NameLookup = new Map<string, string>();
  for (const p of [...internal, ...externals]) names.set(p.id, p.name);

  return {
    result,
    target,
    entity,
    rendered: renderResult(result, names),
    skipped,
    rosterTruncated: rosterPages.truncated,
    enrichment,
  };
}
