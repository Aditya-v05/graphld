import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { RankedResult } from '../path/rank.js';

/**
 * One known-answer case: a target, and the slugs of colleagues a human
 * already knows can bridge to them. There is no outcome label here — `note`
 * exists so a miss can be traced back to whoever said so, not so it can be
 * scored.
 */
export interface EvalCase {
  label: string;
  targetUrl: string;
  targetDomain: string;
  /** Champions a human already knows about. The tool should surface these. */
  expectedChampionSlugs: string[];
  note: string;
}

export interface EvalOutcome {
  label: string;
  found: boolean;
  /** 1-based rank of the best-ranked known champion among shown paths, or null if absent. */
  rank: number | null;
  championCount: number;
  topScore: number | null;
  /** Champions the tool surfaced that the humans did not name. */
  newChampions: string[];
}

const CaseSchema = z.object({
  label: z.string().min(1),
  targetUrl: z.string().min(1),
  targetDomain: z.string().min(1),
  expectedChampionSlugs: z.array(z.string().min(1)).min(1),
  note: z.string(),
});

export function loadEvalCases(path = 'eval/accounts.json'): EvalCase[] {
  return z.array(CaseSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Grade one account against what a human already knew.
 *
 * There are no outcome labels and the scoring weights are hand-chosen priors,
 * so this cannot validate the weights against external truth — it checks
 * consistency with knowledge that already exists inside the company. Nobody
 * reads the probability; they read a ranked list, so what has to be right is
 * the *ordering* of `result.shown`, not the magnitude of any one score.
 *
 * `newChampions` is the actual product value: people the tool surfaced that
 * no human had named. `found`/`rank` is the sanity check that the weights
 * are not so wrong they bury a path a rep already knows is real.
 */
export function evaluateCase(
  c: EvalCase,
  result: RankedResult,
  slugOf: (personId: string) => string | null,
): EvalOutcome {
  const expected = new Set(c.expectedChampionSlugs);
  const seen: string[] = [];
  let rank: number | null = null;

  result.shown.forEach((path, i) => {
    const slug = slugOf(path.edges[0]!.fromPersonId);
    if (!slug) return;
    if (!seen.includes(slug)) seen.push(slug);
    if (rank === null && expected.has(slug)) rank = i + 1;
  });

  return {
    label: c.label,
    found: rank !== null,
    rank,
    championCount: result.championCount,
    topScore: result.shown[0]?.score ?? null,
    newChampions: seen.filter((slug) => !expected.has(slug)),
  };
}

/**
 * Aggregate grading across every case. `hitTop3` is the number a rep would
 * actually notice without scrolling; `hitAny` is whether the path exists in
 * the ranking at all, however buried.
 */
export function scoreEval(
  cases: EvalCase[],
  outcomes: EvalOutcome[],
): { hitTop3: number; hitAny: number; missed: string[] } {
  const byLabel = new Map(outcomes.map((o) => [o.label, o]));
  let hitTop3 = 0;
  let hitAny = 0;
  const missed: string[] = [];

  for (const c of cases) {
    const o = byLabel.get(c.label);
    if (!o || !o.found) {
      missed.push(c.label);
      continue;
    }
    hitAny += 1;
    if (o.rank !== null && o.rank <= 3) hitTop3 += 1;
  }

  return { hitTop3, hitAny, missed };
}

/** Human-readable report: the aggregate line, then per-case rank/new-champion detail. */
export function renderEvalReport(cases: EvalCase[], outcomes: EvalOutcome[]): string {
  const s = scoreEval(cases, outcomes);
  const lines: string[] = [
    `eval: ${s.hitTop3}/${cases.length} known paths in top 3, ${s.hitAny}/${cases.length} found at all`,
    '',
  ];

  for (const o of outcomes) {
    const verdict = o.found ? `rank ${o.rank}` : 'NOT FOUND';
    lines.push(
      `  ${o.label}: ${verdict} · ${o.championCount} champions · top ${o.topScore?.toFixed(2) ?? '—'}`,
    );
    if (o.newChampions.length > 0) {
      lines.push(`      also surfaced: ${o.newChampions.join(', ')}`);
    }
  }

  if (s.missed.length > 0) {
    lines.push('', `misses to investigate: ${s.missed.join(', ')}`);
    lines.push('Check the evidence output for the missing pair — which factor zeroed it out?');
  }

  return lines.join('\n');
}
