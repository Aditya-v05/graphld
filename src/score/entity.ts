import type { EntityCandidate } from '../match/entity.js';
import { startYear } from '../interval.js';
import type { Edge, EntityKind, Location_ } from '../types.js';
import { seniorityTier } from '../types.js';
import type { ScoringConfig } from './config.js';
import { bucketFactor, functionRelation, gapFactor } from './config.js';

/**
 * No adjustment. Used wherever a factor's design-table cell is genuinely
 * absent (e.g. an unknown seniority on either side) rather than guessed:
 * multiplying by `1` records "no evidence" without inventing a number.
 */
const NEUTRAL = 1.0;

function evidenceLocation(a: Location_ | null, b: Location_ | null): 'sameCity' | 'sameCountry' | 'different' | 'unknown' {
  if (a === null || b === null) return 'unknown';
  if (a.city !== null && b.city !== null && a.city === b.city) return 'sameCity';
  if (a.country !== null && b.country !== null) return a.country === b.country ? 'sameCountry' : 'different';
  return 'unknown';
}

function evidenceCity(a: Location_ | null, b: Location_ | null): string | null {
  const cityA = a?.city ?? null;
  const cityB = b?.city ?? null;
  if (cityA !== null && cityA === cityB) return cityA;
  return cityA ?? cityB;
}

/**
 * Seniority factor for the entity-overlap scorer (design §7.1). `mgrReport`
 * fires when the two sides are exactly one tier apart *and* share the same
 * function — the shape an actual manager/report pair has, as opposed to two
 * people one tier apart in unrelated functions. `twoTiersApart` and the
 * "no unit match" carve-out for 3+ tiers apart are not in the design table
 * (it only names mgr/report, same-tier, one-tier-apart, and "3+ apart with
 * no unit match"); this fills the gap by treating a shared `company_unit`
 * candidate — the two are already confirmed in the same narrow team — as
 * exempt from the harshest penalty, falling back to `twoTiersApart` instead.
 */
function entitySeniorityFactor(c: EntityCandidate, cfg: ScoringConfig): number {
  const sa = c.from.seniority?.value ?? null;
  const sb = c.to.seniority?.value ?? null;
  if (sa === null || sb === null) return NEUTRAL;

  const diff = Math.abs(seniorityTier(sa) - seniorityTier(sb));
  const fnA = c.from.function?.value ?? null;
  const fnB = c.to.function?.value ?? null;
  const sameFunction = fnA !== null && fnA === fnB;
  const s = cfg.entity.seniority;

  if (diff === 0) return s.sameTier;
  if (diff === 1) return sameFunction ? s.mgrReport : s.oneTierApart;
  if (diff === 2) return s.twoTiersApart;
  return c.entityKind === 'company_unit' ? s.twoTiersApart : s.farApart;
}

/**
 * Scores one entity-overlap candidate (design §7.1):
 * `p = clamp(base × f_size × f_duration × f_gap × f_function × f_location
 *            × f_seniority × f_recency × interval_confidence)`.
 *
 * Throws for an `artifact` candidate — artifacts are proof, not inference,
 * and score by override via `scoreArtifact` instead; reaching this function
 * with one is a bug. Throws when `entityKind` has no configured base rate,
 * rather than silently defaulting.
 */
export function scoreEntity(c: EntityCandidate, cfg: ScoringConfig): Edge {
  if (c.entityKind === 'artifact') {
    throw new Error(
      `scoreEntity: '${c.entityId}' is an artifact candidate; artifacts score by override via scoreArtifact, not scoreEntity`,
    );
  }
  const kind: Exclude<EntityKind, 'artifact'> = c.entityKind;
  const base = cfg.base[kind];
  if (base === undefined) {
    throw new Error(`scoreEntity: no base rate configured for entity kind '${kind}'`);
  }

  const size = c.sizeEst === null ? cfg.entity.size.unknown : bucketFactor(c.sizeEst, cfg.entity.size.buckets, cfg.entity.size.above);
  const duration = bucketFactor(c.overlap.months, cfg.entity.duration.buckets, cfg.entity.duration.above);
  const gap = gapFactor(c.gapMonths, c.sizeEst, cfg);

  const funcRel = functionRelation(c.from.function?.value ?? null, c.to.function?.value ?? null, cfg);
  const fn = cfg.entity.function[funcRel];

  const locRel = evidenceLocation(c.from.location, c.to.location);
  const location = cfg.entity.location[locRel];

  const seniority = entitySeniorityFactor(c, cfg);

  const recency =
    c.endedYearsAgo === null
      ? cfg.entity.recency.unknown
      : bucketFactor(c.endedYearsAgo, cfg.entity.recency.buckets, cfg.entity.recency.above);

  const intervalConfidence = c.overlap.confidence;

  const raw = base * size * duration * gap * fn * location * seniority * recency * intervalConfidence;
  const probability = Math.min(cfg.edgeClamp, raw);

  return {
    kind: 'entity',
    fromPersonId: c.fromPersonId,
    toPersonId: c.toPersonId,
    probability,
    factors: { base, size, duration, gap, function: fn, location, seniority, recency, intervalConfidence },
    evidence: {
      kind: 'entity',
      entityId: c.entityId,
      entityName: c.entityName,
      entityKind: kind,
      sizeEst: c.sizeEst,
      sizeBasis: c.from.sizeBasis ?? c.to.sizeBasis,
      city: evidenceCity(c.from.location, c.to.location),
      months: c.overlap.months,
      gapMonths: c.gapMonths ?? 0,
      intervalConfidence,
      fromRole: c.from.roleRaw,
      toRole: c.to.roleRaw,
      fromYear: startYear(c.from.interval),
      toYear: startYear(c.to.interval),
    },
  };
}

/**
 * Scores a shared-artifact candidate by override (design §7.3): the
 * configured floor for its `artifactKind`, with no multiplier chain. A
 * shared patent between two people at a 40,000-person employer would be
 * shredded by `f_size` if run through `scoreEntity`; nothing else the model
 * knows should be able to argue a shared patent down, so this bypasses the
 * chain entirely.
 *
 * Throws for anything other than an `artifact` candidate, and throws if
 * neither affiliation records an `artifactKind` — an artifact-kind
 * candidate with no artifact kind is a bug in extraction, not a case to
 * silently score.
 */
export function scoreArtifact(c: EntityCandidate, cfg: ScoringConfig): Edge {
  if (c.entityKind !== 'artifact') {
    throw new Error(`scoreArtifact: '${c.entityId}' is not an artifact candidate (kind '${c.entityKind}')`);
  }
  const artifactKind = c.from.artifactKind ?? c.to.artifactKind;
  if (artifactKind === null) {
    throw new Error(`scoreArtifact: artifact candidate '${c.entityId}' has no artifactKind on either side`);
  }

  const floor = cfg.artifact[artifactKind];
  const probability = Math.min(cfg.edgeClamp, floor);
  const year = startYear(c.from.interval) ?? startYear(c.to.interval);

  return {
    kind: 'artifact',
    fromPersonId: c.fromPersonId,
    toPersonId: c.toPersonId,
    probability,
    factors: { floor },
    evidence: {
      kind: 'artifact',
      entityId: c.entityId,
      entityName: c.entityName,
      artifactKind,
      year,
    },
  };
}
