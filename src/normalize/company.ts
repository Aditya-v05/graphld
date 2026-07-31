import type { AliasMap } from '../entities.js';
import { resolveEntityId } from '../entities.js';
import type { Entity } from '../types.js';

/** A LinkedIn company page, reduced to the two fields that drive scoring. */
export interface CompanyDetails {
  /** LinkedIn's `universalName`, i.e. the `/company/<slug>` segment. */
  slug: string | null;
  name: string | null;
  /** Bare registrable domain, lowercased — `brex.com`, not `https://brex.com/`. */
  domain: string | null;
  headcount: number | null;
}

function asString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

/**
 * A LinkedIn `website` value reduced to a bare host.
 *
 * The field is free text a company typed into a form, so it arrives in every
 * shape: `https://brex.com/`, `www.monaco.com`, `http://www.servicenow.com`.
 * Only the host is wanted, lowercased, with a leading `www.` stripped, because
 * that is what Apollo's domain filter and `resolveEntityId` both key on.
 */
export function websiteToDomain(raw: unknown): string | null {
  const s = asString(raw);
  if (s === null) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
  let host: string;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // Reject userinfo. Without this, `mailto:a@b.com` — which has no `//` and so
    // gets the https prefix — parses as user `mailto`, password `a`, host
    // `b.com`, and an email address silently becomes a company domain. Also
    // closes `https://real.com@evil.com`.
    if (u.username !== '' || u.password !== '') return null;
    host = u.hostname;
  } catch {
    return null;
  }

  host = host.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  // A host with no dot is not a registrable domain — reject rather than emit a
  // token that would resolve to a bogus entity id.
  return host.includes('.') && !host.startsWith('.') && !host.endsWith('.') ? host : null;
}

/**
 * Smallest declared band whose upper bound is trusted as a ceiling.
 *
 * The bands are 1-10, 11-50, 51-200, 201-500, 501-1000, 1001-5000, 5001-10000,
 * 10001+. A company picks one at signup and frequently never revisits it, and the
 * two smallest are the ones outgrown fastest and updated least — Huntd declares
 * 2-10 while 18 profiles list it and a roster fetch returned 19 real people. They
 * are also below the segment this tool serves. So the ceiling applies from 51-200
 * upward only.
 */
const TRUSTED_BAND_CEILING = 200;

/**
 * Headcount from a company page, with the declared band applied as a ceiling.
 *
 * The two fields measure different things. `employeeCount` counts *associated
 * members* — profiles that list the company — so it includes people who left and
 * never updated. `employeeCountRange` is the band the company itself selected,
 * describing current staff.
 *
 * Calibrated against 17 companies (scripts/calibrate-headcount.ts), using as
 * reference the cases where Apollo's independent estimate falls inside the
 * declared band. `employeeCount` is usually close — median 1.16x the reference —
 * but occasionally far out: HackerRank reports 2,182 against a declared 201-500
 * that Apollo (360) and Crunchbase (251-500) both corroborate, a 6.1x error.
 *
 * Two hypotheses were tested and rejected before settling here. Correcting by a
 * flat factor fails because the median is 1.16x while the mean is 1.58x — the
 * distribution is one long tail, not a bias. Correcting by company age fails
 * because age does not predict the error: Segment at 30 years is 1.04x while Hex
 * at 7 years is 1.65x, and removing HackerRank leaves 1.28x young against 1.36x
 * old, which is noise.
 *
 * So the band is used to *detect* an outlier rather than to *correct* a bias, and
 * only ever downward. That has a safety property worth stating: the clamped value
 * is the band's upper bound, and the reference sits inside the band, so clamping
 * always moves toward the truth and can never overshoot below it. Measured over
 * the 17: six improved, none worsened, eleven untouched.
 *
 * What it does NOT catch is a wide band. Ramco Systems reports 3,945 inside a
 * declared 1001-5000 against Apollo's 1,800, and Gong 2,706 inside the same band
 * against 1,400. A 2x error hides comfortably inside a 5x-wide band, and nothing
 * here addresses that.
 */
function headcountOf(o: Record<string, unknown>): number | null {
  const n = o['employeeCount'];
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  const count = Math.round(n);

  const range = o['employeeCountRange'];
  if (range === null || typeof range !== 'object') return count;
  const end = (range as Record<string, unknown>)['end'];
  // An open-ended top band (`10001+` arrives as null) constrains nothing.
  if (typeof end !== 'number' || !Number.isFinite(end) || end < TRUSTED_BAND_CEILING) return count;

  return Math.min(count, Math.round(end));
}

export function toCompanyDetails(raw: unknown): CompanyDetails | null {
  if (raw === null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const slug = asString(o['universalName']);
  const name = asString(o['name']);
  if (slug === null && name === null) return null;
  return {
    slug: slug === null ? null : slug.toLowerCase(),
    name,
    domain: websiteToDomain(o['website']),
    headcount: headcountOf(o),
  };
}

/**
 * Company pages → `Entity` records, indexed under **every** id an affiliation
 * might have resolved to.
 *
 * This double registration is the point. A position carrying a domain resolves
 * to `company:domain:brex.com`, while one carrying only a name resolves to
 * `company:name:brex`, and HarvestAPI positions never carry a domain (see
 * docs/provider-shapes.md). Registering the same entity under both ids is what
 * lets a headcount found once apply to affiliations from either provider,
 * instead of the two ids splitting one company and losing the size estimate on
 * one half of it.
 *
 * The returned map is keyed by entity id, so a later company never silently
 * displaces an earlier one under a shared key.
 */
export function companyEntities(raws: unknown[], aliases: AliasMap): Map<string, Entity> {
  const out = new Map<string, Entity>();

  for (const raw of raws) {
    const d = toCompanyDetails(raw);
    if (d === null) continue;

    const ids: string[] = [];
    const label = d.name ?? d.slug ?? '';
    if (d.domain !== null) ids.push(resolveEntityId('company', { name: label, domain: d.domain }, aliases));
    if (d.name !== null) ids.push(resolveEntityId('company', { name: d.name }, aliases));
    // The slug is a third spelling worth covering: a position whose company name
    // differs from the page title ("Brex" vs "brexhq") still lands here.
    if (d.slug !== null) ids.push(resolveEntityId('company', { name: d.slug }, aliases));

    for (const id of ids) {
      if (out.has(id)) continue;
      out.set(id, {
        id,
        kind: 'company',
        name: d.name ?? d.slug ?? id,
        domain: d.domain,
        headcountCurrent: d.headcount,
        parentEntityId: null,
        aliases: [],
      });
    }
  }

  return out;
}
