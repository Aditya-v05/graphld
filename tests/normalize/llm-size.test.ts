import { describe, it, expect, vi } from 'vitest';
import {
  acceptEstimate, acceptHistorical, estimateHeadcounts, estimateHeadcountsAt,
  UNKNOWN_SIZE_PRIOR_EQUIV,
} from '../../src/normalize/llm-size.js';

/** A stub standing in for the Azure client, returning whatever the test wants. */
function stubLlm(results: { index: number; headcount: number | null; confidence: number }[]) {
  return { structured: vi.fn().mockResolvedValue({ results }) };
}

describe('acceptEstimate — the asymmetric gate', () => {
  it('accepts an estimate that makes the company LARGER than the prior assumes', () => {
    // Larger means a lower score. That direction is safe: the worst case is a missed path.
    expect(acceptEstimate({ headcount: 300_000, confidence: 1 })).toBe(true);
  });

  it('REJECTS an estimate that would make the company smaller', () => {
    // This is the whole point. A confabulated small headcount would RAISE the score and
    // manufacture a warm intro that does not exist. A wrong warm intro is worse than a
    // missing one, so this direction is never trusted.
    expect(acceptEstimate({ headcount: 40, confidence: 1 })).toBe(false);
    expect(acceptEstimate({ headcount: UNKNOWN_SIZE_PRIOR_EQUIV, confidence: 1 })).toBe(false);
  });

  it('rejects a large estimate the model was not confident about', () => {
    expect(acceptEstimate({ headcount: 300_000, confidence: 0.4 })).toBe(false);
  });
});

describe('estimateHeadcounts', () => {
  it('returns only estimates that pass the gate', async () => {
    const llm = stubLlm([
      { index: 0, headcount: 300_000, confidence: 1 },   // big + confident -> kept
      { index: 1, headcount: 30, confidence: 1 },        // small -> dropped, unsafe direction
      { index: 2, headcount: 50_000, confidence: 0.2 },  // unconfident -> dropped
    ]);
    // Sorted, so: Harvard University, JPMorgan Chase, Tiny Startup
    const out = await estimateHeadcounts(llm, ['JPMorgan Chase', 'Tiny Startup', 'Harvard University']);
    expect(out.size).toBe(1);
    expect([...out.values()][0]!.headcount).toBe(300_000);
  });

  it('treats a null headcount as a real answer and skips it', async () => {
    // "I do not recognise this" is useful — it is what stops confabulation on obscure names.
    const out = await estimateHeadcounts(stubLlm([{ index: 0, headcount: null, confidence: 1 }]), ['Nonesuch Ltd']);
    expect(out.size).toBe(0);
  });

  it('deduplicates and sorts names, so the cache key is stable across runs', async () => {
    const llm = stubLlm([]);
    await estimateHeadcounts(llm, ['Beta', 'Alpha', 'Beta', ' Alpha ']);
    expect(llm.structured).toHaveBeenCalledTimes(1);
    expect(llm.structured.mock.calls[0]![0].user).toBe('0. Alpha\n1. Beta');
  });

  it('survives a model failure rather than failing the run', async () => {
    const llm = { structured: vi.fn().mockRejectedValue(new Error('503')) };
    await expect(estimateHeadcounts(llm, ['JPMorgan Chase'])).resolves.toEqual(new Map());
  });

  it('does nothing when there is nothing to ask about', async () => {
    const llm = stubLlm([]);
    expect(await estimateHeadcounts(llm, ['', '  '])).toEqual(new Map());
    expect(llm.structured).not.toHaveBeenCalled();
  });
});

describe('acceptHistorical — the mirror gate', () => {
  // Aging divides today's headcount by a growth rate to reach the past, so it errs SMALL
  // exactly when a company shrank or simply did not grow at 15% a year. A too-small shared
  // employer scores too high, so only a LARGER recalled figure is accepted — a hallucination
  // can bury a real path but never manufacture a warm intro.
  it('accepts a larger figure, which lowers the score', () => {
    expect(acceptHistorical({ headcount: 2700, confidence: 1 }, 320)).toBe(true);
  });

  it('rejects a smaller figure, which would raise the score', () => {
    expect(acceptHistorical({ headcount: 100, confidence: 1 }, 320)).toBe(false);
  });

  it('rejects an unconfident answer even when larger', () => {
    expect(acceptHistorical({ headcount: 2700, confidence: 0.3 }, 320)).toBe(false);
  });
});

describe('estimateHeadcountsAt', () => {
  it('asks per company AND year, deduplicated and sorted for cache stability', async () => {
    const llm = { structured: vi.fn().mockResolvedValue({ results: [] }) };
    await estimateHeadcountsAt(llm, [
      { name: 'Twitter', year: 2014 }, { name: 'Acme', year: 2010 },
      { name: 'Twitter', year: 2014 }, { name: 'Twitter', year: 2020 },
    ]);
    expect(llm.structured).toHaveBeenCalledTimes(1);
    expect(llm.structured.mock.calls[0]![0].user)
      .toBe('0. Acme in 2010\n1. Twitter in 2014\n2. Twitter in 2020');
  });

  it('returns answers keyed by company and year', async () => {
    const out = await estimateHeadcountsAt(
      { structured: vi.fn().mockResolvedValue({ results: [{ index: 0, headcount: 2700, confidence: 1 }] }) },
      [{ name: 'Twitter', year: 2014 }],
    );
    expect(out.get('Twitter|2014')?.headcount).toBe(2700);
  });

  it('survives a model failure', async () => {
    const llm = { structured: vi.fn().mockRejectedValue(new Error('503')) };
    await expect(estimateHeadcountsAt(llm, [{ name: 'X', year: 2014 }])).resolves.toEqual(new Map());
  });
});
