import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphPayload } from '@core/web/payload.js';
import { visibleLeadIds } from '@core/web/graph-data.js';
import { activeLeadFor, emphasisFor } from '@core/web/highlight.js';
import { FixtureApi } from './api/fixtureApi.js';
import { Constellation } from './graph/Constellation.js';
import { LeadList } from './ui/LeadList.js';
import { FilterPanel } from './ui/FilterPanel.js';
import { EvidenceCard } from './ui/EvidenceCard.js';
import { useUi } from './state/store.js';
import './ui/panels.css';

const api = new FixtureApi();

export function App(): JSX.Element {
  const [payload, setPayload] = useState<GraphPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getGraph('')
      .then((p) => { if (live) setPayload(p); })
      .catch((e: unknown) => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, []);

  return (
    <>
      <div className="grain" />
      {error !== null && <Message text={error} />}
      {error === null && payload === null && <Message text="loading run…" />}
      {payload !== null && <Stage payload={payload} />}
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
function Stage({ payload }: { payload: GraphPayload }): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<Constellation | null>(null);
  const [ready, setReady] = useState(false);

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

  const input = { hoveredNodeId, hoveredLeadId, pinnedLeadId, visibleLeads };

  useEffect(() => {
    const c = graph.current;
    if (c === null) return;
    c.applyEmphasis(emphasisFor(c.model, input));
    c.setHalo(hoveredNodeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoveredNodeId, hoveredLeadId, pinnedLeadId, visibleLeads, ready]);

  // Framing happens only on an explicit pin, never on hover.
  useEffect(() => {
    const c = graph.current;
    if (c === null || pinnedLeadId === null) return;
    c.frameNodes(c.model.nodesByLead.get(pinnedLeadId) ?? new Set());
  }, [pinnedLeadId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') pin(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pin]);

  const activeLeadId = graph.current === null
    ? pinnedLeadId
    : activeLeadFor(graph.current.model, rankByLead, input);

  const { run } = payload;

  return (
    <>
      <div ref={host} style={{ position: 'fixed', inset: 0 }} />

      <header className="topbar">
        <strong className="logo">GRAPHLD</strong>
        <span className="sep">/</span>
        <strong className="org">{run.orgName}</strong>
        <span className="sep">·</span>
        <span>{run.targetsTotal.toLocaleString()} targets</span>
        <span className="stat">
          {run.reachable} reachable · {visibleLeads.size} shown · {payload.dustCount.toLocaleString()} dust
        </span>
      </header>

      <LeadList
        payload={payload}
        visibleLeads={visibleLeads}
        activeLeadId={activeLeadId}
        hiddenWeakCount={filters.hideWeak ? counts.weak : 0}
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
