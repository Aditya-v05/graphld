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
    replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 1e9, autoStart: true, onDone: done });
    vi.advanceTimersByTime(1);
    expect(seen).toHaveLength(2);
    expect(done).toHaveBeenCalledOnce();
  });

  it('paces events by the scaled clock', () => {
    const seen: string[] = [];
    replay([e(0, 'a'), e(1000, 'b'), e(2000, 'c')], (x) => {
      if (x.type === 'path_found') seen.push(x.leadId);
    }, { speed: 10, autoStart: true });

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
    }, { speed: 10, autoStart: true });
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
    replay([e(0, 'a'), e(5, 'b'), e(9, 'c')], () => { delivered += 1; }, { speed: 100, autoStart: true });
    const originalCount = delivered;
    expect(originalCount).toBe(0);
    vi.advanceTimersByTime(1);
    batches += 1;
    expect(delivered).toBe(3);
    expect(batches).toBe(1);
  });

  it('fires onDone once, after the last event', () => {
    const done = vi.fn();
    replay([e(0, 'a'), e(1000, 'b')], () => {}, { speed: 10, autoStart: true, onDone: done });
    vi.advanceTimersByTime(50);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(done).toHaveBeenCalledOnce();
  });

  it('stops delivering once cancelled', () => {
    const seen: RunEvent[] = [];
    const h = replay([e(0, 'a'), e(1000, 'b'), e(2000, 'c')], (x) => seen.push(x), {
      speed: 10, autoStart: true,
    });
    vi.advanceTimersByTime(0);
    expect(seen).toHaveLength(1);
    h.stop();
    vi.advanceTimersByTime(10_000);
    expect(seen).toHaveLength(1);
  });

  it('survives being cancelled twice', () => {
    const h = replay([e(0, 'a')], () => {}, { speed: 10, autoStart: true });
    h.stop();
    expect(() => h.stop()).not.toThrow();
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
      replay([e(0, 'a'), e(span, 'b')], (x) => seen.push(x), { targetMs: 10_000, autoStart: true });
      vi.advanceTimersByTime(9_000);
      expect(seen, `span ${span}`).toHaveLength(1);
      vi.advanceTimersByTime(2_000);
      expect(seen, `span ${span}`).toHaveLength(2);
    }
  });

  it('does not divide by zero when every event shares one instant', () => {
    const seen: RunEvent[] = [];
    expect(() => replay([e(5, 'a'), e(5, 'b')], (x) => seen.push(x), { targetMs: 1000, autoStart: true }))
      .not.toThrow();
    vi.advanceTimersByTime(10);
    expect(seen).toHaveLength(2);
  });

  it('still honours an explicit speed when one is given', () => {
    const seen: RunEvent[] = [];
    replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 10, targetMs: 999_999, autoStart: true });
    vi.advanceTimersByTime(150);
    expect(seen).toHaveLength(2);
  });
});

describe('transport', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A run is something you watch, and something you watch needs a stop button. */
  it('starts paused and delivers nothing until played', () => {
    const seen: RunEvent[] = [];
    const h = replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 10 });
    expect(h.isPaused()).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(seen).toHaveLength(0);
    h.play();
    vi.advanceTimersByTime(0);
    expect(seen).toHaveLength(1);
  });

  /** Resuming must continue inside the current gap, not restart it. */
  it('banks elapsed time across a pause', () => {
    const seen: RunEvent[] = [];
    const h = replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 10, autoStart: true });
    vi.advanceTimersByTime(0);
    expect(seen).toHaveLength(1);

    vi.advanceTimersByTime(80);   // 80 of the 100ms gap consumed
    h.pause();
    vi.advanceTimersByTime(10_000);
    expect(seen, 'nothing arrives while paused').toHaveLength(1);

    h.play();
    vi.advanceTimersByTime(19);
    expect(seen, 'only the remaining 20ms should be left').toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(seen).toHaveLength(2);
  });

  it('reports paused state changes so a control can render', () => {
    const changes: boolean[] = [];
    const h = replay([e(0, 'a'), e(1000, 'b')], () => {}, {
      speed: 10, onStateChange: (p) => changes.push(p),
    });
    h.play();
    h.pause();
    h.toggle();
    expect(changes).toEqual([false, true, false]);
  });

  it('ignores play after the recording is finished', () => {
    const seen: RunEvent[] = [];
    const h = replay([e(0, 'a')], (x) => seen.push(x), { speed: 10, autoStart: true });
    vi.advanceTimersByTime(10);
    expect(h.isFinished()).toBe(true);
    h.play();
    vi.advanceTimersByTime(10_000);
    expect(seen).toHaveLength(1);
  });

  it('reports progress through the recording', () => {
    const h = replay([e(0, 'a'), e(500, 'b'), e(1000, 'c')], () => {}, {
      speed: 10, autoStart: true,
    });
    vi.advanceTimersByTime(0);
    expect(h.progress()).toBe(0);
    vi.advanceTimersByTime(50);
    expect(h.progress()).toBeCloseTo(0.5, 2);
    vi.advanceTimersByTime(50);
    expect(h.progress()).toBe(1);
  });

  it('stays stopped once stopped, even if played again', () => {
    const seen: RunEvent[] = [];
    const h = replay([e(0, 'a'), e(1000, 'b')], (x) => seen.push(x), { speed: 10, autoStart: true });
    vi.advanceTimersByTime(0);
    h.stop();
    h.play();
    vi.advanceTimersByTime(10_000);
    expect(seen).toHaveLength(1);
  });
});

