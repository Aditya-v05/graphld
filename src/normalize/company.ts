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
 * Headcount from a company page: LinkedIn's `employeeCount`, unmodified.
 *
 * A clamp to `employeeCountRange` was implemented, calibrated against 17
 * companies, committed, and then **reverted** — because the calibration's
 * reference was invalid and the clamp made the one directly measured case worse.
 *
 * The reference was "Apollo's `estimated_num_employees` falls inside LinkedIn's
 * declared band". Those looked like two independent sources agreeing. They are
 * not: a modelled estimate and a self-declared band can both derive from the same
 * stale public reporting, and for HackerRank they did. Crunchbase's 251-500 agreed
 * too, which felt like a third confirmation and was really the same number a third
 * time.
 *
 * Counting HackerRank's roster directly settled it. Of 900 profiles fetched, 888
 * hold a current HackerRank position by the raw `endDate: Present` test (664 by the
 * stricter reading this normalizer applies, which treats a missing end date as
 * unknown rather than current). The density of current employees stays at 97-100%
 * through all 900 positions and never falls off, so the roster was still supplying
 * current staff when our own cap stopped it — the true figure is a floor above 664,
 * plausibly beyond 900.
 *
 * Against that:
 *
 *   direct count (LinkedIn roster)        >= 664, density flat at the 900 cap
 *   Apollo current-employee records          708   closest of the estimates
 *   LinkedIn employeeCount                  2182   high, but not the 6x it appeared
 *   Apollo estimated_num_employees           360   roughly half
 *   LinkedIn declared band               201-500   stale
 *   Crunchbase band                      251-500   stale
 *
 * The clamp moved HackerRank from 2182 to 500 — from somewhat high to at least
 * 1.8x too LOW, and undersizing inflates every score at that company. The "safety
 * property" claimed for it (the reference sits inside the band, so clamping cannot
 * overshoot) held only if the band was right, and the band was wrong. Its six
 * measured "improvements" across the 17 companies were improvements against a
 * reference that is now known to run low, so they cannot be trusted either.
 *
 * So: no correction is applied. `employeeCount` is the best available figure and
 * there is no validated adjustment for it. Apollo's current-employee record count
 * (`pagination.total_entries` on a domain-filtered people search — verified
 * current-employer-only, 25/25 and 12/12) came within 7% of the direct count and
 * is the most promising alternative, but it under-counts small companies badly
 * (12 against 19 real at Huntd, 5 against 10 at Layerup) and is not wired in.
 */function headcountOf(o: Record<string, unknown>): number | null {
  const n = o['employeeCount'];
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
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
/**
 * Apollo's current-employee count, keyed by bare domain, layered over the
 * LinkedIn-derived entities.
 *
 * `total_entries` on a domain-filtered Apollo people search is the most accurate
 * headcount measured. The search is current-employer-only — verified 25/25 and
 * 12/12 of returned people have the queried domain as their current organisation —
 * so it counts people rather than records. Against a direct count of HackerRank's
 * roster it came within 7%: 708 against at least 664 actually enumerated, where
 * LinkedIn's `employeeCount` said 2,182 and Apollo's own modelled
 * `estimated_num_employees` said 360.
 *
 * `employeeCount` remains the fallback for companies Apollo does not cover. It is
 * deliberately NOT applied as a numeric floor: it is essentially always the larger
 * of the two, because it counts everyone who ever listed the company, so
 * `max(total_entries, employeeCount)` would simply reinstate the inflated figure
 * this exists to replace.
 *
 * The known weakness runs the other way. Apollo under-counts where its coverage is
 * thin, which means small, young or non-US companies: 12 against 19 people actually
 * counted at Huntd, and 5 against 10 at Layerup. Undersizing inflates scores, so
 * this trade is only worth making because the segment the tool serves is companies
 * of 100-1,000 and the enterprises they sell into, where Apollo's coverage is good
 * and alumni inflation is severe.
 */
export function applyApolloCounts(
  entities: Map<string, Entity>,
  countsByDomain: Map<string, number>,
): Map<string, Entity> {
  if (countsByDomain.size === 0) return entities;
  const out = new Map<string, Entity>();
  for (const [id, e] of entities) {
    const count = e.domain === null ? undefined : countsByDomain.get(e.domain);
    out.set(id, count === undefined || count <= 0 ? e : { ...e, headcountCurrent: count });
  }
  return out;
}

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
