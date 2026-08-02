import type { Edge } from '../types.js';
import { summarizeEvidence } from '../path/render.js';

/**
 * The evidence card's arithmetic, separated from its markup.
 *
 * The card's whole purpose is to let somebody audit a number before they spend a
 * relationship on it, so the number it shows has to be the number the scorer produced —
 * not a plausible reconstruction. Two things make that harder than it sounds.
 *
 * ## `factors` is not all multipliers
 *
 * `combineEdges` writes two DIAGNOSTIC entries into the same map: `standalone`, the primary
 * edge's own probability before corroboration, and `corroboratingEdges`, a count. Rendering
 * `Object.entries(factors)` as multiplier bars would draw a count of 1 as a neutral factor
 * and a probability of 0.708 as a large one, and the product line would not reconcile.
 *
 * The rule here is generic-by-default with an arithmetic self-check: anything not named as a
 * diagnostic is treated as a multiplier, and the product is compared against what the scorer
 * recorded. A new factor in the scorer therefore appears in the card with no change here —
 * which is the point — while a new DIAGNOSTIC would break reconciliation and be reported
 * rather than silently mis-drawn.
 *
 * ## Corroboration does not always corroborate
 *
 * One organisation contributes one signal. When a shared employer produces several
 * candidate edges — the function slice, the parent company, separate overlapping stints —
 * only the strongest enters the noisy-OR; the rest stay attached because they are real
 * evidence, but they do not move the score.
 *
 * The real run's top lead is exactly this: Intralinks engineering at 0.708 with Intralinks
 * at 0.313 beside it, same organisation, final score 0.708. A card that showed those two
 * combining into 0.708 would be inventing a calculation that never happened. So the ledger
 * reports whether corroboration RAISED the score, derived from the numbers themselves
 * rather than from the count.
 *
 * ## The chain can exceed the ceiling
 *
 * `[scoring] edge_clamp` caps every edge at 0.92, and 8 of the real run's 88 edges have a
 * multiplier chain that products above it — one reaches 1.65. Those are not broken; they
 * are edges whose evidence is stronger than the scale can express. The ledger says so
 * explicitly, because a product of 1.65 printed beside a score of 0.92 with no explanation
 * looks like a bug in the very screen whose job is to be trusted.
 */

/** Entries `combineEdges` records for diagnosis. Not multipliers; never drawn as bars. */
export const DIAGNOSTIC_FACTORS: ReadonlySet<string> = new Set(['standalone', 'corroboratingEdges']);

export type FactorDirection = 'up' | 'down' | 'neutral';

export interface FactorRow {
  key: string;
  value: number;
  direction: FactorDirection;
  /** 0..1, for bar length. A multiplier of 1 has no magnitude. */
  magnitude: number;
}

export interface CorroborationRow {
  summary: string;
  probability: number;
}

export interface EdgeLedger {
  rows: FactorRow[];
  /** Product of the rendered multipliers. */
  product: number;
  /** What the scorer says this edge was worth before corroboration. */
  standalone: number;
  /** What it is worth after. */
  probability: number;
  /**
   * Whether `product` reconstructs `standalone`. False means the factor map gained an entry
   * this module does not understand, and the card must say so rather than show a total that
   * does not add up.
   */
  reconciles: boolean;
  /** The chain exceeded `edgeClamp` and was capped. Not an error — worth showing. */
  clamped: boolean;
  corroboration: CorroborationRow[];
  /** True only when the attached evidence actually moved the number. */
  corroborationRaisedScore: boolean;
}

const EPSILON = 1e-6;

/** Bar length. A factor of 2.4 and one of 1/2.4 should read as equally far from neutral. */
function magnitudeOf(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const ratio = v >= 1 ? v : 1 / v;
  return Math.min(1, Math.log(ratio) / Math.log(4));
}

export function ledgerFor(edge: Edge, edgeClamp = 1): EdgeLedger {
  const rows: FactorRow[] = [];
  let product = 1;

  for (const [key, value] of Object.entries(edge.factors)) {
    if (DIAGNOSTIC_FACTORS.has(key)) continue;
    product *= value;
    rows.push({
      key,
      value,
      direction: Math.abs(value - 1) < 1e-9 ? 'neutral' : value > 1 ? 'up' : 'down',
      magnitude: magnitudeOf(value),
    });
  }

  const standalone = edge.factors['standalone'] ?? edge.probability;
  const corroboration = (edge.corroborating ?? []).map((c) => ({
    summary: summarizeEvidence(c.evidence),
    probability: c.probability,
  }));

  const tolerance = Math.max(EPSILON, standalone * 1e-4);
  // Capped at the ceiling: the chain products above `edgeClamp` and the scorer recorded the
  // ceiling instead. That reconciles perfectly well, it just does not reconcile by equality.
  const clamped = product > edgeClamp + tolerance && Math.abs(standalone - edgeClamp) < tolerance;

  return {
    rows,
    product,
    standalone,
    probability: edge.probability,
    // Compared against `standalone`, not `probability`: corroboration is applied after the
    // multiplier chain, so the chain was only ever supposed to reproduce the former.
    reconciles: clamped || Math.abs(product - standalone) < tolerance,
    clamped,
    corroboration,
    corroborationRaisedScore: edge.probability > standalone + EPSILON,
  };
}

/** The one-line prose for an edge, from the pipeline's own renderer rather than a second one. */
export function describeEdge(edge: Edge): string {
  return summarizeEvidence(edge.evidence);
}

/**
 * How to describe attached evidence that did not move the number.
 *
 * Worth saying out loud rather than hiding: it is still the reason to believe the pair knew
 * each other, it just is not a second independent reason.
 */
export function corroborationNote(ledger: EdgeLedger): string | null {
  if (ledger.corroboration.length === 0) return null;
  if (ledger.corroborationRaisedScore) {
    return `${ledger.corroboration.length} independent signal(s) raised this from ${ledger.standalone.toFixed(2)} to ${ledger.probability.toFixed(2)}.`;
  }
  return ledger.corroboration.length === 1
    ? 'Same organisation, so it corroborates the story without raising the score.'
    : 'Same organisation, so these corroborate the story without raising the score.';
}
