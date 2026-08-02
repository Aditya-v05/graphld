import { useState } from 'react';
import type { GraphNode, GraphPayload, Lead } from '@core/web/payload.js';
import { corroborationNote, describeEdge, ledgerFor } from '@core/web/evidence.js';
import { FactorBars } from './FactorBars.js';
import { BAND_COLOR } from '../graph/theme.js';

/**
 * Glance on hover, ledger on click.
 *
 * The two states share one data payload and one component; only the disclosure differs.
 * Keeping the maths behind a click is the hedge the design settled on — it earns trust from
 * anyone who wants to audit a lead before spending a relationship on it, without putting the
 * model's structure on screen for everyone who opens a screenshot.
 */
export interface EvidenceCardProps {
  payload: GraphPayload;
  lead: Lead;
  pinned: boolean;
  onClose: () => void;
}

export function EvidenceCard({ payload, lead, pinned, onClose }: EvidenceCardProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const target = payload.nodes.find((n) => n.id === lead.targetId);
  const champion = payload.nodes.find((n) => n.id === lead.championId);
  const bridge = lead.bridgeId === null ? null : payload.nodes.find((n) => n.id === lead.bridgeId);

  const targetUrl = urlOf(target);
  const championUrl = urlOf(champion);

  const ledgers = lead.edges.map((e) => ledgerFor(e, payload.edgeClamp));
  const factorCount = ledgers.reduce((n, l) => n + l.rows.length, 0);
  const corroborationCount = ledgers.reduce((n, l) => n + l.corroboration.length, 0);

  return (
    <aside
      className={`panel card ${pinned ? 'card-pinned' : ''}`}
      aria-label={`Evidence for ${target?.name ?? lead.targetId}`}
    >
      <div className="card-top">
        <ScoreRing score={lead.score} band={lead.band} />
        <div>
          <div className="card-name">{target?.name ?? lead.targetId}</div>
          <div className="card-sub">
            {target?.type === 'target' && (
              <>
                {target.title}
                <br />
                {target.company}
                {target.companyHeadcount !== null && ` · ${target.companyHeadcount.toLocaleString()}`}
              </>
            )}
          </div>
          <span className="card-band" style={{ color: BAND_COLOR[lead.band] }}>{lead.band}</span>
        </div>
        {pinned && (
          <button type="button" className="card-close" onClick={onClose} aria-label="Close evidence">
            ×
          </button>
        )}
      </div>

      <div className="card-chain">
        <span className="chip">{champion?.name ?? '—'}</span>
        {bridge !== null && bridge !== undefined && (
          <>
            <span className="arrow" aria-hidden="true">→</span>
            <span className="chip chip-bridge">{bridge.name}</span>
          </>
        )}
        <span className="arrow" aria-hidden="true">→</span>
        <span className="chip chip-target">{target?.name ?? '—'}</span>
      </div>

      {lead.edges.map((edge, i) => (
        <p className="card-why" key={`${edge.fromPersonId}-${edge.toPersonId}-${i}`}>
          {lead.hops > 1 && <span className="hop-label">hop {i + 1}</span>}
          {describeEdge(edge)}
        </p>
      ))}

      {lead.flags.length > 0 && (
        <p className="card-flag">
          <span aria-hidden="true">⚠</span> {lead.flags.join(' · ')}
        </p>
      )}

      {pinned && (
        <>
          <button
            type="button"
            className="card-more"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? '▴ hide the math' : `▾ show the math — ${factorCount} factors, ${corroborationCount} corroboration`}
          </button>

          {open && ledgers.map((l, i) => (
            <section key={i} className="ledger-block">
              {lead.hops > 1 && <div className="ledger-head">hop {i + 1}</div>}
              <FactorBars ledger={l} />
              {l.corroboration.length > 0 && (
                <div className="corr">
                  {l.corroboration.map((c, j) => (
                    <p key={j}>+ also: {c.summary}</p>
                  ))}
                  <p className="corr-note">{corroborationNote(l)}</p>
                </div>
              )}
            </section>
          ))}

          <div className="card-actions">
            {targetUrl !== null && (
              <a className="btn" href={targetUrl} target="_blank" rel="noreferrer">Open profile</a>
            )}
            {championUrl !== null && champion !== undefined && (
              <a className="btn btn-ghost" href={championUrl} target="_blank" rel="noreferrer">
                Ask {champion.name.split(' ')[0]}
              </a>
            )}
          </div>
        </>
      )}
    </aside>
  );
}

/** Only person nodes carry a url; an entity node has no profile to open. */
function urlOf(n: GraphNode | undefined): string | null {
  if (n === undefined || n.type === 'entity') return null;
  return n.url;
}

function ScoreRing({ score, band }: { score: number; band: Lead['band'] }): JSX.Element {
  const colour = BAND_COLOR[band];
  return (
    <div
      className="ring"
      style={{ background: `conic-gradient(${colour} 0turn ${score}turn, rgba(168,150,117,.22) ${score}turn 1turn)` }}
    >
      <i style={{ color: colour }}>{score.toFixed(2).replace(/^0/, '')}</i>
    </div>
  );
}
