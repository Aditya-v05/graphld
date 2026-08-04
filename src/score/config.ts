import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { EntityKind, Function_, FunctionShares, Seniority } from '../types.js';
import { ENTITY_KINDS, FUNCTIONS } from '../types.js';

const FUNCTION_VALUES = [...FUNCTIONS] as [Function_, ...Function_[]];
const FunctionSchema = z.enum(FUNCTION_VALUES);

const ENTITY_KIND_VALUES = [...ENTITY_KINDS] as [EntityKind, ...EntityKind[]];
const EntityKindSchema = z.enum(ENTITY_KIND_VALUES);

const BucketRowSchema = z
  .object({ max: z.number().int().nonnegative(), factor: z.number().positive() })
  .strict();

const BucketsSchema = z.object({
  buckets: z.array(BucketRowSchema).min(1),
  above: z.number().positive(),
});

const GapRowSchema = z
  .object({
    zero: z.number().min(0).max(1),
    short: z.number().min(0).max(1),
    medium: z.number().min(0).max(1),
    long: z.number().min(0).max(1),
    very_long: z.number().min(0).max(1),
    untimed: z.number().min(0).max(1),
  })
  .strict();

/**
 * A function's share of headcount: a fraction, and never zero — a zero share
 * would size every slice of that function at the MIN_HEADCOUNT floor regardless
 * of the company, which is a fabricated closeness rather than a small one.
 */
const FunctionShare = z.number().positive().max(1);

const RawConfigSchema = z.object({
  version: z.string().min(1),
  edge_clamp: z.number().min(0).max(1),
  max_paths_per_champion: z.number().int().positive(),
  adjacent_function_pairs: z.array(z.tuple([FunctionSchema, FunctionSchema])),
  corroboration: z
    .object({
      edge_weights: z.array(z.number().min(0).max(1)).min(1),
      max_edges: z.number().int().positive(),
    })
    .strict(),
  self_dated_kinds: z.array(EntityKindSchema).readonly(),
  base: z
    .object({
      company: z.number().min(0).max(1),
      company_unit: z.number().min(0).max(1),
      company_function: z.number().min(0).max(1),
      company_cohort: z.number().min(0).max(1),
      school: z.number().min(0).max(1),
      program: z.number().min(0).max(1),
      accelerator_batch: z.number().min(0).max(1),
      fellowship: z.number().min(0).max(1),
      military_unit: z.number().min(0).max(1),
      organization: z.number().min(0).max(1),
    })
    .strict(),
  path: z.object({
    extra_hop_penalty: z.number().positive().max(1),
    extra_hop_penalty_current_colleague: z.number().positive().max(1),
  }).strict(),
  entity: z
    .object({
      size: BucketsSchema.extend({ unknown: z.number().positive(), cohort_share: z.number().positive().max(1) }).strict(),
      duration: BucketsSchema.strict(),
      function: z
        .object({
          same: z.number().positive(),
          adjacent: z.number().positive(),
          distant: z.number().positive(),
          unknown: z.number().positive(),
        })
        .strict(),
      // Every function needs a share, and `.strict()` rejects any key that is
      // not one: a missing entry would silently size that function's slice as
      // the whole company, and a stray one would never be read.
      function_share: z
        .object({
          sales: FunctionShare,
          marketing: FunctionShare,
          engineering: FunctionShare,
          product: FunctionShare,
          design: FunctionShare,
          finance: FunctionShare,
          legal: FunctionShare,
          operations: FunctionShare,
          hr: FunctionShare,
          data: FunctionShare,
          support: FunctionShare,
          exec: FunctionShare,
          other: FunctionShare,
        })
        .strict(),
      seniority: z
        .object({
          mgr_report: z.number().positive(),
          same_tier: z.number().positive(),
          one_tier_apart: z.number().positive(),
          two_tiers_apart: z.number().positive(),
          far_apart: z.number().positive(),
        })
        .strict(),
      location: z.object({
        same_city: z.number().positive(),
        different_city: z.number().positive(),
        unknown: z.number().positive(),
      }).strict(),
      investor_reach: z.object({
        soften_below: z.number().positive(),
        founder: z.number().positive(), cxo: z.number().positive(), vp: z.number().positive(),
        director: z.number().positive(), manager: z.number().positive(), lead: z.number().positive(),
        senior_ic: z.number().positive(), ic: z.number().positive(), unknown: z.number().positive(),
      }).strict(),
      recency: BucketsSchema.extend({ unknown: z.number().positive() }).strict(),
    })
    .strict(),
  gap: z
    .object({
      small: GapRowSchema,
      medium: GapRowSchema,
      large: GapRowSchema,
    })
    .strict(),
  recommendation: z
    .object({
      written: z.number().positive().max(1),
      received: z.number().positive().max(1),
    })
    .strict(),
  artifact: z
    .object({
      patent: z.number().min(0).max(1),
      publication: z.number().min(0).max(1),
      project: z.number().min(0).max(1),
    })
    .strict(),
  colleague: z
    .object({
      base: z.number().min(0).max(1),
      headcount: BucketsSchema.extend({ unknown: z.number().positive() }).strict(),
      function: z
        .object({
          same: z.number().positive(),
          adjacent: z.number().positive(),
          distant: z.number().positive(),
        })
        .strict(),
      seniority: z
        .object({
          both_vp_plus: z.number().positive(),
          same_tier: z.number().positive(),
          one_tier_apart: z.number().positive(),
          two_tiers_apart: z.number().positive(),
          far_apart: z.number().positive(),
        })
        .strict(),
      tenure: z
        .object({
          both_long: z.number().positive(),
          either_short: z.number().positive(),
        })
        .strict(),
    })
    .strict(),
});

