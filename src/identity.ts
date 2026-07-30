export type MatchTier = 'linkedin_id' | 'slug' | 'name_org' | 'none';

export interface IdentityKey {
  linkedinId: string | null;
  linkedinSlug: string | null;
  name: string;
  primaryOrgId: string | null;
}

/**
 * Matches the `/in/<slug>` portion of a LinkedIn profile URL.
 *
 * The leading `(?:^|[./])` accepts three real shapes: a bare `linkedin.com/...`
 * at the start of the string, a subdomain form where a `.` precedes the host
 * (`www.linkedin.com`, `in.linkedin.com`), and a scheme-prefixed form with no
 * subdomain (`https://linkedin.com/...`), where the preceding character is the
 * `/` of `//`. Requiring one of those three prevents a lookalike host such as
 * `mylinkedin.com` or `notlinkedin.com` from matching.
 *
 * `;` is excluded from the slug so legacy matrix parameters
 * (`/in/jsmith;jsessionid=...`) do not become part of the identity.
 */
const PROFILE_PATH = /(?:^|[./])linkedin\.com\/in\/([^/?#;]+)/i;

/**
 * Reduce any LinkedIn profile URL shape to its `/in/<slug>` component,
 * lowercased. Returns null for company URLs, non-LinkedIn hosts, and empty
 * input. The slug is user-editable, so it is a secondary key only.
 */
export function canonicalSlug(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = PROFILE_PATH.exec(url.trim());
  if (!m || !m[1]) return null;
  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Malformed escape: keep the raw slug rather than dropping the person.
  }
  slug = slug.toLowerCase().replace(/\/+$/, '').trim();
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
