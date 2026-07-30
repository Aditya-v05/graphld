import type { Affiliation, Entity, Person, YearMonth } from '../types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * One present-day colleague candidate: `fromPersonId` and `toPersonId` are both
 * currently affiliated with `entityId`, right now, with no shared history
 * required. See design §6.6 / §7.4.
 */
export interface InternalCandidate {
  fromPersonId: string;
  toPersonId: string;
  entityId: string;
  entityName: string;
  headcount: number | null;
  fromAffiliation: Affiliation;
  toAffiliation: Affiliation;
  /** The older of the two people's `fetchedAt` values — see `isStale`. */
  rosterFetchedAt: string;
  stale: boolean;
}

/**
 * Parsed epoch millis for a `fetchedAt` string, or `null` when it does not
 * parse. `new Date(str)` (an argument is supplied) is the sanctioned way to
 * read a stored timestamp; only the argless, clock-reading form is forbidden
 * under `src/match/`.
 */
function parseFetchedAt(fetchedAt: string): number | null {
  const t = new Date(fetchedAt).getTime();
  return Number.isNaN(t) ? null : t;
}

/**
 * The earlier of two `fetchedAt` strings. A timestamp that fails to parse is
 * treated as older than anything parseable — an unknown age is never assumed
 * fresh, only the other value's actual age is trusted.
 */
function olderFetchedAt(a: string, b: string): string {
  const ta = parseFetchedAt(a);
  const tb = parseFetchedAt(b);
  if (ta === null) return a;
  if (tb === null) return b;
  return ta <= tb ? a : b;
}

/**
 * Whether roster data sourced at `fetchedAt` has aged past `ttlDays` relative
 * to `now`. `now` is a `YearMonth`, coarser than a day, so it is anchored to
 * the first of that month (UTC) — the earliest instant consistent with it,
 * which if anything under-counts staleness rather than over-counts it.
 *
 * An unparseable `fetchedAt` returns `true`. Assuming freshness for data whose
 * age we cannot even determine is exactly the failure mode this flag exists to
 * catch: a departed employee silently surfacing as a live introduction path.
 */
export function isStale(fetchedAt: string, now: YearMonth, ttlDays: number): boolean {
  const t = parseFetchedAt(fetchedAt);
  if (t === null) return true;
  const nowMs = Date.UTC(now.year, (now.month ?? 1) - 1, 1);
  return nowMs - t > ttlDays * MS_PER_DAY;
}

/**
 * A person's ongoing affiliation to `entityId`, if any — i.e. one whose
 * interval end is `current` rather than a known end date. A known end date
 * means the person has left, and must not be treated as present-day
 * co-membership.
 */
export function findOngoingAffiliation(person: Person, entityId: string): Affiliation | undefined {
  return person.affiliations.find(
    (a) => a.entityId === entityId && a.interval.end.kind === 'current',
  );
}

/**
 * Present-day colleague candidates: one per colleague still ongoing at
 * `entity` who is not `target` themselves, provided `target` is also ongoing
 * there. No shared history is required — co-membership comes straight off the
 * current roster — which is why this is its own matcher rather than a case of
 * the entity-overlap matcher (design §6.6).
 */
export function findInternalCandidates(
  colleagues: Person[],
  target: Person,
  entity: Entity,
  opts: { now: YearMonth; ttlDays: number },
): InternalCandidate[] {
  const toAffiliation = findOngoingAffiliation(target, entity.id);
  if (!toAffiliation) return [];

  const candidates: InternalCandidate[] = [];
  for (const colleague of colleagues) {
    if (colleague.id === target.id) continue;
    const fromAffiliation = findOngoingAffiliation(colleague, entity.id);
    if (!fromAffiliation) continue;

    const rosterFetchedAt = olderFetchedAt(colleague.fetchedAt, target.fetchedAt);
    candidates.push({
      fromPersonId: colleague.id,
      toPersonId: target.id,
      entityId: entity.id,
      entityName: entity.name,
      headcount: entity.headcountCurrent,
      fromAffiliation,
      toAffiliation,
      rosterFetchedAt,
      stale: isStale(rosterFetchedAt, opts.now, opts.ttlDays),
    });
  }
  return candidates;
}
