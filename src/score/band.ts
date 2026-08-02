/**
 * The presentational grade attached to a score: "very strong" down to "weak".
 *
 * Purely cosmetic — a band changes what a lead is called, never where it ranks. It exists
 * because a salesperson reads "very strong" faster than 0.708, and because the CSV, the
 * CLI and the web payload should all call the same score the same thing.
 *
 * That last part is why this file exists at all. The cutoffs lived as a ternary inside
 * `scripts/run-batch.ts` and nowhere else, so any second reader had to restate them. The
 * project has already paid for that mistake once: the CSV exporter kept its own opinion
 * about a duration threshold and went on flagging rows at six months after the scorer had
 * been changed to treat six months as a good signal — output that argued with itself.
 *
 * Thresholds arrive as an argument rather than being read here. `src/score` is under the
 * purity guard, which forbids reaching for config, the clock, or a provider; passing them
 * in keeps this a function of its inputs and keeps the single source of truth in
 * `config/app.toml`, where `AppConfig.bands` loads it.
 */

export type Band = 'very strong' | 'strong' | 'medium' | 'weak';

/**
 * Lower bound of each named band. Every cutoff is inclusive of the band it names, and the
 * three must be strictly descending or a band becomes unreachable.
 */
export interface BandThresholds {
  veryStrong: number;
  strong: number;
  medium: number;
}

export function bandFor(score: number, t: BandThresholds): Band {
  if (score >= t.veryStrong) return 'very strong';
  if (score >= t.strong) return 'strong';
  if (score >= t.medium) return 'medium';
  return 'weak';
}
