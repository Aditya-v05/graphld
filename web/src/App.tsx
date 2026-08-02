import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphPayload } from '@core/web/payload.js';
import { visibleLeadIds } from '@core/web/graph-data.js';
import { activeLeadFor, emphasisFor } from '@core/web/highlight.js';
import { INITIAL_RUN_STATE, progressFraction, reduce, type RunState } from '@core/web/run-state.js';
import type { ResolvedCompany, RunSubscription } from './api/client.js';
import { FixtureApi } from './api/fixtureApi.js';
import { Onboarding } from './ui/Onboarding.js';
import { EstimateGate } from './ui/EstimateGate.js';
import { FatalError, NoLeads, SoftError, StillLooking } from './ui/States.js';
import { Constellation } from './graph/Constellation.js';
import { LeadList } from './ui/LeadList.js';
import { FilterPanel } from './ui/FilterPanel.js';
import { EvidenceCard } from './ui/EvidenceCard.js';
import { useUi } from './state/store.js';
import './ui/panels.css';

const api = new FixtureApi();

type Screen = 'onboarding' | 'estimate' | 'run';

/**
 * The four screens of the real flow, in the order a customer meets them.
 *
 * They are not mockups: they talk to `GraphldApi`, which a backend will implement. The one
 * shortcut is "open the finished run", which skips to results — most people will never watch
 * a run, they will open a completed one, and forcing the demo path on every reload would be
 * a lie about how the product is used.
 */
