import type { Path } from '../types.js';

/**
 * One summary line for the below-floor paths sharing a source entity — the
 * bridging entity of a path's first hop. `topScore` is the best of the
 * collapsed paths' scores, so the summary can say which of the buried
 * matches was strongest.
 */
export interface CollapsedGroup {
  entityId: string;
  entityName: string;
  count: number;
  topScore: number;
}

export interface RankedResult {
  shown: Path[];
  collapsed: CollapsedGroup[];
  totalConsidered: number;
  championCount: number;
}

export interface RankOpts {
  /** Below this score, a path is not shown — only counted into `collapsed`. */
  floor: number;
  /** Maximum number of paths in `shown`, applied after the champion cap. */
  limit?: number;
  /** Person id -> possible-duplicate twin's id. When both appear as champions, the weaker is dropped. */
  suppress?: Map<string, string>;
  /** Maximum paths kept per champion, applied before `limit`. Unlimited if omitted. */
  maxPerChampion?: number;
}

/** The originating person of a path — the one who would actually be asked. */
function championId(path: Path): string {
  return path.edges[0]!.fromPersonId;
}

/**
 * Drops every path whose champion loses a twin comparison: for each
 * `(id, twin)` pair in `suppress` where both `id` and `twin` appear as a
 * champion somewhere in `paths`, the one with the lower best score is
 * dropped entirely. This is `possibleDuplicate` resolution (design §5.1) —
 * a tier-3 name match is never merged, so without this step the same human
 * could show up as two different "champions".
 */
function suppressTwins(paths: Path[], suppress: Map<string, string>): Path[] {
  const bestByChampion = new Map<string, number>();
  for (const p of paths) {
    const id = championId(p);
    const best = bestByChampion.get(id);
    if (best === undefined || p.score > best) bestByChampion.set(id, p.score);
  }

  const dropped = new Set<string>();
  for (const [id, twin] of suppress) {
    const scoreA = bestByChampion.get(id);
    const scoreB = bestByChampion.get(twin);
    if (scoreA === undefined || scoreB === undefined) continue;
    dropped.add(scoreA < scoreB ? id : twin);
  }

  return paths.filter((p) => !dropped.has(championId(p)));
}

/**
 * Ranks built paths into what the rep actually sees (design §8.1, §9):
 *
 * 1. **Twin suppression** — drop the weaker of any possible-duplicate pair.
 * 2. **Sort** by score descending.
 * 3. **Floor** — paths below `opts.floor` never show; they are instead
 *    grouped by their first hop's source entity into `collapsed`, so forty
 *    weak Accenture matches become one line with a count rather than forty
 *    rows burying the real paths.
 * 4. **Champion cap** — at most `opts.maxPerChampion` paths per originating
 *    person, applied *before* the display limit, so a plurality of distinct
 *    askers is never crowded out by one champion's many routes.
 * 5. **Limit** — `opts.limit` caps the final `shown` list.
 *
 * `championCount` counts distinct people among `shown`, not among all
 * candidate paths — it answers "how many people can the rep actually ask?"
 */
export function rankPaths(paths: Path[], opts: RankOpts): RankedResult {
  const totalConsidered = paths.length;

  const deduped = opts.suppress ? suppressTwins(paths, opts.suppress) : paths;
  const sorted = [...deduped].sort((a, b) => b.score - a.score);

  const above: Path[] = [];
  const below: Path[] = [];
  for (const p of sorted) {
    if (p.score >= opts.floor) above.push(p);
    else below.push(p);
  }

  const maxPerChampion = opts.maxPerChampion ?? Infinity;
  const perChampionCount = new Map<string, number>();
  const capped: Path[] = [];
  for (const p of above) {
    const id = championId(p);
    const count = perChampionCount.get(id) ?? 0;
    if (count >= maxPerChampion) continue;
    perChampionCount.set(id, count + 1);
    capped.push(p);
  }

  const shown = opts.limit !== undefined ? capped.slice(0, opts.limit) : capped;

  const groups = new Map<string, CollapsedGroup>();
  for (const p of below) {
    const evidence = p.edges[0]!.evidence;
    // A recommendation names no entity — it is a fact about two people, not about
    // shared membership — so below-floor ones group under one heading rather than
    // by employer.
    const groupId = evidence.kind === 'recommendation' ? 'recommendation' : evidence.entityId;
    const groupName = evidence.kind === 'recommendation' ? 'a LinkedIn recommendation' : evidence.entityName;
    const existing = groups.get(groupId);
    if (existing) {
      existing.count += 1;
      if (p.score > existing.topScore) existing.topScore = p.score;
    } else {
      groups.set(groupId, {
        entityId: groupId,
        entityName: groupName,
        count: 1,
        topScore: p.score,
      });
    }
  }
  const collapsed = [...groups.values()].sort(
    (a, b) => b.count - a.count || b.topScore - a.topScore,
  );

  const championCount = new Set(shown.map(championId)).size;

  return { shown, collapsed, totalConsidered, championCount };
}
