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
  /** Wall-clock speed multiplier. 100 turns a two-hour run into ~72 seconds. */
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
  const speed = opts.speed ?? 100;
  const sorted = [...events].sort((a, b) => a.t - b.t);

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