type RawConfig = z.infer<typeof RawConfigSchema>;

export interface BucketRow {
  max: number;
  factor: number;
}

export interface BucketedFactor {
  buckets: BucketRow[];
  above: number;
}

export interface GapRow {
  zero: number;
  short: number;
  medium: number;
  long: number;
  veryLong: number;
  untimed: number;
}

/** Base rate per entity kind — every `EntityKind` except `artifact`. */
export type BaseRates = Record<Exclude<EntityKind, 'artifact'>, number>;

export interface ScoringConfig {
  version: string;
  edgeClamp: number;
  maxPathsPerChampion: number;
  /** Multiplier per hop beyond the first. Prices the handoff, not the acquaintance. */
  extraHopPenalty: number;
  extraHopPenaltyCurrentColleague: number;
  adjacentFunctionPairs: Array<[Function_, Function_]>;
  corroboration: { edgeWeights: number[]; maxEdges: number };
  /** Kinds whose identity fixes the time window; see config/scoring.toml. */
  selfDatedKinds: readonly EntityKind[];
  base: BaseRates;
  entity: {
    size: BucketedFactor & { unknown: number; cohortShare: number };
    duration: BucketedFactor;
    function: { same: number; adjacent: number; distant: number; unknown: number };
    functionShare: FunctionShares;
    seniority: {
      mgrReport: number;
      sameTier: number;
      oneTierApart: number;
      twoTiersApart: number;
      farApart: number;
    };
    location: { same_city: number; different_city: number; unknown: number };
    investorReach: Record<Seniority | 'unknown', number> & { softenBelow: number };
    recency: BucketedFactor & { unknown: number };
  };
  gap: { small: GapRow; medium: GapRow; large: GapRow };
  recommendation: { written: number; received: number };
  artifact: { patent: number; publication: number; project: number };
  colleague: {
    base: number;
    headcount: BucketedFactor & { unknown: number };
    function: { same: number; adjacent: number; distant: number };
    seniority: {
      bothVpPlus: number;
      sameTier: number;
      oneTierApart: number;
      twoTiersApart: number;
      farApart: number;
    };
    tenure: { bothLong: number; eitherShort: number };
  };
}

