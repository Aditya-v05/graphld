export type MatchTier = 'linkedin_id' | 'slug' | 'name_org' | 'none';

export interface IdentityKey {
  linkedinId: string | null;
  linkedinSlug: string | null;
  name: string;
  primaryOrgId: string | null;
}

/**
 * Slug path within a LinkedIn profile URL, applied to a parsed pathname only.
 *
 * Case-insensitive: `/IN/jane` is a real shape in hand-entered data.
 * `;` is excluded so legacy matrix parameters (`/in/jsmith;jsessionid=...`) do not
 * become part of the identity.
 *
 * `/mwlite/in/<slug>` is LinkedIn's own mobile-web form and carries the vanity slug
 * verbatim, so it must reduce to the same identity as `/in/<slug>`; returning null
 * for it would split one person into two separately ranked records. The legacy
 * `/pub/<name>/1/2/3` and `/profile/view?id=` forms are deliberately *not* accepted:
 * they do not carry a vanity slug, so any slug emitted for them would be fabricated.
 */
const SLUG_PATH = /^\/(?:mwlite\/)?in\/([^/;]+)/i;

const LINKEDIN_HOST = 'linkedin.com';

/** Only real web URLs name a LinkedIn profile. ftp:, file:, ws:, javascript: do not. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * A scheme, anchored at the start. Testing `raw.includes('://')` instead matches a
 * `://` anywhere — including inside a query parameter echoing another URL — which
 * suppresses the https prefix on a schemeless input and makes it unparseable.
 */
const SCHEME_AT_START = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Whitespace, a control character, or a lone surrogate: junk that a valid URL never
 * contains, in either the raw input or a decoded slug.
 *
 * One class serves both checks so the two can never drift apart — enumerating
 * separators by hand has already failed twice here. `\s` covers every Unicode space,
 * both line separators, NBSP and the BOM. `\p{Cc}` adds the C0 and C1 controls that
 * `\s` omits, which matters in both positions: raw, because WHATWG strips tab, LF and
 * CR from anywhere in the string, so `.../in/jane<LF>https://evil.com` silently
 * collapses into one URL and yields the garbage slug `janehttps:`; and decoded,
 * because the parser leaves `%00` and `%7f` intact in `pathname`, so they survive
 * percent-decoding into the slug itself. `\p{Cs}` does its work on the raw check
 * only — it rejects a lone surrogate rather than letting the parser substitute
 * U+FFFD into somebody's identity. It is unreachable on the decoded slug, because
 * `decodeURIComponent` throws on an encoded lone surrogate and lands in the
 * malformed-escape branch below instead.
 *
 * Deliberately excluded, and please do not "fix" this: `\p{Cf}` format characters
 * (ZWSP, ZWNJ, ZWJ, bidi controls) and `\p{Co}` private use. Two reasons, and the
 * second is the load-bearing one:
 *
 *  1. ZWNJ (U+200C) appears in legitimate Persian and Indic vanity slugs, so
 *     rejecting it drops real people, which is the failure this function exists to
 *     prevent.
 *  2. The tempting alternative — *stripping* these from the decoded slug rather than
 *     rejecting them — inverts the safe direction. Stripping is a normalising
 *     transform, so `/in/jane` and `/in/ja<ZWSP>ne` would both collapse to `jane`,
 *     handing anyone who controls a single CRM row a deliberate collision with a
 *     real profile. Excluding these classes yields splits, which are visible and
 *     recoverable; stripping them yields merges, which fabricate a relationship
 *     between two people and put an invented introduction path in front of a
 *     salesperson.
 *
 * Leading and trailing whitespace is stripped before this runs, so an ordinary CSV
 * artifact such as a trailing CRLF is accepted rather than rejected.
 */
const URL_JUNK = /[\s\p{Cc}\p{Cs}]/u;

/**
 * True for linkedin.com itself, or a subdomain of it whose every label is non-empty.
 *
 * A bare `endsWith('.linkedin.com')` also accepts `.linkedin.com`, `..linkedin.com`
 * and `www..linkedin.com`; a length test rejects the first but still admits the other
 * two, whose empty labels are not DNS names at all.
 */
