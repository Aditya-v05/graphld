import type { GraphPayload } from '@core/web/payload.js';
import type { RunState } from '@core/web/run-state.js';

/**
 * The states that are not "here are your leads".
 *
 * Each one distinguishes a situation that a single generic "nothing found" would blur, and
 * the distinctions are the useful part. A run that reached 4,426 people and found no path is
 * a finding — it means this roster has no warmth into this list, which is worth knowing and
 * worth not paying for twice. A run that failed found nothing for a different reason. And a
 * run still indexing has not looked yet.
 */

export function FatalError({ message, onRetry }: {
  message: string;
  onRetry?: () => void;
}): JSX.Element {
  return (
    <div className="banner banner-error" role="alert">
      <strong>The run stopped.</strong> {message}
      {onRetry !== undefined && (
        <button type="button" className="banner-action" onClick={onRetry}>try again</button>
      )}
    </div>
  );
}

export function SoftError({ message }: { message: string }): JSX.Element {
  return (
    <div className="banner banner-warn" role="status">
      <strong>Partial results.</strong> {message} Everything below is still real; some of the
      list was not reached.
    </div>
  );
}

/** A completed run that genuinely found nothing. Not an error — an answer. */
export function NoLeads({ payload }: { payload: GraphPayload }): JSX.Element {
  return (
    <div className="screen">
      <div className="panel sheet">
        <h1>No warm paths into this list</h1>
        <p className="lede">
          We looked at all {payload.run.targetsTotal.toLocaleString()} people and found nobody
          your team has a shared history with above the {payload.displayFloor} floor.
        </p>
        <p className="note">
          That is a real answer rather than a failure, and it is worth not paying to discover
          twice. The usual next step is a wider roster — advisors, investors and board members
          reach places employees do not — or a target list closer to where your team has
          actually worked.
        </p>
      </div>
    </div>
  );
}

/**
 * Mid-run, before the first path lands.
 *
 * Only shown when the list is genuinely empty. It used to appear alongside nineteen visible
 * leads, because the graph hid unfound targets and the list did not — the two disagreeing
 * about the same run is worse than either being wrong alone.
 *
 * The wording distinguishes what is happening, because the phases are not alike. During
 * fetch nothing CAN be found yet: profiles are still arriving and no comparison has run.
 * Saying "no paths yet" there implies a search that has looked and come up empty.
 */
export function StillLooking({ state }: { state: RunState }): JSX.Element {
  const scanned = state.scanned.toLocaleString();
  const total = state.targetsTotal.toLocaleString();

  const text = (() => {
    switch (state.stage) {
      case 'resolve_company':
        return 'Resolving the company\u2026';
      case 'index_roster':
        return `Indexing your roster \u2014 ${state.roster.size} so far`;
      case 'load_targets':
        return state.targetsTotal > 0
          ? `Fetching profiles \u2014 ${scanned} of ${total}`
          : 'Loading your target list\u2026';
      case 'scoring':
        return `Comparing ${total} profiles against your roster \u2014 no paths yet`;
      default:
        return `Scanning ${scanned} of ${total}`;
    }
  })();

  return <div className="looking" role="status" aria-live="polite">{text}</div>;
}
