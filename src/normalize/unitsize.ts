import type {
  Affiliation, Entity, EntityKind, FunctionShares, Person, SizeBasis, YearMonth,
} from '../types.js';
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

/**
 * Ceiling on how many years of growth are ever compounded.
 *
 * 15% a year is a startup's rate, and compounding it across decades produces
 * discounts no company has ever sustained. Uncapped, the model claimed McKinsey had
 * 756 people 28 years ago (37,831 today) and Intel 6,793 twenty years ago (111,179
 * today) — off by roughly an order of magnitude against publicly known figures of
 * about 9,000 and 100,000 respectively. Those numbers are approximate and not
 * independently verified here, but the a-priori point stands on its own: 1.15^28 is
 * a 50x discount, and nothing grows 15% a year for 28 years.
 *
 * Capping at 8 years bounds the discount at 1.15^8, about 3.1x. That is still wrong
 * for any specific company, but wrong within a factor of a few rather than a factor
 * of fifty, and it errs in the SAFE direction: over-sizing enlarges the denominator
 * and suppresses a weak edge, where under-sizing manufactures a strong one. Every
 * size error this project has found cost more when it ran low.
 *
 * The honest fix is a growth curve per company, for which `foundedOn` is already on
 * the company record — a firm founded in 1926 was not a fiftieth of its present size
 * in 1998. This cap is a bound on the error, not a model of growth.
 */
export const MAX_AGED_YEARS = 8;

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

// `company_function` is deliberately absent from NARROW_KINDS. A function is not
// a named team and must not be sized like one: "Global Markets Technology,
// Mumbai" is order-100 people whatever the bank's size, so NAMED_UNIT_CEILING
// fits it, but engineering at an 1,800-person company is several hundred, and
// capping it at 120 would overstate two engineers' closeness as badly as the full
// headcount understates it. It is sized as a share of the parent instead.
//
// The shares are tunable priors living in `config/scoring.toml` under
// `[entity.function_share]`, and reach this module as a required parameter. Not
// defaulted: a fallback constant here would be a second source of truth that
// silently wins whenever a caller forgets to pass the config, which is exactly
// what moving them into the config file was meant to prevent.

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
  const compounded = Math.min(yearsAgo, MAX_AGED_YEARS);
  const aged = now / Math.pow(ANNUAL_GROWTH, compounded);
  return Math.max(MIN_HEADCOUNT, Math.round(aged));
}

/**
 * A company page whose NAME declares the company was absorbed.
 *
 * After an acquisition the page becomes a shell inside the buyer, and its headcount stops
 * describing the company that once existed. Aging that number backwards is then not merely
 * imprecise, it is backwards: the independent company was almost always LARGER than the
 * remnant, and dividing by a growth rate pushes the estimate further down.
 *
 * This produced the single highest-scoring lead in a 4,426-target run. NuView Systems' page
 * reads "NuView Systems (acquired by Ignite Technologies in July 2014)", carries a headcount
 * of 20 and a domain of ignitetech.com. Aged back to 2011 that became SEVEN people, which
 * lands in the smallest size bucket and takes the largest factor in the system — 2.4. The
 * pair scored 0.92 on it. The model was asked for a historical figure and declined, exactly
 * as instructed for obscure companies, so nothing could catch it.
 *
 * "formerly" is deliberately NOT here. A rename preserves the organisation and its headcount
 * continuity; "Salesforce Marketing Cloud (formerly ExactTarget)" is the same people under a
 * new sign.
 */
const ABSORBED_RE = /\b(?:acquired|acquisition|now part of|a division of)\b/i;

function hasNarrowCeiling(kind: EntityKind): boolean {
  return NARROW_KINDS.has(kind);
}

