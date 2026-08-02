import { useEffect, useRef } from 'react';
import type { GraphPayload, Lead } from '@core/web/payload.js';
import { BAND_COLOR } from '../graph/theme.js';

/**
 * The workbench, and the accessible surface.
 *
 * A 3D force graph cannot be navigated by keyboard or read by a screen reader, so the list
 * is not a convenience — it is the only route to every lead that does not require a mouse
 * and a working sense of depth. Every row is a real `<button>` for that reason: focusable,
 * activatable with Enter or Space, announced with its own label.
 */
export interface LeadListProps {
  payload: GraphPayload;
  visibleLeads: ReadonlySet<string>;
  activeLeadId: string | null;
  hiddenWeakCount: number;
  onHoverLead: (id: string | null) => void;
  onPickLead: (id: string) => void;
  onShowWeak: () => void;
}

const fmtScore = (n: number): string => n.toFixed(2).replace(/^0/, '');

export function LeadList(props: LeadListProps): JSX.Element {
  const { payload, visibleLeads, activeLeadId } = props;
  const rows = payload.leads.filter((l) => visibleLeads.has(l.id));
  const listRef = useRef<HTMLUListElement>(null);

  /**
   * Scroll the current row into view only when the graph drove the change. Doing it on
   * every render would fight the user's own scrolling while they read the list.
   */
  useEffect(() => {
    if (activeLeadId === null) return;
    const el = listRef.current?.querySelector(`[data-lead="${activeLeadId}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeLeadId]);

  return (
    <section className="panel leads" aria-label="Warm intro leads">
      <div className="panel-head">
        <b>{rows.length}</b> {props.hiddenWeakCount > 0 ? 'worth acting on' : 'leads'}
      </div>

      {rows.length === 0 && (
        <p className="leads-empty">
          No leads match these filters. {props.hiddenWeakCount > 0 && 'Try showing the weak tail.'}
        </p>
      )}

      <ul className="leads-rows" ref={listRef}>
        {rows.map((l) => (
          <li key={l.id}>
            <button
              type="button"
              className="lead-row"
              data-lead={l.id}
              aria-current={l.id === activeLeadId}
              aria-label={`${nameOf(payload, l)}, score ${l.score.toFixed(2)}, ${l.band}, ${l.hops} hop`}
              onMouseEnter={() => props.onHoverLead(l.id)}
              onMouseLeave={() => props.onHoverLead(null)}
              onFocus={() => props.onHoverLead(l.id)}
              onBlur={() => props.onHoverLead(null)}
              onClick={() => props.onPickLead(l.id)}
            >
              <span className="lead-score" style={{ color: BAND_COLOR[l.band] }}>
                {fmtScore(l.score)}
              </span>
              <span className="lead-who">
                <span className="lead-name">{nameOf(payload, l)}</span>
                <span className="lead-co">{companyOf(payload, l)}</span>
              </span>
              {l.flags.length > 0 && <span className="lead-flag" title={l.flags.join('; ')}>⚠</span>}
              <span className="lead-hops">{l.hops}</span>
            </button>
          </li>
        ))}
      </ul>

      {props.hiddenWeakCount > 0 && (
        <button type="button" className="leads-tail" onClick={props.onShowWeak}>
          › {props.hiddenWeakCount} weak · hidden
        </button>
      )}
    </section>
  );
}

function nodeOf(payload: GraphPayload, id: string) {
  return payload.nodes.find((n) => n.id === id);
}

function nameOf(payload: GraphPayload, l: Lead): string {
  return nodeOf(payload, l.targetId)?.name ?? l.targetId;
}

function companyOf(payload: GraphPayload, l: Lead): string {
  const n = nodeOf(payload, l.targetId);
  if (n === undefined || n.type !== 'target') return '';
  return [n.company, n.title].filter((s) => s !== null && s !== '').join(' · ');
}