function toGapRow(r: RawConfig['gap']['small']): GapRow {
  return {
    zero: r.zero,
    short: r.short,
    medium: r.medium,
    long: r.long,
    veryLong: r.very_long,
    untimed: r.untimed,
  };
}

/**
 * Reads and validates `config/scoring.toml`. Every constant the scorer uses
 * lives in this one file, versioned, so the eval loop (design §12) can
 * retune without touching code. Throws on any missing or malformed field —
 * a scorer silently defaulting a constant is worse than one that fails to
 * load.
 */
export function loadScoringConfig(path = 'config/scoring.toml'): ScoringConfig {
  const raw = RawConfigSchema.parse(parse(readFileSync(path, 'utf8')));

  return {
    version: raw.version,
    edgeClamp: raw.edge_clamp,
    maxPathsPerChampion: raw.max_paths_per_champion,
    extraHopPenalty: raw.path.extra_hop_penalty,
    extraHopPenaltyCurrentColleague: raw.path.extra_hop_penalty_current_colleague,
    adjacentFunctionPairs: raw.adjacent_function_pairs.map(([a, b]) => [a, b]),
    corroboration: {
      edgeWeights: raw.corroboration.edge_weights,
      maxEdges: raw.corroboration.max_edges,
    },
    selfDatedKinds: raw.self_dated_kinds,
    base: raw.base,
    entity: {
      size: { ...raw.entity.size, cohortShare: raw.entity.size.cohort_share },
      duration: { ...raw.entity.duration },
      function: raw.entity.function,
      functionShare: raw.entity.function_share,
      seniority: {
        mgrReport: raw.entity.seniority.mgr_report,
        sameTier: raw.entity.seniority.same_tier,
        oneTierApart: raw.entity.seniority.one_tier_apart,
        twoTiersApart: raw.entity.seniority.two_tiers_apart,
        farApart: raw.entity.seniority.far_apart,
      },
      location: { ...raw.entity.location },
      investorReach: {
        founder: raw.entity.investor_reach.founder,
        cxo: raw.entity.investor_reach.cxo,
        vp: raw.entity.investor_reach.vp,
        director: raw.entity.investor_reach.director,
        manager: raw.entity.investor_reach.manager,
        lead: raw.entity.investor_reach.lead,
        senior_ic: raw.entity.investor_reach.senior_ic,
        ic: raw.entity.investor_reach.ic,
        unknown: raw.entity.investor_reach.unknown,
        softenBelow: raw.entity.investor_reach.soften_below,
      },
      recency: { ...raw.entity.recency },
    },
    gap: {
      small: toGapRow(raw.gap.small),
      medium: toGapRow(raw.gap.medium),
      large: toGapRow(raw.gap.large),
    },
    recommendation: raw.recommendation,
    artifact: raw.artifact,
    colleague: {
      base: raw.colleague.base,
      headcount: { ...raw.colleague.headcount },
      function: raw.colleague.function,
      seniority: {
        bothVpPlus: raw.colleague.seniority.both_vp_plus,
        sameTier: raw.colleague.seniority.same_tier,
        oneTierApart: raw.colleague.seniority.one_tier_apart,
        twoTiersApart: raw.colleague.seniority.two_tiers_apart,
        farApart: raw.colleague.seniority.far_apart,
      },
      tenure: {
        bothLong: raw.colleague.tenure.both_long,
        eitherShort: raw.colleague.tenure.either_short,
      },
    },
  };
}

/**
 * Looks up the factor for `value` in an ascending list of `{ max, factor }`
 * buckets — the first bucket whose `max` is at least `value` wins, and
 * `above` covers everything past the last bucket. Buckets are assumed
 * sorted ascending by `max`, which every table in `scoring.toml` is.
 */
