export type Function_ =
  | 'sales' | 'marketing' | 'engineering' | 'product' | 'design'
  | 'finance' | 'legal' | 'operations' | 'hr' | 'data' | 'support'
  | 'exec' | 'other';

/**
 * Share of a company's headcount by function, used to size a `company_function`
 * slice. Tunable in `config/scoring.toml` under `[entity.function_share]`.
 */
export type FunctionShares = Readonly<Record<Function_, number>>;

export const FUNCTIONS: readonly Function_[] = [
  'sales', 'marketing', 'engineering', 'product', 'design',
  'finance', 'legal', 'operations', 'hr', 'data', 'support', 'exec', 'other',
];

export type Seniority =
  | 'ic' | 'senior_ic' | 'lead' | 'manager' | 'director' | 'vp' | 'cxo' | 'founder';

/** Ordered low → high. Index is the tier used for seniority-distance factors. */
export const SENIORITY_TIERS: readonly Seniority[] = [
  'ic', 'senior_ic', 'lead', 'manager', 'director', 'vp', 'cxo',
];

/** `founder` is off-ladder: treated as `cxo` tier for distance purposes. */
export function seniorityTier(s: Seniority): number {
  if (s === 'founder') return SENIORITY_TIERS.indexOf('cxo');
  return SENIORITY_TIERS.indexOf(s);
}

export type YearMonth = { year: number; month?: number };

export type Endpoint =
  | { kind: 'known'; at: YearMonth }
  | { kind: 'current' }
  | { kind: 'unknown' };

export const currentEnd: Endpoint = { kind: 'current' };
export const unknownEndpoint: Endpoint = { kind: 'unknown' };

export function knownAt(year: number, month?: number): Endpoint {
  return { kind: 'known', at: month === undefined ? { year } : { year, month } };
}

export type Interval = { start: Endpoint; end: Endpoint };

/** A value inferred from unstructured text, with the inference's confidence in [0,1]. */
export type Derived<T> = { value: T; confidence: number };

export interface Location_ {
  city: string | null;
  region: string | null;
  country: string | null;
}

export type Side = 'internal' | 'external';
export type ProviderName = 'apollo' | 'harvest';

export interface SourceRef {
  provider: ProviderName;
  fields: string[];
  fetchedAt: string;
}

/** Result of intersecting two intervals. `confidence` carries endpoint uncertainty. */
export interface Overlap {
  months: number;
  confidence: number;
  /**
   * The intersection itself, as year-months, or null when there is none.
   *
   * Carried so that rendering can say WHEN two people were together. Evidence used to print
   * each person's own start year instead — `fromYear` and `toYear` are
   * `startYear(c.from.interval)` and `startYear(c.to.interval)`, two unrelated numbers — and
   * `formatYearRange` joined them with an en dash. The result read as a date range and was
   * not one, producing impossible output: "2015–2007", "2026–2003", and a pair who really did
   * overlap for 138 months rendered as "2008–2009 (138 months overlap)". The arithmetic was
   * right every time; only the label lied.
   */
  from?: YearMonth | null;
  to?: YearMonth | null;
}

/**
 * Every shared history is an affiliation to an entity over a time window. What
 * separates a company from an MBA cohort is one number — how many people were in
 * it — so there is one shape here, not one per category. Adding a kind means
 * adding a base rate and an extractor, never a new type or a new scorer.
 */
export type EntityKind =
  | 'company'
  | 'company_unit'
  | 'company_function'
  | 'company_cohort'
  | 'school'
  | 'program'
  | 'accelerator_batch'
  | 'fellowship'
  | 'military_unit'
  | 'organization'
  | 'artifact';

export const ENTITY_KINDS: readonly EntityKind[] = [
  'company', 'company_unit', 'company_function', 'company_cohort', 'school', 'program',
  'accelerator_batch', 'fellowship', 'military_unit', 'organization', 'artifact',
];

/** Artifacts are proof rather than inference, and score by override. */
export type ArtifactKind = 'patent' | 'publication' | 'project';

/**
 * Where `sizeEst` came from. A size of 40 read off a rotational-programme label
 * is a different kind of claim than 40 derived by ageing current headcount, and
 * the evidence line should be able to say which.
 */
export type SizeBasis =
  | 'provider'
  | 'title_cohort'
  | 'kind_prior'
  | 'headcount_aged'
  /**
   * A headcount recalled for the year in question, rather than derived by aging today's
   * figure backwards. Distinct because aging assumes companies only grow and is badly wrong
   * for one that shrank — Twitter aged to 320 for 2014 where the truth was ~2,700 — so an
   * operator reading the evidence needs to know which of the two produced the number.
   */
  | 'recalled_historical';

