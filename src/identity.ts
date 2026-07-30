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
 * Case-insensitive: `/IN/jane` is a real shape that appears in hand-entered data.
 * `;` is excluded so legacy matrix parameters (`/in/jsmith;jsessionid=...`) do not
 * become part of the identity.
 */
const SLUG_PATH = /^\/in\/([^/;]+)/i;

const LINKEDIN_HOST = 'linkedin.com';

/** Only real web URLs name a LinkedIn profile. ftp:, file:, ws: do not. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * The WHATWG URL parser silently strips tab, newline and carriage return from
 * anywhere in the input, so `…/in/jane\nhttps://evil.com` collapses into one URL
 * with pathname `/in/janehttps://evil.com` and yields the garbage slug
 * `janehttps:`. Reject such input outright rather than canonicalising nonsense
 * into a person's identity.
 */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * Reduce any LinkedIn profile URL shape to its `/in/<slug>` component,
 * lowercased. Returns null for company URLs, non-LinkedIn hosts, and empty
 * input. The slug is user-editable, so it is a secondary key only.
 */
export function canonicalSlug(url: string | null | undefined): string | null {
  if (!url) return null;

  // Fail closed on control characters before parsing — see CONTROL_CHARS.
  if (CONTROL_CHARS.test(url)) return null;

  const raw = url.trim();
  if (raw === '') return null;

  // Parse the host rather than pattern-matching a substring. A regex that looks
  // for "linkedin.com/in/<slug>" anywhere in the string also accepts
  // "example.com/linkedin.com/in/jane" and
  // "example.com/track?redirect=https://linkedin.com/in/jane", which would let an
  // attacker-controlled or merely malformed URL become a person's canonical
  // identity and merge two unrelated records.
  const withScheme = raw.startsWith('//')
    ? `https:${raw}`
    : raw.includes('://')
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

  // Exact host, or a locale subdomain such as in./uk./www. Anything else — a
  // lookalike like mylinkedin.com, or linkedin.com.evil.com — is rejected.
  if (host !== LINKEDIN_HOST && !host.endsWith(`.${LINKEDIN_HOST}`)) return null;

  const m = SLUG_PATH.exec(parsed.pathname);
  if (!m?.[1]) return null;

  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Malformed escape: keep the raw slug rather than dropping the person.
  }
  slug = slug.toLowerCase().trim();
  return slug.length > 0 ? slug : null;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Stable identity, ordered most to least reliable. Callers that only match at
 * the `nameorg:` tier must cross-link rather than merge — see matchTier.
 */
export function personId(k: IdentityKey): string {
  if (k.linkedinId) return `li:${k.linkedinId}`;
  if (k.linkedinSlug) return `slug:${k.linkedinSlug}`;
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
