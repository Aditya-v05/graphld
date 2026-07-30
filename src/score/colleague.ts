import type { InternalCandidate } from '../match/internal.js';
import { toMonthIndex } from '../interval.js';
import type { Edge, Interval, Seniority, YearMonth } from '../types.js';
import { seniorityTier } from '../types.js';
import type { ScoringConfig } from './config.js';
import { bucketFactor, functionRelation } from './config.js';

/**
 * No adjustment. Used for the cells the design's colleague table (§7.4)
 * genuinely leaves open — an undetermined function on either side, or a
 * seniority/tenure combination outside the three named buckets — rather
 * than inventing a number for them.
 */
const NEUTRAL = 1.0;

/** Whole months of tenure at `interval`'s start, or `null` if unknowable. */
function tenureMonths(interval: Interval, now: YearMonth): number | null {
  if (interval.start.kind !== 'known') return null;
  return toMonthIndex(now) - toMonthIndex(interval.start.at);
}

/**
 * `both >18mo → 1.15`, `either <3mo → 0.6` (design §7.4). The mixed middle
 * ground, and the case where a side's start date is unknown, get no
 * adjustment: absence of evidence for either extreme is not evidence of
 * the other.
 */
function tenureFactor(from: Interval, to: Interval, now: YearMonth, cfg: ScoringConfig): number {
  const a = tenureMonths(from, now);
  const b = tenureMonths(to, now);
  if ((a !== null && a < 3) || (b !== null && b < 3)) return cfg.colleague.tenure.eitherShort;
  if (a !== null && b !== null && a > 18 && b > 18) return cfg.colleague.tenure.bothLong;
  return NEUTRAL;
}

/**
 * `both VP+ → 1.7` fires on tier alone — both at vp-or-above — regardless
 * of exact tier match, encoding the leadership-team effect (design §7.4).
 * `oneTierApart` / `twoTiersApart` are not in the design table (it only
 * names both-VP+, same-tier, and 3+ apart); interpolated linearly between
 * `sameTier` and `farApart`.
 */
function colleagueSeniorityFactor(
  from: Seniority | null,
  to: Seniority | null,
  cfg: ScoringConfig,
): number {
  if (from === null || to === null) return NEUTRAL;
  const s = cfg.colleague.seniority;
  const ta = seniorityTier(from);
  const tb = seniorityTier(to);
  const vpTier = seniorityTier('vp');
  if (ta >= vpTier && tb >= vpTier) return s.bothVpPlus;

  const diff = Math.abs(ta - tb);
  if (diff === 0) return s.sameTier;
  if (diff === 1) return s.oneTierApart;
  if (diff === 2) return s.twoTiersApart;
  return s.farApart;
}

/**
 * Scores a present-day colleague candidate (design §7.4):
 * `p = clamp(base × f_headcount × f_function × f_seniority × f_tenure)`.
 *
 * Kept as its own scorer rather than a case of the entity-overlap scorer:
 * there is no shared history and no interval to intersect, so its strength
 * comes entirely from present org structure — headcount, function
 * adjacency, and seniority proximity — plus how long each side has been in
 * seat.
 */
export function scoreColleague(c: InternalCandidate, cfg: ScoringConfig, now: YearMonth): Edge {
  const base = cfg.colleague.base;

  const headcount =
    c.headcount === null
      ? cfg.colleague.headcount.unknown
      : bucketFactor(c.headcount, cfg.colleague.headcount.buckets, cfg.colleague.headcount.above);

  const funcRel = functionRelation(
    c.fromAffiliation.function?.value ?? null,
    c.toAffiliation.function?.value ?? null,
    cfg,
  );
  const fn = funcRel === 'unknown' ? NEUTRAL : cfg.colleague.function[funcRel];

  const seniority = colleagueSeniorityFactor(
    c.fromAffiliation.seniority?.value ?? null,
    c.toAffiliation.seniority?.value ?? null,
    cfg,
  );

  const tenure = tenureFactor(c.fromAffiliation.interval, c.toAffiliation.interval, now, cfg);

  const raw = base * headcount * fn * seniority * tenure;
  const probability = Math.min(cfg.edgeClamp, raw);

  return {
    kind: 'colleague',
    fromPersonId: c.fromPersonId,
    toPersonId: c.toPersonId,
    probability,
    factors: { base, headcount, function: fn, seniority, tenure },
    evidence: {
      kind: 'colleague',
      entityId: c.entityId,
      entityName: c.entityName,
      headcount: c.headcount,
      fromRole: c.fromAffiliation.roleRaw,
      toRole: c.toAffiliation.roleRaw,
      rosterFetchedAt: c.rosterFetchedAt,
      stale: c.stale,
    },
  };
}
