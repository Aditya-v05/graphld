import type { GraphPayload, RunEvent } from '@core/web/payload.js';
import type { GraphldApi, ResolvedCompany, RunEstimate, RunSubscription } from './client.js';
import { parseEventLines, replay, type ReplayHandle } from '../run/player.js';

/**
 * Reads what `scripts/export-web-fixtures.ts` wrote. Served at `/fixtures` by a dev-server
 * middleware in vite.config.ts, so the files stay out of the bundle.
 */
export class FixtureApi implements GraphldApi {
  private cached: GraphPayload | null = null;

  /** How long a replay should take on screen, whatever the run's real duration was. */
  constructor(private readonly replaySeconds = 45) {}

  async getGraph(_runId: string): Promise<GraphPayload> {
    if (this.cached !== null) return this.cached;
    const res = await fetch('/fixtures/graph.json');
    if (!res.ok) {
      throw new Error(
        `no fixture at /fixtures/graph.json (${res.status}) — run scripts/export-web-fixtures.ts`,
      );
    }
    this.cached = (await res.json()) as GraphPayload;
    return this.cached;
  }

  async resolveCompany(input: { name: string; linkedinUrl: string }): Promise<ResolvedCompany> {
    const g = await this.getGraph('');
    return { id: g.run.id, name: g.run.orgName || input.name, linkedinUrl: g.run.orgLinkedinUrl, headcount: null };
  }

  async estimateRun(input: { orgId: string; targetCount: number }): Promise<RunEstimate> {
    return {
      amount: input.targetCount * 0.004,
      currency: 'USD',
      unit: 'profile',
      note: 'no-email profile tier',
      estimatedMinutes: Math.round(input.targetCount / 37),
    };
  }

  async startRun(_input: { orgId: string; targetCount: number }): Promise<{ runId: string }> {
    const g = await this.getGraph('');
    return { runId: g.run.id };
  }

  /**
   * The recording, on a scaled clock.
   *
   * Returns its unsubscribe synchronously even though the fetch is async, because callers
   * unmount before slow networks finish and an unsubscribe you cannot call yet is not one.
   * A cancellation that lands mid-fetch prevents the replay from ever starting.
   */
  subscribe(
    _runId: string,
    onEvent: (e: RunEvent) => void,
    onStateChange?: (paused: boolean) => void,
  ): RunSubscription {
    let cancelled = false;
    let handle: ReplayHandle | null = null;
    /** Honoured when the recording finishes loading, if play was pressed before then. */
    let wantedPlaying = false;

    void fetch('/fixtures/events.jsonl')
      .then(async (res) => {
        if (!res.ok) throw new Error(`no recording at /fixtures/events.jsonl (${res.status})`);
        return res.text();
      })
      .then((text) => {
        if (cancelled) return;
        handle = replay(parseEventLines(text), onEvent, {
          targetMs: this.replaySeconds * 1000,
          ...(onStateChange === undefined ? {} : { onStateChange }),
        });
        if (wantedPlaying) handle.play();
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        onEvent({ t: 0, type: 'error', message: String(e), fatal: true });
      });

    return {
      stop: () => { cancelled = true; handle?.stop(); },
      play: () => { wantedPlaying = true; handle?.play(); },
      pause: () => { wantedPlaying = false; handle?.pause(); },
      toggle: () => {
        if (handle === null) { wantedPlaying = !wantedPlaying; return; }
        handle.toggle();
      },
      isPaused: () => handle?.isPaused() ?? !wantedPlaying,
    };
  }
}
