import type { EdgeLedger } from '@core/web/evidence.js';

/**
 * The multiplier chain, one signed bar per factor off a neutral midline.
 *
 * Rendered from `ledger.rows`, which comes from `Object.entries(edge.factors)` — never from
 * a list of names kept here. A factor added to the scorer must appear in this card without
 * a change in the web layer, for the same reason the band thresholds live in config: two
 * components with two opinions about one thing eventually disagree in public.
 */
export function FactorBars({ ledger }: { ledger: EdgeLedger }): JSX.Element {
  return (
    <div className="ledger">
      <table className="factors">
        <tbody>
          {ledger.rows.map((r) => (
            <tr key={r.key}>
              <th scope="row">{r.key}</th>
              <td>
                <span className="bar" aria-hidden="true">
                  <span
                    className={`bar-fill bar-${r.direction}`}
                    style={{ width: `${(r.magnitude * 50).toFixed(1)}%` }}
                  />
                </span>
              </td>
              <td className="val">{r.value.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="product">
        {ledger.clamped ? (
          <>
            ↓ chain reaches <b>{ledger.product.toFixed(2)}</b>, capped at{' '}
            <b>{ledger.standalone.toFixed(2)}</b>
          </>
        ) : (
          <>↓ product = <b>{ledger.product.toFixed(2)}</b></>
        )}
      </p>

      {ledger.clamped && (
        <p className="note">
          The evidence here is stronger than the scale can express — the ceiling, not a
          weaker match.
        </p>
      )}

      {!ledger.reconciles && !ledger.clamped && (
        <p className="warn">
          These factors do not multiply to the recorded score. The scorer has an entry this
          card does not understand; trust the score, not this breakdown.
        </p>
      )}
    </div>
  );
}
