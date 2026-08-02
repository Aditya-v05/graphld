import { canonicalSlug } from './identity.js';

/**
 * One place that resolves any LinkedIn identifier a provider might hand back to one record.
 *
 * This exists because the same bug appeared FIVE times in a single working session, each time
 * at a different call site that hand-rolled its own matching, and each time producing a
 * confident wrong answer rather than an error:
 *
 *   1. `split('/').pop()` left percent-encoding in place, so `grzegorz-m%c4%85czka-05a89a2`
 *      never matched the decoded `grzegorz-mączka-05a89a2`. 57 targets silently unscored,
 *      every one of them with a non-ASCII name.
 *   2. A renamed vanity url redirects, and the scraper returns the CURRENT slug —
 *      `gautam-vyavaharkar-b0505416` came back as `gautam-vyavaharkar`. 36 more.
 *   3. Company stubs were registered under the display name while affiliations resolved from
 *      the slug, so `flybridge capital partners` never met `flybridge capital`.
 *   4. A numeric company url (`/company/601679/`) can never contain its page's slug, so two
 *      real venture funds were rejected as "not resolvable".
 *   5. Engagement records identify their actor by opaque urn — `ACoAAAKMjY8BiC...` — so slug
 *      matching returned zero hits and looked like "this audience does not engage".
 *
 * The individual bugs are all different. The structural cause is the same twice over: every
 * caller invents its own join, and A MISS IS INDISTINGUISHABLE FROM AN ABSENCE. Nothing ever
 * said "I looked up 4,426 people and found 4,312" — the 114 simply vanished.
 *
 * So this class does two things, and the second matters as much as the first: it accepts every
 * identifier form under one lookup, and it COUNTS its own misses so a caller can assert a hit
 * rate instead of trusting one.
 */

/** Every form of a LinkedIn identifier this index will accept and index under. */
function keysFor(id: {
  linkedinId?: string | null;
  linkedinSlug?: string | null;
  linkedinUrlRaw?: string | null;
}): string[] {
  const out = new Set<string>();
  const add = (k: string | null | undefined): void => {
    if (typeof k === 'string' && k.trim() !== '') out.add(k.trim().toLowerCase());
  };

  // The opaque urn — `ACoAAA...`. Engagement and reaction records carry ONLY this.
  add(id.linkedinId);
  // The vanity slug, and its percent-decoded form, because a provider may hand back either.
  add(id.linkedinSlug);
  if (typeof id.linkedinSlug === 'string') add(decodeSafely(id.linkedinSlug));
  // The url, reduced by the project's own canonicaliser rather than by string surgery.
  if (typeof id.linkedinUrlRaw === 'string') {
    add(canonicalSlug(id.linkedinUrlRaw));
    add(decodeSafely(canonicalSlug(id.linkedinUrlRaw) ?? ''));
  }
  return [...out];
}

