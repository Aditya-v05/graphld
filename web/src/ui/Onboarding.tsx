import { useState } from 'react';
import type { GraphldApi, ResolvedCompany } from '../api/client.js';

/**
 * Step one: which company is asking.
 *
 * The resolved match is shown back before anything proceeds. Company resolution is the one
 * step where a wrong answer is both easy and expensive — "Salesforce" once matched a dormant
 * ExactTarget page claiming the same domain — and a wrong roster means every score after it
 * is computed against the wrong people.
 */
export function Onboarding({ api, onResolved, seed }: {
  api: GraphldApi;
  onResolved: (c: ResolvedCompany) => void;
  /** Prefilled from the loaded run, so the flow can be walked without typing. */
  seed?: { name: string; linkedinUrl: string };
}): JSX.Element {
  const [name, setName] = useState(seed?.name ?? '');
  const [url, setUrl] = useState(seed?.linkedinUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [match, setMatch] = useState<ResolvedCompany | null>(null);

  const resolve = (e: React.FormEvent): void => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    api.resolveCompany({ name, linkedinUrl: url })
      .then(setMatch)
      .catch((err: unknown) => setError(String(err)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="screen">
      <div className="panel sheet">
        <h1>Find warm intros into your target accounts</h1>
        <p className="lede">
          graphld indexes your team, then looks for people they already worked with, studied
          with, or were vouched for by. Start with your own company.
        </p>

        <form onSubmit={resolve}>
          <label htmlFor="org-name">Company name</label>
          <input
            id="org-name" value={name} onChange={(e) => setName(e.target.value)}
            placeholder="Blitzy" autoComplete="organization" required
          />

          <label htmlFor="org-url">Company LinkedIn URL</label>
          <input
            id="org-url" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.linkedin.com/company/blitzy" inputMode="url" required
          />

          {error !== null && <p className="warn">{error}</p>}

          <button type="submit" className="btn" disabled={busy}>
            {busy ? 'resolving…' : 'Find this company'}
          </button>
        </form>

        {match !== null && (
          <div className="match" role="status">
            <div className="match-head">Matched</div>
            <div className="match-name">{match.name}</div>
            <a className="match-url" href={match.linkedinUrl} target="_blank" rel="noreferrer">
              {match.linkedinUrl}
            </a>
            <p className="note">
              Check this is you before continuing. Everything after this point is scored
              against this company&rsquo;s roster.
            </p>
            <button type="button" className="btn" onClick={() => onResolved(match)}>
              Yes, that&rsquo;s us
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
