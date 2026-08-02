import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { INITIAL_RUN_STATE, progressFraction, reduce, type RunState } from '@core/web/run-state.js';
import { parseEventLines, replay } from './player.js';

/**
 * The skip, against the real recording rather than a designed one.
 *
 * Every other player test uses a six-event fixture built to exercise a branch. This one runs
 * the actual 291-event export through the actual reducer at the actual 35-second target,
 * because the thing worth knowing is not "does `seekTo` advance a cursor" — it is "does the
 * screen after a skip say the same thing the screen after waiting would have said".
 *
 * If the fixtures have not been generated this is skipped rather than failed, so a fresh
 * clone is not broken by a file that is deliberately not in git.
 */
const FIXTURE = '../fixtures/web/events.jsonl';

describe.runIf(existsSync(FIXTURE))('skip the fetch, on the real recording', () => {
  const events = parseEventLines(readFileSync(FIXTURE, 'utf8'));
  const TARGET_MS = 35_000;

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const fold = (onEvent?: (s: RunState) => void) => {
    let state = INITIAL_RUN_STATE;
    const handle = replay(events, (e) => {
      state = reduce(state, e);
      onEvent?.(state);
    }, { targetMs: TARGET_MS });
    return { handle, get state() { return state; } };
  };

  it('has a fetch phase worth skipping', () => {
    const { handle } = fold();
    const first = handle.firstAt('path_found');
    expect(first).not.toBeNull();
    // ~13.6s of a 35s replay, per the real 38% fetch share.
    expect(first! / 1000).toBeGreaterThan(10);
    expect(first! / 1000).toBeLessThan(17);
  });

  /**
   * The property the whole approach rests on: a skip must leave the viewer looking at the
   * same numbers waiting would have produced. If this ever fails, the skip has become a
   * fast-forward that drops facts, which is the thing it exists not to be.
   */
  it('lands in the same state as waiting through the fetch would have', () => {
    const skipped = fold();
    const first = skipped.handle.firstAt('path_found')!;
    skipped.handle.seekTo(first - 1);

    const waited = fold();
    waited.handle.play();
    vi.advanceTimersByTime(first - 1);

    expect(skipped.state.stage).toBe(waited.state.stage);
    expect(skipped.state.scanned).toBe(waited.state.scanned);
    expect(skipped.state.targetsTotal).toBe(waited.state.targetsTotal);
    expect(skipped.state.elapsedMs).toBe(waited.state.elapsedMs);
    expect(skipped.state.roster).toEqual(waited.state.roster);
    expect(skipped.state.found).toEqual(waited.state.found);
  });

  it('arrives with the scan genuinely underway, not at zero', () => {
    // NB: `const { handle, ...run } = fold()` looks tidier and is wrong — spreading
    // evaluates the `state` getter once and freezes it at the initial value.
    const run = fold();
    run.handle.seekTo(run.handle.firstAt('path_found')! - 1);
    expect(run.state.stage).toBe('scoring');
    expect(run.state.scanned).toBe(run.state.targetsTotal);
    expect(progressFraction(run.state)).toBe(1);
    // ...and with nothing found yet, so the first ignition is still ahead.
    expect(run.state.found.size).toBe(0);
  });

  it('then finds every lead, in the remaining time', () => {
    const run = fold();
    const first = run.handle.firstAt('path_found')!;
    run.handle.seekTo(first - 1);
    run.handle.play();
    vi.advanceTimersByTime(TARGET_MS);

    expect(run.state.found.size).toBe(75);
    expect(run.state.stage).toBe('complete');
    expect(run.handle.isFinished()).toBe(true);
  });

  it('finds them one at a time rather than in one burst', () => {
    let bursts = 0;
    const { handle } = fold((s) => { if (s.justFound.length > 0) bursts += 1; });
    handle.seekTo(handle.firstAt('path_found')! - 1);
    handle.play();
    vi.advanceTimersByTime(TARGET_MS);
    // 75 leads over a good number of distinct moments — if the seek had over-shot they
    // would all have arrived together.
    expect(bursts).toBeGreaterThan(40);
  });

  it('reaches the identical end state whether skipped or watched in full', () => {
    const skipped = fold();
    skipped.handle.seekTo(skipped.handle.firstAt('path_found')! - 1);
    skipped.handle.play();
    vi.advanceTimersByTime(TARGET_MS);

    const watched = fold();
    watched.handle.play();
    vi.advanceTimersByTime(TARGET_MS * 2);

    expect(skipped.state.found).toEqual(watched.state.found);
    expect(skipped.state.stage).toBe(watched.state.stage);
    expect(skipped.state.scanned).toBe(watched.state.scanned);
    expect(skipped.state.elapsedMs).toBe(watched.state.elapsedMs);
  });
});
