import type { RunEvent } from '@core/web/payload.js';

/**
 * Replays a recording on a scaled clock.
 *
 * The counterpart to the HTTP implementation's `EventSource`, and the ONLY difference
 * between the demo and production paths — both hand identical `RunEvent`s to the same
 * reducer. That is what makes the thing you show people the thing that actually ships.
 *
 * Timers are batched by scaled timestamp rather than scheduled one per event. The real
 * recording is 173 events across two hours; at 100× that is 72 seconds of wall clock, and
 * several events routinely share a millisecond once divided down. One timer per distinct
 * instant keeps the queue small and stops a burst of `path_found` events arriving in
 * separate frames when they happened at the same moment.
 */
export interface ReplayOptions {
  /**
   * How long the replay should take on the wall clock, regardless of how long the run did.
   *
   * A fixed multiplier was wrong: it was tuned for a two-hour recording, and the moment the
   * recording became a real 41-second one the same 100x turned the whole thing into a
   * 0.4-second flash. Scaling to a target duration is stable across any run length.
   */
  targetMs?: number;
  /** Explicit multiplier, when a caller genuinely wants one. Overrides `targetMs`. */
  speed?: number;
  /** Skip straight to the end, delivering everything at once. */
  immediate?: boolean;
  onDone?: () => void;
}

export function replay(
  events: readonly RunEvent[],
  onEvent: (e: RunEvent) => void,
  opts: ReplayOptions = {},
): () => void {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const span = (sorted[sorted.length - 1]?.t ?? 0) - (sorted[0]?.t ?? 0);
  const targetMs = opts.targetMs ?? 45_000;
  const speed = opts.speed ?? (span > 0 ? Math.max(1e-6, span / targetMs) : 1);

  if (opts.immediate === true || speed <= 0) {
    for (const e of sorted) onEvent(e);
    opts.onDone?.();
    return () => {};
  }

  // Group by the instant they land at, after scaling.
  const byInstant = new Map<number, RunEvent[]>();
  for (const e of sorted) {
    const at = Math.round(e.t / speed);
    const bucket = byInstant.get(at);
    if (bucket === undefined) byInstant.set(at, [e]);
    else bucket.push(e);
  }

  let cancelled = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const instants = [...byInstant.keys()].sort((a, b) => a - b);
  const last = instants[instants.length - 1] ?? 0;

  for (const at of instants) {
    timers.push(setTimeout(() => {
      if (cancelled) return;
      for (const e of byInstant.get(at) ?? []) onEvent(e);
      if (at === last) opts.onDone?.();
    }, at));
  }

  return () => {
    cancelled = true;
    for (const t of timers) clearTimeout(t);
    timers.length = 0;
  };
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
