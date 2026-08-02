import type { EntityCandidate } from '../match/entity.js';
import { startYear } from '../interval.js';
import type { Edge, EntityKind, Location_ } from '../types.js';
import { seniorityTier } from '../types.js';
import type { ScoringConfig } from './config.js';
import { bucketFactor, functionRelation, gapFactor, labelFixesWindow } from './config.js';
import { isInvestorRole } from '../normalize/roles.js';
import { locationRelation } from '../normalize/location.js';

/**
 * No adjustment. Used wherever a factor's design-table cell is genuinely
 * absent (e.g. an unknown seniority on either side) rather than guessed:
 * multiplying by `1` records "no evidence" without inventing a number.
 */
const NEUTRAL = 1.0;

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
 * `p = clamp(base × f_size × f_duration × f_gap × f_function × f_seniority
 *            × f_recency × interval_confidence)`.
 *
 * There is deliberately no location factor. Co-location was considered and
 * dropped: remote work makes office proximity a weak proxy, LinkedIn's profile
 * location is current residence rather than where someone sat during a past job,
 * and a live probe showed `experience[].location` arriving null, so the factor
 * would rarely have fired on real data even if it were sound.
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

  // A dated cohort states its own time window in its identity. "Y Combinator S21"
  // IS a three-month window in summer 2021: two members were there together by
  // definition of membership, so the dates on their profiles are redundant
  // confirmation, not the evidence.
  //
  // Deriving a window from those dates anyway punishes twice over. Real S21
  // profiles carry year-only dates, and `overlapMonths` deliberately resolves
  // year-only to its shortest possible span — a December start against a January
  // end — so a genuine batchmate pair computed to ZERO months of overlap, taking
  // the shortest duration bucket (0.4) and an interval confidence near 0.40 from
  // the year-only and unknown-end penalties. Batchmates who demonstrably know
  // each other scored 0.005.
  //
  // So for these kinds duration and interval confidence go neutral, and the
  // discriminating work falls where it belongs: on size. A YC batch is a few
  // hundred founders; the alumni body around it is tens of thousands, and that
  // ratio is what separates "same batch" from "both did YC".
  //
  // The kind is necessary but NOT sufficient: the label has to actually state the window.
  // `company_cohort` is a grab-bag that holds "Class of 2015" alongside a generic
  // "Internship" and "Investors and Board", and treating the whole kind as self-dated
  // switched off both penalties for the pairs that most needed them — two EMC interns five
  // years apart scored 0.39 with no gap penalty, and a 2-month board overlap scored 0.20
  // with no duration penalty. A cohort's meaning is co-presence, so a cohort match across a
  // five-year gap is a category error rather than a weak signal: they were in different
  // cohorts.
  const selfDated = cfg.selfDatedKinds.includes(kind) && labelFixesWindow(c.entityName);
  const duration = selfDated
    ? 1
    : bucketFactor(c.overlap.months, cfg.entity.duration.buckets, cfg.entity.duration.above);
  // A positive overlap means the pair was simultaneous, so the gap factor is the
  // `zero` row by definition — whatever `gapMonths` managed to return.
  //
  // It frequently returns null, because establishing separation needs one side's END
  // and the other's START, and an end date is often missing. That null lands on the
  // `untimed` row, which for a large entity is 0.02 — a 50x penalty aimed at
  // affiliations with no dates at all. Two people who overlapped at university for 37
  // months were being charged it: the overlap was computed fine from their known
  // start dates, then the gap factor treated the same pair as undated. The gap factor
  // exists to price SEQUENTIAL affiliations and must never touch an overlapping one.
  const gap = selfDated ? 1 : gapFactor(c.overlap.months > 0 ? 0 : c.gapMonths, c.sizeEst, cfg);

  // How far an investor's relationship actually reaches into a company.
  //
  // An investor sits across the table from founders and the exec team; that is who they
  // diligence and who calls them. It is not the engineering manager three levels down — and
  // nothing here could tell those apart, because an investor role plus any counterparty at
  // the same company produced the same twelve-person "Investors and Board" cohort whoever the
  // counterparty was. Live: Bussgang as an INVESTOR in Codecademy matched its ENGINEERING
  // MANAGER at 0.30, scoring identically to Bussgang as a BOARD MEMBER at edX matched to its
  // Chief Data Scientist. Only the second is a relationship.
  //
  // Applied only when the match is ASYMMETRIC. Two partners at the same fund are peers and
  // keep full strength, which is what makes the fund-to-fund hop still work.
  const fromInvestor = isInvestorRole(c.from.roleRaw);
  const toInvestor = isInvestorRole(c.to.roleRaw);
  let investorReach = 1;
  if (fromInvestor !== toInvestor) {
    const tier = cfg.entity.investorReach[(fromInvestor ? c.to.seniority?.value : c.from.seniority?.value) ?? 'unknown'];
    // Softened at a small company. The premise — an investor knows the exec team, not the
    // middle — is a fact about BIG organisations. A director at a 420-person company is two
    // rungs from the CEO and in the room; a director at Citi is invisible to the board.
    const small = c.sizeEst !== null && c.sizeEst < cfg.entity.investorReach.softenBelow;
    investorReach = small ? (tier + 1) / 2 : tier;
  }

  // Where they sat — and ONLY within a shared employer.
  //
  // Co-location only counts where SITTING TOGETHER is the mechanism of interaction.
  //
  // For a school it is circular: everyone on one campus is in one city, so the factor would
  // hand a flat boost to every classmate pair for a fact the school already implies.
  //
  // A `company_cohort` is excluded for the opposite reason, and the data made the case. A
  // board or investor group is DISTRIBUTED BY CONSTRUCTION — it convenes periodically and its
  // members fly in, so two Flybridge partners in Boston and New York certainly know each
  // other and a different-city penalty is simply wrong. When the factor was first applied to
  // cohorts, all seven leads it pushed below the floor were investor-cohort hops: precisely
  // the population where physical distance says least.
  //
  // What remains is ordinary employment, where two people really can share an employer on
  // different continents and never meet.
  const COMPANY_KINDS = new Set(['company', 'company_unit', 'company_function']);
  const locRel = COMPANY_KINDS.has(kind)
    ? locationRelation(c.from.location?.city ?? null, c.to.location?.city ?? null)
    : 'unknown';
  const location = cfg.entity.location[locRel === 'same_city' ? 'same_city'
    : locRel === 'different_city' ? 'different_city' : 'unknown'];

  const funcRel = functionRelation(c.from.function?.value ?? null, c.to.function?.value ?? null, cfg);
  const fn = cfg.entity.function[funcRel];

  const seniority = entitySeniorityFactor(c, cfg);

  const recency =
    c.endedYearsAgo === null
      ? cfg.entity.recency.unknown
      : bucketFactor(c.endedYearsAgo, cfg.entity.recency.buckets, cfg.entity.recency.above);

  const intervalConfidence = selfDated ? 1 : c.overlap.confidence;

  const raw = base * size * duration * gap * fn * seniority * recency * intervalConfidence * investorReach * location;
  const probability = Math.min(cfg.edgeClamp, raw);

  return {
    kind: 'entity',
    fromPersonId: c.fromPersonId,
    toPersonId: c.toPersonId,
    probability,
    factors: { base, size, duration, gap, function: fn, seniority, recency, intervalConfidence, investorReach, location },
    evidence: {
      kind: 'entity',
      entityId: c.entityId,
      entityName: c.entityName,
      entityKind: kind,
      sizeEst: c.sizeEst,
      sizeBasis: c.from.sizeBasis ?? c.to.sizeBasis,
      months: c.overlap.months,
      gapMonths: c.gapMonths ?? 0,
      intervalConfidence,
      fromRole: c.from.roleRaw,
      toRole: c.to.roleRaw,
      fromYear: startYear(c.from.interval),
      toYear: startYear(c.to.interval),
      overlapFrom: c.overlap.from ?? null,
      overlapTo: c.overlap.to ?? null,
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