function estimateAffiliationSize(
  affiliation: Affiliation,
  entities: Map<string, Entity>,
  now: YearMonth,
  functionShares: FunctionShares,
): Affiliation {
  // A provider-supplied real size beats this heuristic; leave it alone.
  if (affiliation.sizeEst !== null) return affiliation;

  const entity = entities.get(affiliation.entityId);
  const kind = entity?.kind ?? affiliation.entityKind;
  const isFunction = kind === 'company_function';
  const narrow = hasNarrowCeiling(kind);

  let baseHeadcount = entity?.headcountCurrent ?? null;
  // The parent company, resolved once and reused: it carries both the headcount a
  // narrow affiliation inherits and the measured function distribution. A function
  // slice's own entity id is `company_function:<parent>|<fn>`, so looking the shares
  // up on `entity` finds nothing — that lookup returns the slice, not the company.
  const parentId = entity?.parentEntityId ?? parentOf(affiliation.entityId);
  const parentEntity = parentId === null ? undefined : entities.get(parentId);

  // Inherit the parent's headcount. The parent is resolved from the child's own
  // id rather than only from `entity.parentEntityId`, because a child entity
  // frequently has no `Entity` record of its own — units, cohorts and function
  // slices are synthesised from titles during extraction, while the entity map is
  // built from what the providers returned. Requiring a record meant every such
  // affiliation silently kept `sizeEst: null` and fell into the unknown-size
  // scoring bucket, discarding the one term that makes a narrow group score like
  // the small group it was.
  if (baseHeadcount === null && (narrow || isFunction)) {
    baseHeadcount = parentEntity?.headcountCurrent ?? null;
  }

  // Unresolvable size is genuine uncertainty; scoring treats it as such, so
  // no guess is substituted.
  if (baseHeadcount === null) return affiliation;

  const yearsAgo = endedYearsAgo(affiliation.interval, now);

  // An absorbed company's current headcount describes the remnant, not the company somebody
  // actually worked at. Refusing to age it leaves the size unknown, which scoring already
  // treats as uncertainty and prices conservatively — the right answer when the true figure
  // is unknowable and the error would otherwise run toward "tiny company, maximum factor".
  const absorbedName = ABSORBED_RE.test(entity?.name ?? '') || ABSORBED_RE.test(parentEntity?.name ?? '');
  if (absorbedName && yearsAgo !== null && yearsAgo > 0) return affiliation;

  const aged = estimateHeadcountThen(baseHeadcount, yearsAgo);
  if (aged === null) return affiliation;

  let sizeEst: number;
  if (isFunction) {
    // A share of the company, floored at MIN_HEADCOUNT but never above the
    // company itself, and never capped at NAMED_UNIT_CEILING: engineering at a
    // large company really is hundreds of people.
    //
    // The upper clamp matters at the small end. `estimateHeadcountThen` returns
    // an ongoing affiliation's headcount unfloored, so a 3-person company stays
    // 3 — while the slice's MIN_HEADCOUNT floor made its "engineering team" 5,
    // larger than the whole company. That inverted the narrowing precisely where
    // it should be strongest: a bigger denominator scores lower, so the function
    // edge came out weaker than the company edge at the tiniest, most
    // informative employers.
    // The company's own measured distribution wins over the configured prior. The
    // priors are a fallback for companies whose LinkedIn page carried no
    // peopleStats block; real distributions are too variable to approximate with
    // one number (engineering: 15% at Deel, 54% at Layerup, prior 35%).
    const fn = affiliation.function?.value ?? 'other';
    const measured = (parentEntity ?? entity)?.functionShares?.[fn];
    const share = typeof measured === 'number' && measured > 0 ? measured : functionShares[fn];
    sizeEst = Math.min(aged, Math.max(MIN_HEADCOUNT, Math.round(aged * share)));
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
export function estimateSizes(
  people: Person[],
  entities: Map<string, Entity>,
  now: YearMonth,
  functionShares: FunctionShares,
): Person[] {
  return people.map((person) => ({
    ...person,
    affiliations: person.affiliations.map((affiliation) =>
      estimateAffiliationSize(affiliation, entities, now, functionShares),
    ),
  }));
}
