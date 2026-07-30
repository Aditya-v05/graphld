import type { Affiliation, Entity, EntityKind, Function_, Person, SizeBasis, YearMonth } from '../types.js';
import { endedYearsAgo } from '../interval.js';
import { parentOf } from '../entities.js';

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
 * Rough share of a company's headcount by function.
 *
 * A function is not a named team and must not be sized like one. "Global Markets
 * Technology, Mumbai" is order-100 people whatever the bank's size, so
 * `NAMED_UNIT_CEILING` fits it; engineering at an 1,800-person software company
 * is several hundred, and capping it at 120 would overstate the closeness of two
 * engineers as badly as using the full headcount understates it.
 *
 * These are priors, not measurements — hence `sizeBasis: 'kind_prior'` — and they
 * are deliberately coarse. Their job is only to put a function slice in the right
 * order of magnitude relative to the whole company. They sum to more than 1
 * because titles overlap functions and no company matches one profile; the model
 * needs a defensible fraction, not a partition.
 */
export const FUNCTION_SHARES: Readonly<Record<Function_, number>> = {
  engineering: 0.35,
  sales: 0.2,
  support: 0.12,
  operations: 0.12,
  marketing: 0.08,
  data: 0.06,
  finance: 0.05,
  product: 0.05,
  hr: 0.04,
  design: 0.03,
  legal: 0.02,
  exec: 0.02,
  // Deliberately 1: an unclassified function narrows nothing, so it must not be
  // allowed to shrink the denominator and manufacture closeness.
  other: 1,
};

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
  const kind = entity?.kind ?? affiliation.entityKind;
  const isFunction = kind === 'company_function';
  const narrow = hasNarrowCeiling(kind);

  let baseHeadcount = entity?.headcountCurrent ?? null;

  // Inherit the parent's headcount. The parent is resolved from the child's own
  // id rather than only from `entity.parentEntityId`, because a child entity
  // frequently has no `Entity` record of its own — units, cohorts and function
  // slices are synthesised from titles during extraction, while the entity map is
  // built from what the providers returned. Requiring a record meant every such
  // affiliation silently kept `sizeEst: null` and fell into the unknown-size
  // scoring bucket, discarding the one term that makes a narrow group score like
  // the small group it was.
  if (baseHeadcount === null && (narrow || isFunction)) {
    const parentId = entity?.parentEntityId ?? parentOf(affiliation.entityId);
    if (parentId !== null) baseHeadcount = entities.get(parentId)?.headcountCurrent ?? null;
  }

  // Unresolvable size is genuine uncertainty; scoring treats it as such, so
  // no guess is substituted.
  if (baseHeadcount === null) return affiliation;

  const yearsAgo = endedYearsAgo(affiliation.interval, now);
  const aged = estimateHeadcountThen(baseHeadcount, yearsAgo);
  if (aged === null) return affiliation;

  let sizeEst: number;
  if (isFunction) {
    // A share of the company, floored but never capped at NAMED_UNIT_CEILING:
    // engineering at a large company really is hundreds of people.
    const share = FUNCTION_SHARES[affiliation.function?.value ?? 'other'];
    sizeEst = Math.max(MIN_HEADCOUNT, Math.round(aged * share));
  } else {
    sizeEst = narrow ? Math.min(aged, NAMED_UNIT_CEILING) : aged;
  }

  const sizeBasis: SizeBasis =
    affiliation.sizeBasis ?? (narrow || isFunction ? 'kind_prior' : 'headcount_aged');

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
