import type { GraphPayload, RunEvent } from '@core/web/payload.js';
import type { GraphldApi, ResolvedCompany, RunEstimate, RunSubscription } from './client.js';
import { parseEventLines, replay, type ReplayHandle } from '../run/player.js';

/**
 * Reads what `scripts/export-web-fixtures.ts` wrote. Served at `/fixtures` by a dev-server
 * middleware in vite.config.ts, so the files stay out of the bundle.
 */
export class FixtureApi implements GraphldApi {
  private cached: GraphPayload | null = null;

  /**
   * How long a replay should take on screen, whatever the run's real duration was.
   *
   * 35 rather than 45: the recording is 38% fetching, so a longer target spends longer on a
   * phase where nothing can be found. Much below about 20 and the finds stop reading as
   * individual events and turn into a shimmer, so this is the middle of a real range rather
   * than a number picked for neatness. `skipToFirstFind` handles the wait properly.
   */
  constructor(private readonly replaySeconds = 35) {}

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
    /**
     * Intent expressed before the recording finished loading.
     *
     * The controls render immediately but the events arrive over a fetch, so a click can
     * land while `handle` is still null. Dropping it made the buttons look dead; queueing
     * it and telling the caller about the state change keeps them truthful.
     */
    let wantedPlaying = false;
    let wantedSkip = false;
    const notify = (paused: boolean): void => onStateChange?.(paused);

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
        if (wantedSkip) {
          const at = handle.firstAt('path_found');
          if (at !== null) handle.seekTo(Math.max(0, at - 1));
        }
        if (wantedPlaying || wantedSkip) handle.play();
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        onEvent({ t: 0, type: 'error', message: String(e), fatal: true });
      });

    return {
      stop: () => { cancelled = true; handle?.stop(); },
      play: () => {
        wantedPlaying = true;
        if (handle === null) notify(false);
        else handle.play();
      },
      pause: () => {
        wantedPlaying = false;
        if (handle === null) notify(true);
        else handle.pause();
      },
      toggle: () => {
        if (handle === null) { wantedPlaying = !wantedPlaying; notify(!wantedPlaying); return; }
        handle.toggle();
      },
      isPaused: () => handle?.isPaused() ?? !wantedPlaying,
      canSkip: () => handle === null || (handle.firstAt('path_found') ?? 0) > 0,
      skipToFirstFind: () => {
        if (handle === null) { wantedSkip = true; notify(false); return; }
        const at = handle.firstAt('path_found');
        // Land just BEFORE the first find, so it ignites normally rather than arriving in a
        // burst with everything the seek passed over.
        if (at !== null) handle.seekTo(Math.max(0, at - 1));
        handle.play();
      },
    };
  }
}
