export type Function_ =
  | 'sales' | 'marketing' | 'engineering' | 'product' | 'design'
  | 'finance' | 'legal' | 'operations' | 'hr' | 'data' | 'support'
  | 'exec' | 'other';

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

export type DegreeLevel = 'undergrad' | 'masters' | 'mba' | 'phd' | 'bootcamp' | 'other';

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

export interface Stint {
  orgNameRaw: string;
  orgId: string | null;
  titleRaw: string;
  function: Derived<Function_> | null;
  seniority: Derived<Seniority> | null;
  unit: Derived<string> | null;
  unitSizeEst: number | null;
  location: Location_ | null;
  interval: Interval;
}

export interface Education {
  schoolNameRaw: string;
  schoolId: string | null;
  programRaw: string | null;
  degreeLevel: Derived<DegreeLevel> | null;
  cohortSizeEst: number | null;
  interval: Interval;
}

export type Side = 'internal' | 'external';
export type ProviderName = 'apollo' | 'harvest';

export interface SourceRef {
  provider: ProviderName;
  fields: string[];
  fetchedAt: string;
}

export interface Person {
  id: string;
  linkedinId: string | null;
  linkedinSlug: string | null;
  linkedinUrlRaw: string | null;
  name: string;
  side: Side;
  sources: SourceRef[];
  fetchedAt: string;
  possibleDuplicate: string | null;
  stints: Stint[];
  educations: Education[];
}

export interface Org {
  id: string;
  name: string;
  domain: string | null;
  headcountCurrent: number | null;
  industry: string | null;
  aliases: string[];
}

/** Result of intersecting two intervals. `confidence` carries endpoint uncertainty. */
export interface Overlap {
  months: number;
  confidence: number;
}

export type EdgeKind = 'coworker' | 'education' | 'internal';

export type EdgeEvidence =
  | {
      kind: 'coworker';
      orgId: string;
      orgName: string;
      unit: string | null;
      unitSizeEst: number | null;
      city: string | null;
      months: number;
      intervalConfidence: number;
      fromTitle: string;
      toTitle: string;
      fromYear: number | null;
      toYear: number | null;
    }
  | {
      kind: 'education';
      schoolId: string;
      schoolName: string;
      program: string | null;
      degreeLevel: DegreeLevel | null;
      cohortSizeEst: number | null;
      yearsOverlapping: boolean;
      fromYear: number | null;
      toYear: number | null;
    }
  | {
      kind: 'internal';
      orgId: string;
      orgName: string;
      headcount: number | null;
      fromTitle: string;
      toTitle: string;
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
   * `probability` by noisy-OR. Present only on a combined edge; each entry keeps
   * its own standalone probability and evidence for rendering.
   */
  corroborating?: Edge[];
}

export interface Path {
  score: number;
  edges: Edge[];
}
