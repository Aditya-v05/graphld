import type { GraphPayload, RunEvent } from '@core/web/payload.js';

/**
 * The one module a real backend replaces.
 *
 * Nothing else under `web/` may call `fetch` or read from `fixtures/`. That rule is the
 * whole reason the eventual swap is a swap rather than a rewrite: `FixtureApi` reads files
 * and replays a recording on a scaled clock, `HttpApi` will hold an `EventSource`, and the
 * app cannot tell the difference.
 */
export interface ResolvedCompany {
  id: string;
  name: string;
  linkedinUrl: string;
  headcount: number | null;
}

/**
 * Deliberately opaque about money. The billing model is undecided — metered, bring-your-own
 * key, or flat with caps — so the UI renders a budget without assuming who pays or in what
 * unit. `estimatedMinutes` is the field that actually changes behaviour: two hours is the
 * number a user reacts to, eighteen dollars is not.
 */
export interface RunEstimate {
  amount: number;
  currency: string;
  unit: string;
  note: string;
  estimatedMinutes: number;
}

/**
 * A live subscription.
 *
 * `pause`/`play` are optional because they are honest only for a REPLAY. You cannot pause a
 * run that is happening — you can pause your view of a recording of one. The HTTP
 * implementation will omit them rather than pretend.
 */
export interface RunSubscription {
  stop(): void;
  play?(): void;
  pause?(): void;
  toggle?(): void;
  isPaused?(): boolean;
  /**
   * Jump the playhead to just before the first path is found, skipping the fetch phase.
   *
   * Replay-only, and a seek rather than a speed-up: everything skipped is still delivered,
   * so the clock and the scanned counter read what they would have read by waiting. On the
   * real run 38% of the time is fetching, during which nothing CAN be found — worth being
   * able to move past without pretending it did not happen.
   */
  skipToFirstFind?(): void;
  /** Whether there is anything to skip to. */
  canSkip?(): boolean;
}

export interface GraphldApi {
  resolveCompany(input: { name: string; linkedinUrl: string }): Promise<ResolvedCompany>;
  estimateRun(input: { orgId: string; targetCount: number }): Promise<RunEstimate>;
  startRun(input: { orgId: string; targetCount: number }): Promise<{ runId: string }>;
  getGraph(runId: string): Promise<GraphPayload>;
  subscribe(runId: string, onEvent: (e: RunEvent) => void): RunSubscription;
}