export function bucketFactor(value: number, buckets: readonly BucketRow[], above: number): number {
  for (const bucket of buckets) {
    if (value <= bucket.max) return bucket.factor;
  }
  return above;
}

export type FunctionRelation = 'same' | 'adjacent' | 'distant' | 'unknown';

/**
 * Classifies a pair of functions for the shared/adjacent/distant/unknown
 * factor tables used by both the entity and colleague scorers. `unknown`
 * when either side's function was never derived — absence of a signal,
 * not evidence of distance.
 */
export function functionRelation(
  a: Function_ | null,
  b: Function_ | null,
  cfg: ScoringConfig,
): FunctionRelation {
  if (a === null || b === null) return 'unknown';
  if (a === b) return 'same';
  const adjacent = cfg.adjacentFunctionPairs.some(
    ([x, y]) => (x === a && y === b) || (x === b && y === a),
  );
  return adjacent ? 'adjacent' : 'distant';
}

type SizeBand = 'small' | 'medium' | 'large';

/**
 * `size <= 40` is small, `41-150` is medium, everything else — including an
 * unknown size — is large. An unknown `sizeEst` falls in the large band on
 * purpose: a gap needs positive evidence the entity was small before it is
 * worth anything (design §7.2).
 */
/**
 * Does this entity's NAME state a time window?
 *
 * Self-dating is a property of the label, not of the entity kind, and conflating the two was
 * a real scoring hole. `self_dated_kinds` includes `company_cohort`, which turns duration AND
 * gap neutral — correct for "Y Combinator S21", whose identity IS a window, but
 * `company_cohort` is a grab-bag that also holds generic labels like "Internship" and
 * "Investors and Board", whose identity states nothing about when.
 *
 * The consequence was that both penalties vanished for exactly the pairs that needed them.
 * Two EMC interns 64 MONTHS apart — five years, different intern classes entirely — took no
 * gap penalty at all and scored 0.39. Two board members sharing 2 months took no duration
 * penalty and scored 0.20. A cohort's whole meaning is co-presence, so a cohort match with a
 * five-year gap is not a weak signal, it is a category error: they were in different cohorts.
 *
 * A label qualifies when it pins a year, a season, or a batch code — "S21", "W2021",
 * "Class of 2015", "Summer 2019 Internship", "Analyst Program 2018".
 */
export function labelFixesWindow(entityName: string): boolean {
  const t = entityName.toLowerCase();
  if (/\b(19|20)\d{2}\b/.test(t)) return true;             // any explicit year
  // Batch codes: W21, S 21, and the four-digit W2021 — whose year is not preceded by a word
  // boundary, so the year test above cannot see it.
  if (/\b[ws]\s?(?:19|20)?\d{2}\b/.test(t)) return true;
  if (/\bclass of\b/.test(t)) return true;
  if (/\b(winter|spring|summer|fall|autumn)\b/.test(t)) return true;
  return false;
}

function sizeBand(sizeEst: number | null): SizeBand {
  if (sizeEst === null) return 'large';
  if (sizeEst <= 40) return 'small';
  if (sizeEst <= 150) return 'medium';
  return 'large';
}

/**
 * `f_gap` — the size-gated sequential-affiliation factor (design §7.2). A
 * `null` `gapMonths` means the affiliation is untimed (no known start and
 * no known end on at least one side) and gets its own `untimed` row, never
 * the widest-gap row: undated is a state, not a distance.
 */
export function gapFactor(gapMonths: number | null, sizeEst: number | null, cfg: ScoringConfig): number {
  const row = cfg.gap[sizeBand(sizeEst)];
  if (gapMonths === null) return row.untimed;
  if (gapMonths === 0) return row.zero;
  if (gapMonths <= 12) return row.short;
  if (gapMonths <= 36) return row.medium;
  if (gapMonths <= 84) return row.long;
  return row.veryLong;
}