function isLinkedInHost(host: string): boolean {
  if (host === LINKEDIN_HOST) return true;
  if (!host.endsWith(`.${LINKEDIN_HOST}`)) return false;
  const prefix = host.slice(0, host.length - LINKEDIN_HOST.length - 1);
  return prefix.length > 0 && !prefix.split('.').includes('');
}

/**
 * Reduce any LinkedIn profile URL to its `/in/<slug>` identity, or null.
 *
 * The complete rule, in order. Each clause exists because omitting it produced a
 * real defect: successive attempts at this function fixed the case they were shown
 * and broke another, so the ordering below is the specification, not an
 * implementation detail.
 *
 *  1. non-string or falsy input                     -> null
 *  2. trim first, so ordinary surrounding whitespace
 *     and CSV line endings are harmless
 *  3. empty after trimming                          -> null
 *  4. whitespace, control character or lone surrogate
 *     anywhere in what remains                      -> null
 *  5. scheme: leading `//` -> `https:`; scheme at
 *     start -> as given; otherwise -> `https://`
 *  6. unparseable                                   -> null
 *  7. protocol not http/https                       -> null
 *  8. host, lowercased, one trailing dot stripped:
 *     must be linkedin.com, or a subdomain of it
 *     with every label non-empty                    -> else null
 *  9. pathname must match /in/<slug>, case-insensitively
 * 10. percent-decode keeping the raw value on a
 *     malformed escape; lowercase; trim; reject a
 *     slug that is empty or holds a `/` or any of
 *     the junk in clause 4
 */
export function canonicalSlug(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;

  const raw = url.trim();
  if (raw === '') return null;

  if (URL_JUNK.test(raw)) return null;

  const withScheme = raw.startsWith('//')
    ? `https:${raw}`
    : SCHEME_AT_START.test(raw)
      ? raw
      : `https://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;

  // A root-qualified FQDN ("linkedin.com.") is DNS-equivalent to the bare host.
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!isLinkedInHost(host)) return null;

  const m = SLUG_PATH.exec(parsed.pathname);
  if (!m?.[1]) return null;

  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Malformed escape: keep the raw slug rather than dropping the person.
  }
  slug = slug.toLowerCase().trim();
  if (slug === '' || slug.includes('/') || URL_JUNK.test(slug)) return null;
  return slug;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Stable identity, ordered most to least reliable. Callers that only match at
 * the `nameorg:` tier must cross-link rather than merge — see matchTier.
 *
 * `linkedinSlug` must already be `canonicalSlug` output, not a raw URL. This
 * function takes a slug, so canonicalising here would be a category error; instead
 * it fails loudly on the one mistake that is otherwise silent. A raw URL left in
 * that field yields the id `slug:https://www.linkedin.com/in/jane`, and `matchTier`
 * then compares URLs at the slug tier, so two spellings of one profile become two
 * separately ranked people. A throw at the boundary beats that split downstream.
 */
export function personId(k: IdentityKey): string {
  if (k.linkedinId) return `li:${k.linkedinId}`;
  if (k.linkedinSlug) {
    if (k.linkedinSlug.includes('/') || k.linkedinSlug.includes(':')) {
      throw new Error(
        `linkedinSlug must be canonicalSlug output, not a url: ${k.linkedinSlug}`,
      );
    }
    return `slug:${k.linkedinSlug}`;
  }
  const n = normalizeName(k.name);
  if (n && k.primaryOrgId) return `nameorg:${n}|${k.primaryOrgId}`;
  throw new Error('cannot derive a person id: no linkedin id, slug, or name+org');
}

export function matchTier(a: IdentityKey, b: IdentityKey): MatchTier {
  if (a.linkedinId && b.linkedinId) {
    return a.linkedinId === b.linkedinId ? 'linkedin_id' : 'none';
  }
  if (a.linkedinSlug && b.linkedinSlug && a.linkedinSlug === b.linkedinSlug) {
    return 'slug';
  }
  const an = normalizeName(a.name);
  const bn = normalizeName(b.name);
  if (an && an === bn && a.primaryOrgId && a.primaryOrgId === b.primaryOrgId) {
    return 'name_org';
  }
  return 'none';
}
