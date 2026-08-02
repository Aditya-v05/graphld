import type { RunEvent, RunStage } from './payload.js';

/**
 * The run, folded from its events.
 *
 * The property the whole live-run design rests on: a live SSE stream and a replayed
 * `events.jsonl` feed THIS function. Only the player differs — one reads a file on a scaled
 * clock, the other holds an `EventSource` — so the demo path is the production path, and
 * this is testable without a browser or a network.
 *
 * Three invariants, and none of them is hypothetical. A reconnecting `EventSource` replays
 * from its last id, which delivers duplicates. A resumed run can emit a late `progress` for
 * work already counted. And a stage arriving after `complete` — from a buffered message, or
 * a retry — must not walk the UI backwards into a spinner after it has shown results.
 */

export interface RunState {
  stage: RunStage;
  targetsTotal: number;
  scanned: number;
  /** Leads found so far. A set, because arrival order is the player's business, not ours. */
  found: Set<string>;
  /**
   * Leads added by the MOST RECENT event, in arrival order.
   *
   * Ignition needs to know what is new, and diffing two sets on every event would make the
   * caller do the same work twice. Empty for any event that found nothing.
   */
  justFound: string[];
  roster: Set<string>;
  justJoined: string[];
  spentUsd: number | null;
  estimateUsd: number | null;
  error: string | null;
  fatal: boolean;
  /** Highest `t` seen. Not the last one seen — events can arrive out of order. */
  elapsedMs: number;
}

export const INITIAL_RUN_STATE: RunState = {
  stage: 'resolve_company',
  targetsTotal: 0,
  scanned: 0,
  found: new Set(),
  justFound: [],
  roster: new Set(),
  justJoined: [],
  spentUsd: null,
  estimateUsd: null,
  error: null,
  fatal: false,
  elapsedMs: 0,
};

/**
 * Stage progression. `failed` is terminal and outranks everything, including `complete`:
 * a run that reported a fatal error did not finish, whatever arrives afterwards.
 */
const STAGE_ORDER: Record<RunStage, number> = {
  resolve_company: 0,
  index_roster: 1,
  load_targets: 2,
  scoring: 3,
  complete: 4,
  failed: 5,
};

export function reduce(state: RunState, event: RunEvent): RunState {
  const elapsedMs = Math.max(state.elapsedMs, event.t);
  const base = { ...state, elapsedMs, justFound: [] as string[], justJoined: [] as string[] };

  switch (event.type) {
    case 'stage':
      // Never backwards. A buffered `scoring` arriving after `complete` must not send the
      // UI back to a progress bar once it has shown results.
      return STAGE_ORDER[event.stage] > STAGE_ORDER[state.stage]
        ? { ...base, stage: event.stage }
        : base;

    case 'roster_person': {
      if (state.roster.has(event.nodeId)) return base;
      const roster = new Set(state.roster);
      roster.add(event.nodeId);
      return { ...base, roster, justJoined: [event.nodeId] };
    }

    case 'targets_loaded':
      return { ...base, targetsTotal: Math.max(state.targetsTotal, event.count) };

    case 'progress':
      // Monotonic, so a late tick from before a reconnect cannot rewind the counter.
      return {
        ...base,
        scanned: Math.max(state.scanned, event.scanned),
        targetsTotal: Math.max(state.targetsTotal, event.total),
      };

    case 'path_found': {
      if (state.found.has(event.leadId)) return base;
      const found = new Set(state.found);
      found.add(event.leadId);
      return { ...base, found, justFound: [event.leadId] };
    }

    case 'cost':
      return { ...base, spentUsd: event.spentUsd, estimateUsd: event.estimateUsd };

    case 'error':
      return {
        ...base,
        error: event.message,
        fatal: state.fatal || event.fatal,
        stage: event.fatal ? 'failed' : base.stage,
      };

    default:
      return base;
  }
}

/** Fold a whole recording. Convenience for tests and for jumping a replay to the end. */
export function reduceAll(events: readonly RunEvent[], from = INITIAL_RUN_STATE): RunState {
  return events.reduce(reduce, from);
}

/** 0..1, or null when the total is not known yet. */
export function progressFraction(s: RunState): number | null {
  if (s.stage === 'complete') return 1;
  if (s.targetsTotal <= 0) return null;
  return Math.min(1, s.scanned / s.targetsTotal);
}