export function App(): JSX.Element {
  const [screen, setScreen] = useState<Screen>('onboarding');
  const [org, setOrg] = useState<ResolvedCompany | null>(null);
  const [autoplay, setAutoplay] = useState(false);
  const [payload, setPayload] = useState<GraphPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * The run is loaded up front rather than on arrival at the graph.
   *
   * Two reasons: onboarding can then be seeded with the company the fixture actually
   * describes, so the flow is walkable without typing; and by the time someone reaches the
   * graph the 700kb payload is already in hand, so ignition starts on the first frame
   * instead of after a fetch.
   */
  useEffect(() => {
    let live = true;
    api.getGraph('')
      .then((p) => { if (live) setPayload(p); })
      .catch((e: unknown) => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, []);

  const skipToResults = (): void => { setAutoplay(false); setScreen('run'); };

  return (
    <>
      <div className="grain" />

      {screen === 'onboarding' && (
        <>
          <Onboarding
            api={api}
            onResolved={(c) => { setOrg(c); setScreen('estimate'); }}
            {...(payload === null ? {} : {
              seed: { name: payload.run.orgName, linkedinUrl: payload.run.orgLinkedinUrl },
            })}
          />
          <button type="button" className="skip" onClick={skipToResults}>
            open the finished run →
          </button>
        </>
      )}

      {screen === 'estimate' && org !== null && (
        <EstimateGate
          api={api}
          org={org}
          onBack={() => setScreen('onboarding')}
          onStart={() => { setAutoplay(true); setScreen('run'); }}
          {...(payload === null ? {} : { seedCount: payload.run.targetsTotal })}
        />
      )}

      {screen === 'run' && (
        <>
          {error !== null && <Message text={error} />}
          {error === null && payload === null && <Message text="loading run…" />}
          {payload !== null && payload.leads.length === 0 && <NoLeads payload={payload} />}
      {payload !== null && payload.leads.length > 0 && (
        <Stage payload={payload} autoplay={autoplay} />
      )}
        </>
      )}
    </>
  );
}

function Message({ text }: { text: string }): JSX.Element {
  return (
    <div style={{ padding: 28, fontSize: 13, color: 'var(--ink-2)', maxWidth: 620 }}>
      <strong style={{ color: 'var(--sage)', letterSpacing: '.14em' }}>GRAPHLD</strong>
      <p style={{ marginTop: 10, lineHeight: 1.6 }}>{text}</p>
    </div>
  );
}

/**
 * Mounts the graph exactly once and never again.
 *
 * The empty dependency array on that effect is load-bearing: the design's single most
 * likely way to ruin this build is letting the graph instance become a `useEffect`
 * dependency, or letting node positions into React state. Emphasis is pushed imperatively
 * instead — React decides WHAT is emphasised, three.js applies it without a re-render.
 */
function Stage({ payload, autoplay }: { payload: GraphPayload; autoplay: boolean }): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<Constellation | null>(null);
  const [ready, setReady] = useState(false);
  const [run, setRun] = useState<RunState | null>(null);
  const [paused, setPaused] = useState(true);
  const [rotating, setRotating] = useState(false);
  const sub = useRef<RunSubscription | null>(null);

  const hoveredNodeId = useUi((s) => s.hoveredNodeId);
  const hoveredLeadId = useUi((s) => s.hoveredLeadId);
  const pinnedLeadId = useUi((s) => s.pinnedLeadId);
  const filters = useUi((s) => s.filters);
  const setHovered = useUi((s) => s.setHovered);
  const setHoveredLead = useUi((s) => s.setHoveredLead);
  const pin = useUi((s) => s.pin);
  const toggleHop = useUi((s) => s.toggleHop);
  const setHideWeak = useUi((s) => s.setHideWeak);

  const visibleLeads = useMemo(() => visibleLeadIds(payload, filters), [payload, filters]);
  const rankByLead = useMemo(() => new Map(payload.leads.map((l) => [l.id, l.rank])), [payload]);
  const counts = useMemo(() => ({
    hop1: payload.leads.filter((l) => l.hops === 1).length,
    hop2: payload.leads.filter((l) => l.hops === 2).length,
    weak: payload.leads.filter((l) => l.band === 'weak').length,
    dust: payload.dustCount,
  }), [payload]);

  useEffect(() => {
    const el = host.current;
    if (el === null) return undefined;
    const c = new Constellation(el, payload, {
      onHoverNode: (id) => setHovered(id),
      onClickNode: (id) => {
        if (id === null) { pin(null); return; }
        // `getState()` rather than the closed-over value: this handler is built once at
        // mount and would otherwise read the filters as they were then, forever.
        const visible = visibleLeadIds(payload, useUi.getState().filters);
        pin(activeLeadFor(c.model, rankByLead, {
          hoveredNodeId: id, hoveredLeadId: null, pinnedLeadId: null, visibleLeads: visible,
        }));
      },
    });
    graph.current = c;
    setReady(true);
    return () => { c.dispose(); graph.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * What the LIST shows, which is not always what the filters allow.
   *
   * Mid-run the graph hides targets no path has reached yet, and the list has to agree. It
   * did not, which produced the worst possible pairing: "No paths yet" sitting directly
   * above nineteen leads. A lead that has not been found is not a filtered lead, it is one
   * the run has not got to.
   */
  const midRun = run !== null && run.stage !== 'complete' && run.stage !== 'failed';
  const listLeads = midRun
    ? new Set([...visibleLeads].filter((id) => run.found.has(id)))
    : visibleLeads;

  const input = { hoveredNodeId, hoveredLeadId, pinnedLeadId, visibleLeads: listLeads };

  useEffect(() => {
    const c = graph.current;
    if (c === null) return;
    c.applyEmphasis(emphasisFor(c.model, input));
    c.setHalo(hoveredNodeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoveredNodeId, hoveredLeadId, pinnedLeadId, visibleLeads, listLeads.size, ready]);

  // Framing happens only on an explicit pin, never on hover.
  useEffect(() => {
    const c = graph.current;
    if (c === null || pinnedLeadId === null) return;
    c.frameNodes(c.model.nodesByLead.get(pinnedLeadId) ?? new Set());
  }, [pinnedLeadId]);

  /**
   * Replay the recorded run.
   *
   * The events arrive through the same `subscribe` a live backend will implement, and are
   * folded by the same reducer. Only `justFound` drives the graph — the reducer already
   * guarantees a lead is announced once, so a duplicate event cannot re-fire an ignition.
   */
  const startReplay = (): void => {
    const c = graph.current;
    if (c === null) return;
    sub.current?.stop();
    pin(null);

    const targetByLead = new Map(payload.leads.map((l) => [l.id, l.targetId]));
    let state = INITIAL_RUN_STATE;
    setRun(state);
    setPaused(true);
    c.startLiveRun();

    sub.current = api.subscribe(
      payload.run.id,
      (e) => {
        state = reduce(state, e);
        setRun(state);
        for (const leadId of state.justFound) {
          const targetId = targetByLead.get(leadId);
          if (targetId !== undefined) c.revealLead(leadId, targetId);
        }
        if (state.stage === 'complete' || state.stage === 'failed') c.finishRun();
      },
      setPaused,
    );
  };

  /** Leave the replay and go back to the finished graph. */
  const exitReplay = (): void => {
    sub.current?.stop();
    sub.current = null;
    setRun(null);
    setPaused(true);
    graph.current?.finishRun();
  };

  useEffect(() => () => { sub.current?.stop(); }, []);

  // Space toggles playback, the way every other player works.
  useEffect(() => {
    if (run === null) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      const el = document.activeElement;
      const typing = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
      if (e.code === 'Space' && !typing) { e.preventDefault(); sub.current?.toggle?.(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [run]);

  /**
   * Arriving from the estimate gate ARMS the replay; it does not start it.
   *
   * Same reason the player starts paused: the interesting part should not happen while
   * someone is still reading the screen. The run is staged at zero with the transport
   * showing play.
   */
  useEffect(() => {
    if (autoplay && ready) startReplay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoplay, ready]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') pin(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pin]);

  const activeLeadId = graph.current === null
    ? pinnedLeadId
    : activeLeadFor(graph.current.model, rankByLead, input);

  const meta = payload.run;

  return (
    <>
      <div ref={host} style={{ position: 'fixed', inset: 0 }} />

      {run?.fatal === true && run.error !== null && (
        <FatalError message={run.error} onRetry={startReplay} />
      )}
      {run !== null && !run.fatal && run.error !== null && <SoftError message={run.error} />}
      {midRun && listLeads.size === 0 && !run.fatal && <StillLooking state={run} />}

      <header className="topbar">
        <strong className="logo">GRAPHLD</strong>
        <span className="sep">/</span>
        <strong className="org">{meta.orgName}</strong>
        <span className="sep">·</span>
        <span>{meta.targetsTotal.toLocaleString()} targets</span>
        {run === null ? (
          <>
            <span className="stat">
              {meta.reachable} reachable · {listLeads.size} shown ·{' '}
              {payload.dustCount.toLocaleString()} dust
            </span>
            <button type="button" className="replay" onClick={startReplay}>▶ replay run</button>
          </>
        ) : (
          <>
            <RunHud state={run} />
            <span className="transport">
              <button
                type="button"
                className="replay"
                onClick={() => sub.current?.toggle?.()}
                aria-label={paused ? 'Play replay' : 'Pause replay'}
              >
                {paused ? '▶ play' : '❚❚ pause'}
              </button>
              {run.found.size === 0 && (
                <button
                  type="button"
                  className="replay ghost"
                  onClick={() => sub.current?.skipToFirstFind?.()}
                >
                  ⏭ skip the fetch
                </button>
              )}
              <button type="button" className="replay ghost" onClick={startReplay} aria-label="Restart">↻</button>
              <button type="button" className="replay ghost" onClick={exitReplay}>skip to end</button>
            </span>
          </>
        )}
        <button
          type="button"
          className={`replay ghost spin${rotating ? ' on' : ''}`}
          aria-pressed={rotating}
          title={rotating ? 'Stop rotating' : 'Rotate the graph'}
          onClick={() => {
            const next = !rotating;
            setRotating(next);
            graph.current?.setOrbit(next);
          }}
        >
          ⟳
        </button>
      </header>

      <LeadList
        payload={payload}
        visibleLeads={listLeads}
        activeLeadId={activeLeadId}
        /*
         * Nothing is "hidden as weak" while the run is still going — the weak ones simply
         * have not arrived. Offering to reveal 56 leads that do not exist yet would be a
         * button that does nothing.
         */
        hiddenWeakCount={!midRun && filters.hideWeak ? counts.weak : 0}
        onHoverLead={setHoveredLead}
        onPickLead={pin}
        onShowWeak={() => setHideWeak(false)}
      />

      <FilterPanel
        filters={filters}
        counts={counts}
        onToggleHop={toggleHop}
        onSetHideWeak={setHideWeak}
      />

      {activeLeadId !== null && (() => {
        const lead = payload.leads.find((l) => l.id === activeLeadId);
        return lead === undefined ? null : (
          <EvidenceCard
            key={lead.id}
            payload={payload}
            lead={lead}
            pinned={pinnedLeadId === lead.id}
            onClose={() => pin(null)}
          />
        );
      })()}
    </>
  );
}

/**
 * The live HUD.
 *
 * Real-scale numbers on a compressed clock: `elapsedMs` is the recording's own timeline, so
 * a 72-second replay still reports the two hours the run actually took. Shortening that
 * would misrepresent the thing the estimate screen warns about.
 */
function RunHud({ state }: { state: RunState }): JSX.Element {
  const pct = progressFraction(state);
  // A recorded run may be 41 seconds or two hours. Showing hh:mm for the first prints
  // 00:00 for its entire duration, which reads as broken rather than fast.
  const secs = Math.floor(state.elapsedMs / 1000);
  const clock = secs < 3600
    ? `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
    : `${String(Math.floor(secs / 3600)).padStart(2, '0')}:${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}`;
  const label: Record<RunState['stage'], string> = {
    resolve_company: 'resolving company',
    index_roster: 'indexing roster',
    load_targets: 'loading targets',
    scoring: 'scoring targets',
    complete: 'complete',
    failed: 'failed',
  };

  return (
    <span className="stat runhud" role="status" aria-live="polite">
      <span>{label[state.stage]}</span>
      {state.targetsTotal > 0 && (
        <span>
          {state.scanned.toLocaleString()} / {state.targetsTotal.toLocaleString()}
          {pct !== null && ` · ${Math.round(pct * 100)}%`}
        </span>
      )}
      <span className="found">{state.found.size} found</span>
      <span>{clock}</span>
      {state.error !== null && <span className="err">{state.error}</span>}
    </span>
  );
}