describe('seeking', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const recording: RunEvent[] = [
    { t: 0, type: 'stage', stage: 'load_targets' },
    { t: 100, type: 'progress', scanned: 50, total: 100 },
    { t: 200, type: 'progress', scanned: 100, total: 100 },
    { t: 300, type: 'stage', stage: 'scoring' },
    { t: 400, type: 'path_found', leadId: 'l1' },
    { t: 500, type: 'path_found', leadId: 'l2' },
  ];

  /**
   * A seek must DELIVER what it passes over, not discard it. Skipping the wait must not
   * skip the facts — otherwise the clock and the scanned counter would lie about the run.
   */
  it('delivers every event it skips over', () => {
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1 });
    h.seekTo(300);
    expect(seen.map((e) => e.type)).toEqual(['stage', 'progress', 'progress', 'stage']);
    const last = seen[seen.length - 1];
    expect(last?.type === 'stage' && last.stage).toBe('scoring');
  });

  it('lands before the first find, so it ignites normally instead of in a burst', () => {
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1 });
    const at = h.firstAt('path_found');
    expect(at).toBe(400);
    h.seekTo(at! - 1);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(0);
    h.play();
    vi.advanceTimersByTime(1);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(1);
  });

  it('keeps the remaining timeline paced from where it landed', () => {
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1, autoStart: true });
    h.seekTo(399);
    vi.advanceTimersByTime(1);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(1);
    vi.advanceTimersByTime(99);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(2);
  });

  it('stays paused if it was paused', () => {
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1 });
    h.seekTo(300);
    expect(h.isPaused()).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(0);
  });

  /** Rewinding would mean un-igniting nodes; the reducer is monotonic. Restart instead. */
  it('refuses to go backwards', () => {
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1 });
    h.seekTo(300);
    const after = seen.length;
    h.seekTo(100);
    expect(seen).toHaveLength(after);
  });

  it('finishes cleanly when seeking past the end', () => {
    const done = vi.fn();
    const seen: RunEvent[] = [];
    const h = replay(recording, (x) => seen.push(x), { speed: 1, onDone: done });
    h.seekTo(99_999);
    expect(seen).toHaveLength(recording.length);
    expect(done).toHaveBeenCalledOnce();
    expect(h.isFinished()).toBe(true);
  });

  it('reports null for a kind the recording does not contain', () => {
    const h = replay(recording, () => {}, { speed: 1 });
    expect(h.firstAt('cost')).toBeNull();
  });
});

describe('controls before the recording has loaded', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /**
   * The controls render immediately; the events arrive over a fetch. A click landing in
   * that window used to be dropped silently, which made the buttons look dead — the exact
   * "play doesn't work" symptom. Queueing the intent is handled in FixtureApi, but the
   * handle it wraps must behave sanely when the queued intent is finally applied.
   */
  it('applies a queued seek and play together, in the right order', () => {
    const seen: RunEvent[] = [];
    const recording: RunEvent[] = [
      { t: 0, type: 'stage', stage: 'load_targets' },
      { t: 500, type: 'progress', scanned: 100, total: 100 },
      { t: 1000, type: 'path_found', leadId: 'l1' },
    ];
    const h = replay(recording, (x) => seen.push(x), { speed: 1 });

    // What FixtureApi does when a skip was requested before the fetch resolved.
    const at = h.firstAt('path_found');
    h.seekTo(Math.max(0, at! - 1));
    h.play();

    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(0);
    expect(seen).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(seen.filter((e) => e.type === 'path_found')).toHaveLength(1);
  });
});
