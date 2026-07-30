import type { Affiliation, Entity, EntityKind, Person, SizeBasis, YearMonth } from '../types.js';
import { endedYearsAgo } from '../interval.js';

/**
 * A named team or dated cohort is order-100 people whatever its parent
 * company's total. This is what makes "Global Markets Technology, Mumbai" at
 * a 50,000-person bank score as the tight group it actually is, rather than
 * inheriting the bank's headcount.
 */
export const NAMED_UNIT_CEILING = 120;

/** Assumed year-over-year headcount growth used to age today's count backwards. */
export const ANNUAL_GROWTH = 1.15;

/** A company never shrinks, by this model's arithmetic, below this floor. */
const MIN_HEADCOUNT = 5;

/**
 * Entity kinds narrower than a whole company. A unit, cohort, or programme is
 * capped at `NAMED_UNIT_CEILING` regardless of how large its parent is.
 */
const NARROW_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  'company_unit',
  'company_cohort',
  'program',
  'accelerator_batch',
  'fellowship',
  'military_unit',
  'organization',
]);

/**
 * Providers report today's headcount; scoring needs the size at the time of
 * the affiliation. Companies grow, so age `now` backwards by compounding
 * `ANNUAL_GROWTH` over `yearsAgo`, floored at `MIN_HEADCOUNT` so the model
 * never claims an employer of five-or-fewer people existed.
 *
 * Returns the current value unaged when `yearsAgo` is null (unknowable) or
 * non-positive (ongoing), and null when there is no current headcount to age.
 */
export function estimateHeadcountThen(now: number | null, yearsAgo: number | null): number | null {
  if (now === null) return null;
  if (yearsAgo === null || yearsAgo <= 0) return now;
  const aged = now / Math.pow(ANNUAL_GROWTH, yearsAgo);
  return Math.max(MIN_HEADCOUNT, Math.round(aged));
}

function hasNarrowCeiling(kind: EntityKind): boolean {
  return NARROW_KINDS.has(kind);
}

function estimateAffiliationSize(
  affiliation: Affiliation,
  entities: Map<string, Entity>,
  now: YearMonth,
): Affiliation {
  // A provider-supplied real size beats this heuristic; leave it alone.
  if (affiliation.sizeEst !== null) return affiliation;

  const entity = entities.get(affiliation.entityId);
  if (!entity) return affiliation;

  const narrow = hasNarrowCeiling(entity.kind);

  let baseHeadcount = entity.headcountCurrent;
  if (baseHeadcount === null && narrow && entity.parentEntityId !== null) {
    const parent = entities.get(entity.parentEntityId);
    baseHeadcount = parent?.headcountCurrent ?? null;
  }

  // Unresolvable size is genuine uncertainty; scoring treats it as such, so
  // no guess is substituted.
  if (baseHeadcount === null) return affiliation;

  const yearsAgo = endedYearsAgo(affiliation.interval, now);
  const aged = estimateHeadcountThen(baseHeadcount, yearsAgo);
  if (aged === null) return affiliation;

  const sizeEst = narrow ? Math.min(aged, NAMED_UNIT_CEILING) : aged;
  const sizeBasis: SizeBasis = affiliation.sizeBasis ?? (narrow ? 'kind_prior' : 'headcount_aged');

  return { ...affiliation, sizeEst, sizeBasis };
}

/**
 * Fills `sizeEst` on every affiliation that lacks one. Returns copies — the
 * input `people` array, its `Person` objects, and their `affiliations` are
 * never mutated.
 */
export function estimateSizes(people: Person[], entities: Map<string, Entity>, now: YearMonth): Person[] {
  return people.map((person) => ({
    ...person,
    affiliations: person.affiliations.map((affiliation) => estimateAffiliationSize(affiliation, entities, now)),
  }));
}