/** Percent-decoding that cannot throw on malformed input. */
function decodeSafely(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export interface IndexStats {
  people: number;
  keys: number;
  aliases: number;
  lookups: number;
  hits: number;
  misses: number;
  /** Identifiers that failed to resolve, capped — for naming names in a report. */
  missedExamples: string[];
}

export class PersonIndex<T> {
  private readonly byKey = new Map<string, T>();
  private readonly aliases = new Map<string, string>();
  private people = 0;
  private lookups = 0;
  private hits = 0;
  private readonly missed: string[] = [];

  /**
   * Register a record under every identifier it can be found by.
   *
   * A later registration never overwrites an earlier one on the same key: the first record to
   * claim an identifier keeps it, so a duplicate cannot silently redirect an existing person.
   */
  add(
    id: { linkedinId?: string | null; linkedinSlug?: string | null; linkedinUrlRaw?: string | null },
    value: T,
  ): void {
    let claimed = false;
    for (const k of keysFor(id)) {
      if (this.byKey.has(k)) continue;
      this.byKey.set(k, value);
      claimed = true;
    }
    if (claimed) this.people += 1;
  }

  /**
   * Record that one identifier now resolves to another — a renamed vanity url.
   *
   * `requestedSlugMap` reads these from the provider's own echo of what was asked for, so an
   * alias is a fact rather than a guess.
   */
  addAlias(from: string, to: string): void {
    const f = from.trim().toLowerCase();
    const t = to.trim().toLowerCase();
    if (f === '' || t === '' || f === t) return;
    this.aliases.set(f, t);
    this.aliases.set(decodeSafely(f), t);
  }

  /**
   * Resolve any identifier form: a urn, a slug, a percent-encoded slug, or a full url.
   *
   * Every miss is counted. That is the point — a join that cannot report its own miss rate is
   * how 114 targets went missing without anybody noticing.
   */
  find(identifier: string | null | undefined): T | undefined {
    this.lookups += 1;
    if (typeof identifier !== 'string' || identifier.trim() === '') {
      this.missed.push(String(identifier));
      return undefined;
    }
    const raw = identifier.trim().toLowerCase();
    const candidates = [
      raw,
      decodeSafely(raw),
      canonicalSlug(identifier),
      canonicalSlug(identifier) === null ? null : decodeSafely(canonicalSlug(identifier)!),
    ];
    for (const c of candidates) {
      if (c === null || c === undefined || c === '') continue;
      const direct = this.byKey.get(c);
      if (direct !== undefined) { this.hits += 1; return direct; }
      const via = this.aliases.get(c);
      if (via !== undefined) {
        const aliased = this.byKey.get(via);
        if (aliased !== undefined) { this.hits += 1; return aliased; }
      }
    }
    if (this.missed.length < 25) this.missed.push(identifier);
    return undefined;
  }

  stats(): IndexStats {
    return {
      people: this.people,
      keys: this.byKey.size,
      aliases: this.aliases.size,
      lookups: this.lookups,
      hits: this.hits,
      misses: this.lookups - this.hits,
      missedExamples: [...this.missed],
    };
  }

  /**
   * A one-line report, and a warning when the hit rate is implausibly low.
   *
   * The threshold is not about correctness — some identifiers genuinely have no record. It is
   * about making a BROKEN JOIN look different from a sparse one, which is the whole failure
   * mode this class exists to end.
   */
  report(label: string, expectedHitRate = 0.9): string[] {
    const s = this.stats();
    const rate = s.lookups === 0 ? 1 : s.hits / s.lookups;
    const lines = [
      `${label}: ${s.hits}/${s.lookups} resolved (${(rate * 100).toFixed(1)}%) ` +
        `from ${s.people} record(s) under ${s.keys} key(s), ${s.aliases} alias(es)`,
    ];
    if (rate < expectedHitRate) {
      lines.push(
        `  WARNING: hit rate below ${(expectedHitRate * 100).toFixed(0)}% — a join this thin is ` +
          'usually a key mismatch rather than missing data',
      );
      for (const m of s.missedExamples.slice(0, 5)) lines.push(`    unresolved: ${m}`);
    }
    return lines;
  }
}


/**
 * Do two LinkedIn identifiers name the same person?
 *
 * For the case that is a pairwise COMPARISON rather than a lookup against a collection — a
 * recommendation carries one counterparty slug and is checked against one person, so there is
 * nothing to index. The exposure is identical though: `a !== b` on raw strings fails whenever
 * the two sides spell the identity differently, which is how five joins broke elsewhere. A
 * recommendation written before someone renamed their profile, or carrying a percent-encoded
 * slug, would silently not match — and a recommendation is the strongest single signal in the
 * system, so losing one is expensive.
 */
export function sameLinkedInIdentity(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const forms = (x: string): Set<string> => {
    const out = new Set<string>();
    const raw = x.trim().toLowerCase();
    if (raw === '') return out;
    out.add(raw);
    out.add(decodeSafely(raw));
    const c = canonicalSlug(x);
    if (c !== null) { out.add(c); out.add(decodeSafely(c)); }
    return out;
  };
  const fa = forms(a);
  if (fa.size === 0) return false;
  for (const f of forms(b)) if (fa.has(f)) return true;
  return false;
}
