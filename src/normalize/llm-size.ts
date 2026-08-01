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
