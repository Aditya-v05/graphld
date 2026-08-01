import { z } from 'zod';
import type { LlmClient } from '../providers/llm.js';

/**
 * Headcounts recalled by the model, for companies whose LinkedIn page would not resolve.
 *
 * Elsewhere in graphld the LLM has been kept away from firmographics on purpose — asked to
 * recall a company's domain or its investors it confabulates confidently, especially about
 * small companies, and a fabricated fact reads exactly like a real one. Two things make
 * headcount different, and both matter:
 *
 * 1. THE TARGET IS A BUCKET, NOT A NUMBER. The size factor is bucketed at
 *    10/40/150/500/2k/8k/32k/128k, so any JPMorgan answer between 128,000 and 500,000 lands
 *    in the same bucket. The model does not have to be right, only right to within an order
 *    of magnitude.
 *
 * 2. THE COMPANIES THAT FAIL TO RESOLVE SKEW LARGE AND FAMOUS. Measured on a real run, the
 *    unsized companies were JPMorgan Chase (under three spellings) and Harvard. Household
 *    names with many name variants are exactly where recall is reliable and where a page
 *    match is most likely to fail.
 *
 * THE ASYMMETRIC GATE is what makes this safe, and it is the whole design:
 * `acceptEstimate` only accepts an answer that makes a company LARGER than the unknown
 * prior already assumes. So a hallucination can only ever lower a score, never raise one —
 * it can cost a missed path, but it cannot manufacture a warm intro. Given that a wrong
 * warm intro is worse than a missing one, that is the only direction worth trusting a
 * recalled number in.
 */

/**
 * The prior in `[entity.size] unknown = 0.55` sits between the 2,000 and 8,000 buckets, so
 * an unresolvable company is already being treated as if it had a few thousand people.
 * An estimate below that tells us nothing we are not already assuming, and is the direction
 * where a confabulation would do damage.
 */
export const UNKNOWN_SIZE_PRIOR_EQUIV = 2000;

const SYSTEM = `You estimate how many people work at an organisation.

Return an order-of-magnitude estimate of CURRENT total headcount worldwide, including
all subsidiaries and all functions, not just one office or division.

Rules:
- Answer only for organisations you actually recognise. If the name is ambiguous, generic,
  or you do not recognise it, return null for headcount. A null is a useful answer.
- Do not guess for small or obscure companies. Being wrong there is worse than declining.
- For universities, count staff AND students, since the question is how many people are
  present in the institution.
- confidence: 1.0 only for organisations whose size is common knowledge (a major bank, a
  large university). Use 0.5 or below if you are inferring from the name.`;

const JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'headcount', 'confidence'],
        properties: {
          index: { type: 'integer' },
          headcount: { type: ['integer', 'null'] },
          confidence: { type: 'number' },
        },
      },
    },
  },
} as const;

const ResultSchema = z.object({
  results: z.array(z.object({
    index: z.number().int(),
    headcount: z.number().int().positive().nullable(),
    confidence: z.number().min(0).max(1),
  })),
});

export interface SizeEstimate {
  headcount: number;
  confidence: number;
}

/** Batch size. Matches `ROLE_BATCH` — one company name per line is cheap context. */
export const SIZE_BATCH = 25;

/**
 * Should this estimate replace the unknown-size prior?
 *
 * Only when it is BIGGER than what the prior already assumes, and only when the model
 * claimed real recall rather than inference. Both conditions exist to keep the failure mode
 * one-directional: the worst a bad answer can do is bury a path that was real.
 */
export function acceptEstimate(e: SizeEstimate, minConfidence = 0.7): boolean {
  return e.confidence >= minConfidence && e.headcount > UNKNOWN_SIZE_PRIOR_EQUIV;
}

/**
 * Headcount estimates for the given organisation names.
 *
 * Names are deduplicated and sorted before batching, so the cache key is stable across runs
 * and a repeat costs nothing. Only accepted estimates are returned — the gate is applied
 * here so no caller can accidentally take the unsafe direction.
 */
export async function estimateHeadcounts(
  llm: Pick<LlmClient, 'structured'>,
  names: readonly string[],
  opts: { minConfidence?: number } = {},
): Promise<Map<string, SizeEstimate>> {
  const unique = [...new Set(names.map((n) => n.trim()).filter((n) => n !== ''))].sort();
  const out = new Map<string, SizeEstimate>();
  if (unique.length === 0) return out;

  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += SIZE_BATCH) batches.push(unique.slice(i, i + SIZE_BATCH));

  const responses = await Promise.all(batches.map(async (batch) => {
    const user = batch.map((n, i) => `${i}. ${n}`).join('\n');
    try {
      return await llm.structured({
        system: SYSTEM,
        user,
        schemaName: 'HeadcountBatch',
        schema: JSON_SCHEMA,
        validate: (v) => ResultSchema.parse(v),
      });
    } catch {
      // A model failure leaves the size unknown, which scoring already handles as
      // uncertainty. It must not fail the run.
      return { results: [] };
    }
  }));

  responses.forEach((parsed, b) => {
    const batch = batches[b]!;
    for (const r of parsed.results) {
      const name = batch[r.index];
      if (name === undefined || r.headcount === null) continue;
      const est: SizeEstimate = { headcount: r.headcount, confidence: r.confidence };
      if (acceptEstimate(est, opts.minConfidence)) out.set(name, est);
    }
  });

  return out;
}


