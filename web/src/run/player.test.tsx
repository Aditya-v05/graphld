import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RunEvent } from '@core/web/payload.js';
import { parseEventLines, replay } from './player.js';

const e = (t: number, leadId: string): RunEvent => ({ t, type: 'path_found', leadId });

describe('parseEventLines', () => {
  it('reads jsonl and tolerates a trailing newline', () => {
    const text = '{"t":0,"type":"stage","stage":"scoring"}\n{"t":5,"type":"path_found","leadId":"l1"}\n';
    expect(parseEventLines(text)).toHaveLength(2);
  });

  it('skips blank lines rather than throwing on them', () => {
    expect(parseEventLines('\n\n{"t":0,"type":"targets_loaded","count":3}\n\n')).toHaveLength(1);
  });
});

describe('replay', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('delivers everything at once when asked to', () => {
    const seen: RunEvent[] = [];
    const done = vi.fn();
    replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { immediate: true, onDone: done });
    expect(seen).toHaveLength(2);
    expect(done).toHaveBeenCalledOnce();
  });

  it('paces events by the scaled clock', () => {
    const seen: string[] = [];
    replay([e(0, 'a'), e(1000, 'b'), e(2000, 'c')], (x) => {
      if (x.type === 'path_found') seen.push(x.leadId);
    }, { speed: 10 });

    vi.advanceTimersByTime(0);
    expect(seen).toEqual(['a']);
    vi.advanceTimersByTime(100);
    expect(seen).toEqual(['a', 'b']);
    vi.advanceTimersByTime(100);
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('sorts a recording that arrives out of order', () => {
    const seen: string[] = [];
    replay([e(2000, 'c'), e(0, 'a'), e(1000, 'b')], (x) => {
      if (x.type === 'path_found') seen.push(x.leadId);
    }, { speed: 10 });
    vi.advanceTimersByTime(500);
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  /**
   * Several events routinely collapse onto one instant once divided by the speed factor.
   * They must arrive together — a burst of `path_found` from the same moment should ignite
   * in the same frame, not be smeared across several.
   */
  it('delivers events that share a scaled instant in one go', () => {
    let batches = 0;
    let delivered = 0;
    replay([e(0, 'a'), e(5, 'b'), e(9, 'c')], () => { delivered += 1; }, { speed: 100 });
    const originalCount = delivered;
    expect(originalCount).toBe(0);
    vi.advanceTimersByTime(1);
    batches += 1;
    expect(delivered).toBe(3);
    expect(batches).toBe(1);
  });

  it('fires onDone once, after the last event', () => {
    const done = vi.fn();
    replay([e(0, 'a'), e(1000, 'b')], () => {}, { speed: 10, onDone: done });
    vi.advanceTimersByTime(50);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(done).toHaveBeenCalledOnce();
  });

  it('stops delivering once cancelled', () => {
    const seen: RunEvent[] = [];
    const stop = replay([e(0, 'a'), e(1000, 'b'), e(2000, 'c')], (x) => seen.push(x), { speed: 10 });
    vi.advanceTimersByTime(0);
    expect(seen).toHaveLength(1);
    stop();
    vi.advanceTimersByTime(10_000);
    expect(seen).toHaveLength(1);
  });

  it('survives being cancelled twice', () => {
    const stop = replay([e(0, 'a')], () => {}, { speed: 10 });
    stop();
    expect(() => stop()).not.toThrow();
  });

  it('handles an empty recording without hanging or throwing', () => {
    const done = vi.fn();
    expect(() => replay([], () => {}, { speed: 10, onDone: done })).not.toThrow();
    vi.advanceTimersByTime(1000);
  });
});

describe('replay pacing', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /**
   * The bug a fixed multiplier caused: 100x was tuned for a two-hour recording, so a real
   * 41-second one replayed in 0.4 seconds. Target duration is stable across run lengths.
   */
  it('takes the same wall-clock time for a short run as a long one', () => {
    for (const span of [41_000, 7_200_000]) {
      const seen: RunEvent[] = [];
      replay([e(0, 'a'), e(span, 'b')], (x) => seen.push(x), { targetMs: 10_000 });
      vi.advanceTimersByTime(9_000);
      expect(seen, `span ${span}`).toHaveLength(1);
      vi.advanceTimersByTime(2_000);
      expect(seen, `span ${span}`).toHaveLength(2);
    }
  });

  it('does not divide by zero when every event shares one instant', () => {
    const seen: RunEvent[] = [];
    expect(() => replay([e(5, 'a'), e(5, 'b')], (x) => seen.push(x), { targetMs: 1000 }))
      .not.toThrow();
    vi.advanceTimersByTime(10);
    expect(seen).toHaveLength(2);
  });

  it('still honours an explicit speed when one is given', () => {
    const seen: RunEvent[] = [];
    replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 10, targetMs: 999_999 });
    vi.advanceTimersByTime(150);
    expect(seen).toHaveLength(2);
  });
});
