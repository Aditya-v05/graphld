import { normalizeEntityName } from './entities.js';

/**
 * The company-side counterpart to `PersonIndex`, for the same reason and against the same
 * failure mode.
 *
 * Two of the five identity-join bugs in this codebase were about ENTITIES rather than people,
 * and both were patched inline at the one call site that happened to reveal them:
 *
 *   - Company stubs were registered under the display name while affiliations resolved from
 *     the url slug, so `flybridge capital partners` never met `flybridge capital`. That hid
 *     Flybridge Capital, Link Ventures and PSG — the three most valuable funds on the list —
 *     and reported them as having no url rather than as a mismatch.
 *   - A page was paired to a candidate by testing whether the candidate's url CONTAINED the
 *     page's slug, which a numeric url can never satisfy. `/company/601679/` does not contain
 *     "northzone", so Northzone and Vestigo Ventures were rejected as "not resolvable as a
 *     fund" — the wrong answer arrived at by the right rule.
 *
 * A company arrives under at least five spellings: an entity id, a display name, a url slug, a
 * numeric url, and a domain. Any call site that picks one of them and compares strings will
 * eventually pick the wrong one, and will report the miss as an absence.
 */

/** The `/company/<segment>` part of a LinkedIn url, whether slug or numeric. */
export function companyUrlSegment(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const m = /\/company\/([^/?#]+)/i.exec(url);
  const raw = m?.[1];
  if (raw === undefined || raw === '') return null;
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export interface EntityIndexStats {
  entities: number;
  keys: number;
  lookups: number;
  hits: number;
  misses: number;
  missedExamples: string[];
}

export class EntityIndex<T> {
  private readonly byKey = new Map<string, T>();
  private entities = 0;
  private lookups = 0;
  private hits = 0;
  private readonly missed: string[] = [];

  /**
   * Register a company under every spelling it can be found by.
   *
   * The numeric url segment is indexed but the DOMAIN is not folded into the name space: two
   * different companies can share a domain (a parent and a subsidiary page), so a domain is
   * registered under its own prefixed key rather than as a bare token.
   */
  add(
    e: { id?: string | null; name?: string | null; linkedinUrl?: string | null; domain?: string | null },
    value: T,
  ): void {
    const keys = new Set<string>();
    if (typeof e.id === 'string' && e.id !== '') keys.add(e.id.toLowerCase());
    if (typeof e.name === 'string' && e.name.trim() !== '') keys.add(`name:${normalizeEntityName(e.name)}`);
    const seg = companyUrlSegment(e.linkedinUrl);
    if (seg !== null) {
      keys.add(`seg:${seg}`);
      // A slug is also a name spelling — "flybridge-capital" is how an affiliation resolved
      // its id when the display name was "Flybridge Capital Partners".
      if (!/^\d+$/.test(seg)) keys.add(`name:${normalizeEntityName(seg.replace(/-/g, ' '))}`);
    }
    if (typeof e.domain === 'string' && e.domain.trim() !== '') keys.add(`domain:${e.domain.trim().toLowerCase()}`);

    let claimed = false;
    for (const k of keys) {
      if (this.byKey.has(k)) continue;
      this.byKey.set(k, value);
      claimed = true;
    }
    if (claimed) this.entities += 1;
  }

  /**
   * Resolve a company from an entity id, a display name, a url (slug or numeric), or a domain.
   *
   * Every miss is counted, which is the half that stops a broken join looking like sparse data.
   */
  find(q: { id?: string | null; name?: string | null; url?: string | null; domain?: string | null }): T | undefined {
    this.lookups += 1;
    const candidates: string[] = [];
    if (typeof q.id === 'string' && q.id !== '') candidates.push(q.id.toLowerCase());
    const seg = companyUrlSegment(q.url);
    if (seg !== null) {
      candidates.push(`seg:${seg}`);
      if (!/^\d+$/.test(seg)) candidates.push(`name:${normalizeEntityName(seg.replace(/-/g, ' '))}`);
    }
    if (typeof q.name === 'string' && q.name.trim() !== '') candidates.push(`name:${normalizeEntityName(q.name)}`);
    if (typeof q.domain === 'string' && q.domain.trim() !== '') candidates.push(`domain:${q.domain.trim().toLowerCase()}`);

    for (const c of candidates) {
      const hit = this.byKey.get(c);
      if (hit !== undefined) { this.hits += 1; return hit; }
    }
    if (this.missed.length < 25) {
      this.missed.push(q.id ?? q.url ?? q.name ?? q.domain ?? '(empty query)');
    }
    return undefined;
  }

  stats(): EntityIndexStats {
    return {
      entities: this.entities,
      keys: this.byKey.size,
      lookups: this.lookups,
      hits: this.hits,
      misses: this.lookups - this.hits,
      missedExamples: [...this.missed],
    };
  }

  report(label: string, expectedHitRate = 0.9): string[] {
    const s = this.stats();
    const rate = s.lookups === 0 ? 1 : s.hits / s.lookups;
    const lines = [
      `${label}: ${s.hits}/${s.lookups} resolved (${(rate * 100).toFixed(1)}%) ` +
        `from ${s.entities} entity/entities under ${s.keys} key(s)`,
    ];
    if (rate < expectedHitRate) {
      lines.push(`  WARNING: hit rate below ${(expectedHitRate * 100).toFixed(0)}% — likely a key mismatch, not missing data`);
      for (const m of s.missedExamples.slice(0, 5)) lines.push(`    unresolved: ${m}`);
    }
    return lines;
  }
}