export interface Entity {
  /**
   * The company's measured function distribution, when its LinkedIn page supplied
   * one — shares over the whole company, keyed by our taxonomy. Partial: a function
   * the company has nobody in is absent rather than zero.
   *
   * Preferred over the configured priors in `[entity.function_share]`, which exist
   * only as a fallback. Real distributions vary far too widely to approximate with
   * one number: engineering measured 15% at Deel and 54% at Layerup.
   */
  functionShares?: Partial<Record<Function_, number>> | null;
  id: string;
  kind: EntityKind;
  name: string;
  /** Companies only. */
  domain: string | null;
  /**
   * Companies only; the LinkedIn company page url, when a position named one.
   *
   * Persisted because graph expansion needs to ADDRESS a company we hold no roster
   * for. Our own side is loaded from the store, so without this the employer of one
   * of our investors is a name and nothing more — and a name cannot be fetched. The
   * Samaipata route out of Enginy exists only because Íñigo's position carries the
   * fund's page url, which was available at index time and previously discarded.
   *
   * Keyed alongside the entity id rather than by company name on purpose: the
   * scripts matched expansion candidates on a normalised name, and name matching is
   * exactly what `canonicalizeCompanyIds` exists to avoid.
   */
  linkedinUrl?: string | null;
  /** Companies only; today's headcount, aged backwards when scoring old spans. */
  headcountCurrent: number | null;
  /**
   * LinkedIn's industry labels, lowercased, when the company page supplied them.
   *
   * Kept because it is the only thing that can tell a fund from a consultancy, and "Partner"
   * is the standard title at both. Fetched all along and previously discarded.
   */
  industries?: string[];
  /** A unit, cohort, or programme belongs to its company or school. */
  parentEntityId: string | null;
  aliases: string[];
}

export interface Affiliation {
  entityId: string;
  entityKind: EntityKind;
  entityNameRaw: string;
  /** Job title, degree and field, batch label, rank, or board seat. */
  roleRaw: string;
  /** Meaningful for work kinds; null elsewhere. */
  function: Derived<Function_> | null;
  seniority: Derived<Seniority> | null;
  location: Location_ | null;
  /** People in this entity at this time. The discriminating term in scoring. */
  sizeEst: number | null;
  sizeBasis: SizeBasis | null;
  /** Set only when entityKind is 'artifact'. */
  artifactKind: ArtifactKind | null;
  interval: Interval;
}

/**
 * A pair signal, not an affiliation. A written recommendation is a confirmed
 * strong tie, but it modulates an existing path rather than creating one — see
 * spec §7.3.
 */
export interface Recommendation {
  /**
   * Canonical slug of the counterparty, i.e. `canonicalSlug` output and nothing
   * else. Assigning a raw profile URL here silently splits one person into two
   * records at the slug match tier — see `personId` in `src/identity.ts`, which
   * throws rather than let that through.
   */
  counterpartySlug: string;
  direction: 'written' | 'received';
  /** The shared employer at the time, when the recommendation states one. */
  entityId: string | null;
  /** We record that text exists; we never store the body. */
  textPresent: boolean;
}

export interface Person {
  id: string;
  linkedinId: string | null;
  /**
   * Canonical slug: `canonicalSlug` output, the only sanctioned producer. Never a
   * raw URL — that is what `linkedinUrlRaw` below is for. This field is a match key,
   * so a raw URL here compares URL spellings at the slug tier and splits one person
   * into two separately ranked records; `personId` throws on it deliberately.
   */
  linkedinSlug: string | null;
  /** The URL exactly as the source gave it, for provenance only. Never a match key. */
  linkedinUrlRaw: string | null;
  name: string;
  side: Side;
  sources: SourceRef[];
  fetchedAt: string;
  possibleDuplicate: string | null;
  affiliations: Affiliation[];
  recommendations: Recommendation[];
}

export type EdgeKind = 'entity' | 'artifact' | 'colleague' | 'recommendation';

export type EdgeEvidence =
  | {
      kind: 'entity';
      entityId: string;
      entityName: string;
      entityKind: EntityKind;
      sizeEst: number | null;
      sizeBasis: SizeBasis | null;
      /** Months of intersection; 0 for a sequential (non-overlapping) pair. */
      months: number;
      /** Months of separation; 0 when the affiliations overlap. */
      gapMonths: number;
      intervalConfidence: number;
      fromRole: string;
      toRole: string;
      /**
       * Each person's OWN start year — two unrelated numbers, not a range.
       *
       * Kept because they are genuinely useful ("he joined in 2009, she in 2011") but they
       * must never be joined with an en dash. Rendering used to do exactly that, printing
       * "2015–2007" and "2008–2009 (138 months overlap)". Use `overlapFrom`/`overlapTo` for
       * the window the two actually shared.
       */
      fromYear: number | null;
      toYear: number | null;
      /** The window the two actually shared, when they overlapped at all. */
      overlapFrom?: { year: number; month?: number | null } | null;
      overlapTo?: { year: number; month?: number | null } | null;
    }
  | {
      kind: 'artifact';
      entityId: string;
      entityName: string;
      artifactKind: ArtifactKind;
      year: number | null;
    }
  | {
      /**
       * One person publicly wrote a LinkedIn recommendation for the other. Unlike
       * every other edge this is not an inference from co-membership — it is an
       * explicit, named, public endorsement, so it carries no size or interval.
       */
      kind: 'recommendation';
      /** Which way it was written, from the champion's point of view. */
      direction: 'written' | 'received';
      /** The employer the recommendation names, when it names one. */
      entityId: string | null;
      /** Whether a body was present. The text itself is deliberately never stored. */
      textPresent: boolean;
    }
  | {
      kind: 'colleague';
      entityId: string;
      entityName: string;
      headcount: number | null;
      fromRole: string;
      toRole: string;
      rosterFetchedAt: string;
      stale: boolean;
    };

export interface Edge {
  kind: EdgeKind;
  fromPersonId: string;
  toPersonId: string;
  probability: number;
  /** Named multiplier → applied value. Logged verbatim on every prediction. */
  factors: Record<string, number>;
  evidence: EdgeEvidence;
  /**
   * Additional independent overlaps between the same pair, folded into
   * `probability` by noisy-OR. Each entry keeps its standalone probability and
   * evidence for rendering.
   */
  corroborating?: Edge[];
}

export interface Path {
  score: number;
  edges: Edge[];
}
