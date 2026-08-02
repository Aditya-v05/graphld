import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphPayload } from '@core/web/payload.js';
import { visibleLeadIds } from '@core/web/graph-data.js';
import { emphasisFor, primaryLeadFor } from '@core/web/highlight.js';
import { FixtureApi } from './api/fixtureApi.js';
import { Constellation } from './graph/Constellation.js';
import { useUi } from './state/store.js';
import { PAPER } from './graph/theme.js';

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
 * The empty dependency array is load-bearing: the design's single most likely way to ruin
 * this build is letting the graph instance become a `useEffect` dependency, or letting node
 * positions into React state. The payload arrives before this component renders, so it is
 * genuinely constant for the component's lifetime.
 */
function Stage({ payload }: { payload: GraphPayload }): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<Constellation | null>(null);

  const hoveredNodeId = useUi((s) => s.hoveredNodeId);
  const pinnedLeadId = useUi((s) => s.pinnedLeadId);
  const filters = useUi((s) => s.filters);
  const setHovered = useUi((s) => s.setHovered);
  const pin = useUi((s) => s.pin);

  const visibleLeads = useMemo(() => visibleLeadIds(payload, filters), [payload, filters]);
  const rankByLead = useMemo(
    () => new Map(payload.leads.map((l) => [l.id, l.rank])),
    [payload],
  );

  useEffect(() => {
    const el = host.current;
    if (el === null) return undefined;
    const c = new Constellation(el, payload, {
      onHoverNode: (id) => setHovered(id),
      onClickNode: (id) => {
        if (id === null) { pin(null); return; }
        const model = graph.current?.model;
        if (model === undefined) return;
        // `getState()` rather than the closed-over `filters`: this handler is created once
        // and would otherwise keep reading the filter state as it was at mount.
        const visible = visibleLeadIds(payload, useUi.getState().filters);
        // A champion can sit on eight leads and the card shows one, so pin the best-ranked.
        pin(primaryLeadFor(model, rankByLead, id, visible));
      },
    });
    graph.current = c;
    return () => { c.dispose(); graph.current = null; };
    // Mounted once and never re-created. The empty dependency array is load-bearing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Emphasis is pushed imperatively. React decides WHAT is emphasised; three.js applies it
  // without a re-render, which is why hover can fire continuously without a frame cost.
  useEffect(() => {
    const c = graph.current;
    if (c === null) return;
    c.applyEmphasis(emphasisFor(c.model, { hoveredNodeId, pinnedLeadId, visibleLeads }));
    c.setHalo(hoveredNodeId);
  }, [hoveredNodeId, pinnedLeadId, visibleLeads]);

  // Framing happens only on an explicit pin, never on hover.
  useEffect(() => {
    const c = graph.current;
    if (c === null || pinnedLeadId === null) return;
    c.frameNodes(c.model.nodesByLead.get(pinnedLeadId) ?? new Set());
  }, [pinnedLeadId]);

  // Escape unpins.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') pin(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pin]);

  const { run, dustCount } = payload;
  const shown = visibleLeads.size;

  return (
    <>
      <div ref={host} style={{ position: 'fixed', inset: 0 }} />
      <div style={{
        position: 'fixed', top: 0, left: 0, right: 0, height: 46, zIndex: 30,
        display: 'flex', alignItems: 'center', gap: 13, padding: '0 18px', fontSize: 12,
        color: PAPER.ink2,
        background: `linear-gradient(${PAPER.base}f0, ${PAPER.base}00)`,
      }}>
        <strong style={{ color: 'var(--sage)', letterSpacing: '.16em', fontSize: 12 }}>GRAPHLD</strong>
        <span style={{ color: PAPER.edge }}>/</span>
        <strong style={{ color: PAPER.ink }}>{run.orgName}</strong>
        <span style={{ color: PAPER.edge }}>·</span>
        <span>{run.targetsTotal.toLocaleString()} targets</span>
        <span style={{
          marginLeft: 'auto', fontFamily: 'var(--mono)', fontSize: 11,
          background: 'rgba(95,140,125,.13)', color: '#4a7365',
          padding: '3.5px 10px', borderRadius: 99, border: '1px solid rgba(95,140,125,.26)',
        }}>
          {run.reachable} reachable · {shown} shown · {dustCount.toLocaleString()} dust
        </span>
      </div>
    </>
  );
}
