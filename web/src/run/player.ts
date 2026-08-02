import type { RunEvent } from '@core/web/payload.js';

/**
 * Replays a recording on a scaled clock, under the viewer's control.
 *
 * The counterpart to the HTTP implementation's `EventSource`, and the only difference
 * between the demo and production paths — both hand identical `RunEvent`s to the same
 * reducer. That is what makes the thing you show people the thing that ships.
 *
 * ## Why it starts paused
 *
 * A run is something you watch, and something you watch needs a stop button. Autoplay means
 * the interesting part happens while you are still reading the screen, and the only way back
 * is to start over. Paused-by-default costs one click and gives the viewer the clock.
 *
 * ## Why timers are rescheduled rather than queued up front
 *
 * The first version scheduled every instant at once, which is simpler and cannot be paused —
 * `clearTimeout` over a hundred pending timers loses the position. This one holds a cursor
 * and a consumed-time counter and schedules only the next instant. Pausing is then just
 * arithmetic, and resuming continues inside the current gap rather than restarting it.
 *
 * Events are still grouped by scaled instant. At any sensible speed several routinely
 * collapse onto the same millisecond, and a burst of `path_found` from one moment should
 * ignite together rather than smeared across frames.
 */

export interface ReplayOptions {
  /**
   * How long the replay should take on the wall clock, regardless of how long the run took.
   *
   * A fixed multiplier was wrong: tuned for a two-hour recording, it turned a real
   * 41-second one into a 0.4-second flash. Scaling to a target is stable at any run length.
   */
  targetMs?: number;
  /** Explicit multiplier, when a caller genuinely wants one. Overrides `targetMs`. */
  speed?: number;
  /** Begin immediately instead of waiting for `play()`. Off by default, deliberately. */
  autoStart?: boolean;
  onDone?: () => void;
  /** Fired whenever paused/playing changes, so a control can render the right icon. */
  onStateChange?: (paused: boolean) => void;
}

export interface ReplayHandle {
  play(): void;
  pause(): void;
  toggle(): void;
  /** Cancel for good. Safe to call more than once. */
  stop(): void;
  isPaused(): boolean;
  isFinished(): boolean;
  /** 0..1 through the recording. */
  progress(): number;
  /**
   * Move the playhead forward, delivering everything skipped over.
   *
   * A seek, not a speed-up. Every event between here and there is still delivered, so the
   * reducer lands in exactly the state it would have reached by waiting — the clock, the
   * scanned count and the stage all read the truth about the run. What the viewer skips is
   * their own waiting, which is the same thing fast-forwarding a video does.
   *
   * Forward only. Rewinding would mean un-igniting nodes, and the reducer is deliberately
   * monotonic — restarting is the honest way back.
   */
  seekTo(scaledMs: number): void;
  /** Scaled position of the first event of a kind, or null if the recording has none. */
  firstAt(type: RunEvent['type']): number | null;
  /** Total scaled length. */
  duration(): number;
}

interface Instant {
  at: number;
  events: RunEvent[];
}

export function replay(
  events: readonly RunEvent[],
  onEvent: (e: RunEvent) => void,
  opts: ReplayOptions = {},
): ReplayHandle {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const span = (sorted[sorted.length - 1]?.t ?? 0) - (sorted[0]?.t ?? 0);
  const targetMs = opts.targetMs ?? 45_000;
  const speed = opts.speed ?? (span > 0 ? Math.max(1e-6, span / targetMs) : 1);

  const byInstant = new Map<number, RunEvent[]>();
  for (const e of sorted) {
    const at = Math.round(e.t / speed);
    const bucket = byInstant.get(at);
    if (bucket === undefined) byInstant.set(at, [e]);
    else bucket.push(e);
  }
  const instants: Instant[] = [...byInstant.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, evts]) => ({ at, events: evts }));

  const total = instants[instants.length - 1]?.at ?? 0;

  let cursor = 0;
  /** Scaled ms already elapsed. Survives a pause; that is the whole trick. */
  let consumed = 0;
  let resumedAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = true;
  let stopped = false;

  const clear = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };

  function fire(): void {
    if (stopped) return;
    const inst = instants[cursor];
    if (inst === undefined) return;
    consumed = inst.at;
    cursor += 1;
    for (const e of inst.events) onEvent(e);
    if (cursor >= instants.length) {
      clear();
      opts.onDone?.();
      return;
    }
    schedule();
  }

  function schedule(): void {
    clear();
    if (stopped || paused || cursor >= instants.length) return;
    const next = instants[cursor] as Instant;
    resumedAt = Date.now();
    timer = setTimeout(fire, Math.max(0, next.at - consumed));
  }

  const handle: ReplayHandle = {
    seekTo(scaledMs: number): void {
      if (stopped || scaledMs <= consumed) return;
      const wasPlaying = !paused;
      clear();
      // Deliver, rather than discard. Skipping the wait must not skip the facts.
      while (cursor < instants.length && (instants[cursor] as Instant).at <= scaledMs) {
        const inst = instants[cursor] as Instant;
        consumed = inst.at;
        cursor += 1;
        for (const e of inst.events) onEvent(e);
      }
      consumed = Math.max(consumed, scaledMs);
      if (cursor >= instants.length) { opts.onDone?.(); return; }
      if (wasPlaying) schedule();
    },

    firstAt(type: RunEvent['type']): number | null {
      for (const inst of instants) {
        if (inst.events.some((e) => e.type === type)) return inst.at;
      }
      return null;
    },

    duration: () => total,

    play(): void {
      if (stopped || !paused || cursor >= instants.length) return;
      paused = false;
      opts.onStateChange?.(false);
      schedule();
    },
    pause(): void {
      if (stopped || paused) return;
      // Bank the time spent inside the current gap, so resuming continues rather than
      // restarts it.
      consumed += Date.now() - resumedAt;
      paused = true;
      clear();
      opts.onStateChange?.(true);
    },
    toggle(): void {
      if (paused) handle.play();
      else handle.pause();
    },
    stop(): void {
      stopped = true;
      paused = true;
      clear();
    },
    isPaused: () => paused,
    isFinished: () => cursor >= instants.length,
    progress: () => (total === 0 ? 1 : Math.min(1, consumed / total)),
  };

  if (opts.autoStart === true) handle.play();
  return handle;
}

/** Parse `events.jsonl`. Tolerates a trailing newline and skips blank lines. */
export function parseEventLines(text: string): RunEvent[] {
  const out: RunEvent[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    out.push(JSON.parse(trimmed) as RunEvent);
  }
  return out;
}