/**
 * Headcounts AT A PAST MOMENT, for companies whose size then is not today's size.
 *
 * `estimateHeadcountThen` reaches the past by dividing today's headcount by a compounding
 * growth rate. That encodes an assumption — companies only ever grow — and it fails hard on
 * one that shrank. Twitter is the worst case available: stored at 980 today after the
 * layoffs took it from ~7,500, aged back eight years it comes out at 320, and the real
 * figure was ~2,700 at IPO in November 2013. Off by nearly ten times, in the direction that
 * INFLATES the edge, because a smaller shared employer scores higher.
 *
 * Recall suits this for the same two reasons current headcount does — the target is a
 * bucket, not a number, and the companies where aging goes badly wrong are large and famous.
 * "Roughly how big was Twitter in 2014" is a question a model answers well.
 *
 * VERIFIED AGAINST PRIMARY SOURCES, not against another model's recall. That distinction
 * matters: the first pass of this work "checked" the model's output against the author's own
 * knowledge, which is the same kind of source and therefore proves nothing. Checked properly:
 *
 *   JPMorgan 2020   aged 137,048  recalled 255,351  10-K says 255,351 exactly
 *                                 https://www.sec.gov/Archives/edgar/data/19617/000001961721000236/jpm-20201231.htm
 *   Twitter 2014    aged     320  recalled   3,583  S-1 says ~2,300 at Sept 2013, +87%/yr
 *                                 https://www.sec.gov/Archives/edgar/data/1418091/000119312513390321/d564001ds1.htm
 *
 * So the aged figures were out by 1.9x and 11x, and recall landed on the disclosed number.
 * A 97% acceptance rate across 669 asks is therefore evidence about the AGING MODEL being
 * wrong, not merely about two estimators disagreeing.
 *
 * The gate is the mirror of `acceptEstimate` and keeps the same one-directional property:
 * see `acceptHistorical`.
 */
const HISTORICAL_SYSTEM = `You estimate how many people worked at an organisation IN A GIVEN YEAR.

Return the organisation's approximate total headcount worldwide in that year, not today.

Rules:
- Answer only for organisations whose size in that year you actually know. Return null
  otherwise — a null is a useful answer, and guessing is worse than declining.
- Account for the fact that companies shrink as well as grow. Layoffs, divestitures and
  collapses are common; do not assume the past was smaller than the present.
- If the year predates the organisation's founding, return null.
- confidence: 1.0 only when the figure is common knowledge for that year.`;

const HISTORICAL_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'headcount', 'confidence'],
        properties: {
          index: { type: 'integer' },
          headcount: { type: ['integer', 'null'] },
          confidence: { type: 'number' },
        },
      },
    },
  },
} as const;

/** One organisation at one moment. */
export interface HistoricalAsk {
  name: string;
  year: number;
}

/** Cache- and log-friendly key for an ask. */
export function historicalKey(a: HistoricalAsk): string {
  return `${a.name.trim()}|${a.year}`;
}

/**
 * Should a recalled historical figure replace the aged estimate?
 *
 * Only when it is BIGGER. Aging assumes growth, so it errs small exactly when a company
 * shrank, and a too-small shared employer scores too high. Accepting only the larger figure
 * therefore corrects the failure and cannot introduce the opposite one: a hallucination can
 * bury a real path but never manufacture a warm intro.
 */
export function acceptHistorical(
  recalled: SizeEstimate,
  agedEstimate: number,
  minConfidence = 0.7,
): boolean {
  return recalled.confidence >= minConfidence && recalled.headcount > agedEstimate;
}

/** Historical headcounts, keyed by `historicalKey`. Unfiltered — the caller applies the gate. */
export async function estimateHeadcountsAt(
  llm: Pick<LlmClient, 'structured'>,
  asks: readonly HistoricalAsk[],
): Promise<Map<string, SizeEstimate>> {
  const seen = new Map<string, HistoricalAsk>();
  for (const a of asks) {
    if (a.name.trim() === '') continue;
    seen.set(historicalKey(a), { name: a.name.trim(), year: a.year });
  }
  const unique = [...seen.values()].sort((x, y) => historicalKey(x).localeCompare(historicalKey(y)));
  const out = new Map<string, SizeEstimate>();
  if (unique.length === 0) return out;

  const batches: HistoricalAsk[][] = [];
  for (let i = 0; i < unique.length; i += SIZE_BATCH) batches.push(unique.slice(i, i + SIZE_BATCH));

  const responses = await Promise.all(batches.map(async (batch) => {
    const user = batch.map((a, i) => `${i}. ${a.name} in ${a.year}`).join('\n');
    try {
      return await llm.structured({
        system: HISTORICAL_SYSTEM,
        user,
        schemaName: 'HistoricalHeadcountBatch',
        schema: HISTORICAL_JSON_SCHEMA,
        validate: (v) => ResultSchema.parse(v),
      });
    } catch {
      return { results: [] };
    }
  }));

  responses.forEach((parsed, b) => {
    const batch = batches[b]!;
    for (const r of parsed.results) {
      const ask = batch[r.index];
      if (ask === undefined || r.headcount === null) continue;
      out.set(historicalKey(ask), { headcount: r.headcount, confidence: r.confidence });
    }
  });
  return out;
}
