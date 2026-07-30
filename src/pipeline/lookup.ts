import type { Entity, Person, Seniority } from '../types.js';
import type { AppConfig } from '../config.js';
import type { ScoringConfig } from '../score/config.js';
import { DEFAULT_MAX_ROSTER_PAGES, mergeRosterPages, peopleSearchBody } from '../providers/apollo.js';
import { normalizeApolloPeople } from '../normalize/apollo.js';
import { bridgeEntityAliases } from './entity-bridge.js';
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
}

/**
 * One target, end to end: fetch the target company's Apollo roster, find the
 * target on it, prune to a shortlist worth the cost of deep enrichment,
 * enrich only that shortlist, then build and rank paths from our own side
 * (already indexed and loaded from the store) to the target.
 */
export async function lookup(
  deps: LookupDeps,
  opts: { targetUrl: string; targetDomain: string; limit?: number },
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

  const shallowTarget = rosterNorm.people.find((p) => p.linkedinSlug === targetSlug);
  if (!shallowTarget) {
    // Never treated as "target has no path" — that would silently hand back
    // a confident-looking empty result for what might just be a stale or
    // incomplete roster fetch. A human needs to look.
    throw new AuthExpiredError(
      `${opts.targetUrl} was not present in the ${opts.targetDomain} roster. ` +
        `Either they have left the company, or the roster response was incomplete.`,
    );
  }

  // Prune before paying for deep enrichment.
  const { shortlist, skipped } = pruneRoster(rosterNorm.people, shallowTarget, entity.id, {
    seniorityFloor: deps.app.pruning.seniorityFloor as Seniority,
    maxEnrich: deps.app.pruning.maxEnrich,
  });

  const urls = shortlist.map((p) => p.linkedinUrlRaw).filter((u): u is string => u !== null);
  const profilesRaw = await deps.harvest.profiles(urls);

  // Apollo discovered this company with a real domain; register it as an alias so a
  // Harvest position carrying no domain resolves to the same id. Without this the
  // two providers split one employer into two entities, the entity lookup misses,
  // and every affiliation there loses its size estimate. See entity-bridge.
  const aliases = bridgeEntityAliases(deps.aliases, rosterNorm.entities);

  const { people: deep } = await normalizeHarvestProfiles(profilesRaw, {
    side: 'external',
    aliases,
    llm: deps.llm,
    fetchedAt: deps.fetchedAt,
  });

  const entityMap = new Map<string, Entity>(rosterNorm.entities.map((e) => [e.id, e]));
  const externals = estimateSizes(mergePeople([deep, shortlist]), entityMap, deps.now);

  const target = externals.find((p) => p.linkedinSlug === targetSlug);
  if (!target) throw new Error(`target ${targetSlug} disappeared during normalisation`);

  const internal = loadPeople(deps.db, 'internal');

  const paths = buildPaths({
    internal,
    target,
    targetColleagues: externals.filter((p) => p.id !== target.id),
    entity,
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
  };
}
