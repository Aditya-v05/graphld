import type { Affiliation, EntityKind, Overlap, Person, YearMonth } from '../types.js';
import { endedYearsAgo as intervalEndedYearsAgo, gapMonths, overlapMonths } from '../interval.js';

/**
 * One shared-history candidate: `from` was affiliated with `entityId` during
 * `from.interval`, `to` was affiliated with the same entity during
 * `to.interval`. Every kind of shared history — a job, a degree, a YC batch, a
 * military unit, a co-authored patent — reduces to this one shape; the only
 * thing that distinguishes them for scoring is `sizeEst`. See design §6.6.
 *
 * Overlap is not required: a non-overlapping pair still emits, with a
 * positive `gapMonths` (or `null` when the gap itself is unknowable) for
 * scoring's size-gated penalty to act on. There is no separate "alumni"
 * matcher — a long gap is just a large `gapMonths`.
 */
export interface EntityCandidate {
  fromPersonId: string;
  toPersonId: string;
  entityId: string;
  entityKind: EntityKind;
  entityName: string;
  from: Affiliation;
  to: Affiliation;
  overlap: Overlap;
  gapMonths: number | null;
  endedYearsAgo: number | null;
  sizeEst: number | null;
}

/**
 * The size of the entity as shared by both people: the smaller of the two
 * affiliations' estimates, since the tighter estimate better describes the
 * group they actually had in common. Falls back to whichever side has an
 * estimate when the other is unknown, and to `null` when neither does.
 */
export function sharedSizeEst(a: Affiliation, b: Affiliation): number | null {
  if (a.sizeEst !== null && b.sizeEst !== null) return Math.min(a.sizeEst, b.sizeEst);
  if (a.sizeEst !== null) return a.sizeEst;
  if (b.sizeEst !== null) return b.sizeEst;
  return null;
}

/**
 * Recency of the shared window: the later of the two affiliations' ends, via
 * `endedYearsAgo` from `src/interval.ts`. "Later" means fewer years ago (or an
 * ongoing affiliation, which is `0`), so this takes the minimum of the two
 * non-null values. `null` only when neither side has a knowable end.
 */
function laterEndedYearsAgo(a: Affiliation, b: Affiliation, now: YearMonth): number | null {
  const ea = intervalEndedYearsAgo(a.interval, now);
  const eb = intervalEndedYearsAgo(b.interval, now);
  if (ea === null) return eb;
  if (eb === null) return ea;
  return Math.min(ea, eb);
}

/**
 * One candidate per pair of affiliations sharing an `entityId` — ids are
 * kind-prefixed (`company:domain:stripe.com`, `school:mit`), so comparing on
 * id alone never confuses a company with a school of the same name.
 *
 * Nothing is filtered here: a weak match, an untimed one, a poorly-dated one
 * all emit. Scoring assigns the low probabilities and the display floor
 * removes them later — dropping them at match time would make the
 * corresponding scoring factors untunable and would silently lose the
 * small-entity alumni case, which is real signal.
 */
export function findEntityCandidates(from: Person, to: Person, now: YearMonth): EntityCandidate[] {
  if (from.id === to.id) return [];

  const candidates: EntityCandidate[] = [];
  for (const a of from.affiliations) {
    for (const b of to.affiliations) {
      if (a.entityId !== b.entityId) continue;

      candidates.push({
        fromPersonId: from.id,
        toPersonId: to.id,
        entityId: a.entityId,
        entityKind: a.entityKind,
        entityName: a.entityNameRaw || b.entityNameRaw,
        from: a,
        to: b,
        overlap: overlapMonths(a.interval, b.interval, now),
        gapMonths: gapMonths(a.interval, b.interval, now),
        endedYearsAgo: laterEndedYearsAgo(a, b, now),
        sizeEst: sharedSizeEst(a, b),
      });
    }
  }
  return candidates;
}
