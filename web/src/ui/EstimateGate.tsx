import { useState } from 'react';
import { previewTargetCsv, type CsvPreview } from '@core/web/csv-preview.js';
import type { GraphldApi, ResolvedCompany, RunEstimate } from '../api/client.js';

/**
 * Step two: what this will cost, and — the part that actually changes behaviour — how long.
 *
 * The file is read in the browser to count rows and is never uploaded here. The count is all
 * this screen needs, so `previewTargetCsv` returns integers and column names and nothing
 * else; see that module for why holding 4,426 strangers' records to display a number is the
 * wrong trade.
 *
 * Money is rendered from an opaque `RunEstimate`. The billing model is undecided — metered,
 * bring-your-own-key, or flat with caps — so no per-profile arithmetic happens here.
 */
export function EstimateGate({ api, org, onStart, onBack, seedCount }: {
  api: GraphldApi;
  org: ResolvedCompany;
  onStart: () => void;
  onBack: () => void;
  /**
   * Rows in the list the loaded run used. Offered as a shortcut so the gate can be seen
   * without hunting for a CSV — it produces the same numbers the file would, because it is
   * the same count the run reported.
   */
  seedCount?: number;
}): JSX.Element {
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [estimate, setEstimate] = useState<RunEstimate | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  const take = (file: File): void => {
    setFileName(file.name);
    void file.text().then((text) => {
      const p = previewTargetCsv(text);
      setPreview(p);
      if (p.withLinkedIn > 0) {
        void api.estimateRun({ orgId: org.id, targetCount: p.withLinkedIn }).then(setEstimate);
      }
    });
  };

  const useSeed = (): void => {
    if (seedCount === undefined) return;
    setFileName('the run\u2019s own target list');
    setPreview({
      totalRows: seedCount, withLinkedIn: seedCount,
      linkedInColumn: 'linkedin_url', emailColumns: [], malformed: false,
    });
    void api.estimateRun({ orgId: org.id, targetCount: seedCount }).then(setEstimate);
  };

  const hours = estimate === null ? 0 : estimate.estimatedMinutes / 60;

  return (
    <div className="screen">
      <div className="panel sheet">
        <h1>Who are you trying to reach?</h1>
        <p className="lede">
          A CSV with a LinkedIn URL column. It is read here in your browser to count the
          rows — nothing is uploaded until you start the run.
        </p>

        <label className="drop">
          <input
            type="file" accept=".csv,text/csv"
            onChange={(e) => { const f = e.target.files?.[0]; if (f !== undefined) take(f); }}
          />
          <span>{fileName ?? 'Choose a CSV'}</span>
        </label>

        {preview === null && seedCount !== undefined && (
          <button type="button" className="seed-link" onClick={useSeed}>
            or use the list this run was built from ({seedCount.toLocaleString()} targets)
          </button>
        )}

        {preview !== null && preview.malformed && (
          <p className="warn">
            No LinkedIn URL column found. graphld looks people up by profile URL, so a list
            without one cannot be run.
          </p>
        )}

        {preview !== null && !preview.malformed && (
          <>
            <dl className="figures">
              <div>
                <dt>Targets</dt>
                <dd>{preview.withLinkedIn.toLocaleString()}</dd>
                {preview.withLinkedIn < preview.totalRows && (
                  <small>
                    of {preview.totalRows.toLocaleString()} rows —{' '}
                    {(preview.totalRows - preview.withLinkedIn).toLocaleString()} have no URL
                  </small>
                )}
              </div>
              <div>
                <dt>Time</dt>
                <dd>{hours >= 1 ? `~${hours.toFixed(1)} hours` : `~${estimate?.estimatedMinutes ?? 0} min`}</dd>
                <small>you can close the tab and come back</small>
              </div>
              <div>
                <dt>Budget</dt>
                <dd>
                  {estimate === null ? '—' : `${estimate.currency} ${estimate.amount.toFixed(2)}`}
                </dd>
                <small>{estimate?.note}</small>
              </div>
            </dl>

            {preview.emailColumns.length > 0 && (
              <p className="note privacy">
                This file has {preview.emailColumns.length === 1 ? 'an email column' : 'email columns'} (
                {preview.emailColumns.join(', ')}). graphld never reads email addresses — it
                matches on LinkedIn profiles only, and the column will be ignored.
              </p>
            )}

            <div className="card-actions">
              <button type="button" className="btn btn-ghost" onClick={onBack}>Back</button>
              <button type="button" className="btn" onClick={onStart}>
                Start run
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
