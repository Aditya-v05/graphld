import type { AliasMap } from '../entities.js';
import { CHILD_SEP, normalizeEntityName, resolveEntityId } from '../entities.js';
import type { Entity, Function_, Person } from '../types.js';

/**
 * LinkedIn's own "Current Function" vocabulary mapped onto our taxonomy.
 *
 * Collected across 20 tech companies (24 values) and checked against seven large
 * non-tech ones, where SAP, Siemens and HSBC came back 0% unmapped.
 *
 * An unmapped value is SAFE rather than silent: `functionSharesFrom` adds every
 * count to the total before consulting this map, so anything unrecognised behaves
 * exactly like `other` — it stays in the denominator and simply gets no share of its
 * own. An earlier version of this comment claimed the opposite, that an unmapped
 * value would vanish from the denominator and inflate the rest. That was wrong about
 * this code, and the property is now pinned by a test.
 *
 * The consequence is a missing signal, not a wrong number. Healthcare is the real
 * gap: `Healthcare Services` is 49% of Kaiser Permanente and 43% of Mayo Clinic, so
 * two clinicians there share no function and fall back to the whole-company
 * denominator. Mapping it to a function would not help — at half the company it
 * discriminates nothing, which is precisely what `other` means here.
 *
 * Notable joins, and why:
 *  - `Information Technology` and `Quality Assurance` join engineering. LinkedIn
 *    splits them out, but for "would these two have worked together" they are the
 *    same building.
 *  - `Business Development` joins sales, which is what it is at this scale.
 *  - `Research` joins data. LinkedIn has no data function at all, so data people
 *    appear under Engineering, IT or Research; this recovers part of that.
 *  - `Accounting` joins finance; `Administrative` and `Program and Project
 *    Management` join operations; `Media and Communication` joins marketing.
 *  - `Consulting`, `Education`, `Community and Social Services`, `Real Estate`,
 *    `Military and Protective Services` and `Entrepreneurship` map to `other`.
 *    They are real people who belong in the denominator but do not correspond to
 *    any function we score on.
 */
const LINKEDIN_FUNCTION_MAP: ReadonlyMap<string, Function_> = new Map([
  ['engineering', 'engineering'],
  ['information technology', 'engineering'],
  ['quality assurance', 'engineering'],
  ['sales', 'sales'],
  ['business development', 'sales'],
  ['marketing', 'marketing'],
  ['media and communication', 'marketing'],
  ['product management', 'product'],
  ['arts and design', 'design'],
  ['finance', 'finance'],
  ['accounting', 'finance'],
  ['legal', 'legal'],
  ['operations', 'operations'],
  ['administrative', 'operations'],
  ['program and project management', 'operations'],
  ['human resources', 'hr'],
  ['research', 'data'],
  ['customer success and support', 'support'],
  ['support', 'support'],
  ['consulting', 'other'],
  ['education', 'other'],
  ['community and social services', 'other'],
  ['real estate', 'other'],
  ['military and protective services', 'other'],
  ['entrepreneurship', 'other'],
  // Procurement is operations. 3,935 people across the non-tech sample.
  ['purchasing', 'operations'],
  // Explicit rather than falling through: 111,148 people across the sample, and at
  // roughly half of a hospital system's workforce it is not a discriminating slice.
  ['healthcare services', 'other'],
]);

/**
 * The company's real function distribution, from the `peopleStats` block on its
 * LinkedIn page — measured, per company, instead of one invented prior.
 *
 * This closes a genuine blind spot: the data was already being fetched and thrown
 * away. Present for 20 of 20 companies tested, and the variance is far too wide for
 * a single prior to stand in for — engineering runs from 15% at Deel to 54% at
 * Layerup, against a hardcoded guess of 35%. Because the guess sat above the median
 * of ~24%, engineering slices were being made too large at most companies, which
 * inflated the denominator and pushed same-function scores down.
 *
 * Shares are normalised over the group's own total rather than over headcount. The
 * counts are associated-member counts and carry the same alumni inflation as
 * `employeeCount`, but a ratio is immune to that as long as inflation is not
 * function-specific.
 *
 * Returns null when the block is absent or empty, and the caller falls back to the
 * configured priors. `other` is deliberately excluded from the result: it is a
 * catch-all whose members belong in the denominator but which is never scored as a
 * shared function.
 */
export function functionSharesFrom(raw: unknown): Partial<Record<Function_, number>> | null {
  if (raw === null || typeof raw !== 'object') return null;
  const stats = (raw as Record<string, unknown>)['peopleStats'];
  if (!Array.isArray(stats)) return null;

  const group = stats.find((g) => {
    const t = (g !== null && typeof g === 'object' ? (g as Record<string, unknown>)['statTitle'] : null);
    return typeof t === 'string' && t.toLowerCase().includes('function');
  });
  if (group === undefined || group === null || typeof group !== 'object') return null;
  const values = (group as Record<string, unknown>)['values'];
  if (!Array.isArray(values)) return null;

  const counts = new Map<Function_, number>();
  let total = 0;
  for (const v of values) {
    if (v === null || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const title = typeof o['title'] === 'string' ? o['title'].trim().toLowerCase() : null;
    const n = typeof o['count'] === 'number' && Number.isFinite(o['count']) ? o['count'] : 0;
    if (title === null || n <= 0) continue;
    total += n;
    const fn = LINKEDIN_FUNCTION_MAP.get(title);
    if (fn === undefined || fn === 'other') continue;
    counts.set(fn, (counts.get(fn) ?? 0) + n);
  }
  if (total <= 0 || counts.size === 0) return null;

  const out: Partial<Record<Function_, number>> = {};
  for (const [fn, n] of counts) out[fn] = n / total;
  return out;
}

/**
 * Industry phrases whose firms invest, and whose staff therefore plausibly sit on
 * several portfolio boards.
 *
 * Matched as SUBSTRINGS, not exact strings. An exact set was tried first and it broke
 * the very case this gate exists for: Samaipata's real label is "venture capital and
 * private equity **principals**", and an exact set built from a sample missed it, so
 * the one fund holding the bridging board member was skipped and the answer regressed
 * from 0.76 to nothing. The sample itself was bad — it came from a guessed slug that
 * resolved to a different company — but the lesson is the matching shape: LinkedIn's
 * taxonomy has variants, and exact membership fails closed on the case that matters.
 *
 * Deliberately narrow all the same. "financial services", "banking" and "insurance" are
 * absent: a bank employs thousands and its staff do not share portfolio boards, so
 * admitting them reinstates the noise this replaces. Verified against the labels that a
 * size-only gate let through — software development, education, business consulting,
 * hospitality, non-profit, technology — none of which contain any phrase below.
 */
const INVESTOR_INDUSTRY_PHRASES: readonly string[] = [
  'venture capital',
  'private equity',
  'investment management',
  'investment banking',
  'capital markets',
  'asset management',
];

/**
 * True for a company that invests, judged by its own LinkedIn industry labels. Used to
 * decide whether expanding its roster could reveal a shared-investor route.
 */
export function isInvestorFirm(d: CompanyDetails | null): boolean {
  if (d === null) return false;
  return d.industries.some((i) => INVESTOR_INDUSTRY_PHRASES.some((phrase) => i.includes(phrase)));
}

/** A LinkedIn company page, reduced to the two fields that drive scoring. */
export interface CompanyDetails {
  /** LinkedIn's `universalName`, i.e. the `/company/<slug>` segment. */
  slug: string | null;
  name: string | null;
  /** LinkedIn's industry labels, lowercased. Used to tell a fund from its portfolio. */
  industries: string[];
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
 * Multi-part public suffixes where the registrable domain is the last THREE labels.
 * Not exhaustive — a full answer needs the public-suffix list — but it covers the
 * forms a company website actually uses, and a miss degrades to keeping one extra
 * label rather than to a wrong domain.
 */
const COMPOUND_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.nz',
  'co.in', 'net.in', 'org.in', 'com.br', 'com.mx', 'com.ar', 'co.jp', 'or.jp',
  'com.sg', 'com.hk', 'com.cn', 'co.za', 'com.tr', 'co.kr', 'com.my', 'co.il',
]);

/**
 * A host reduced to its registrable domain, so a subdomain does not become the
 * company's identity.
 *
 * Verified live: Microsoft's LinkedIn page gives `website: "https://news.microsoft.com"`,
 * their newsroom. That produced `company:domain:news.microsoft.com` as Microsoft's
 * entity id and would have made every Apollo lookup for Microsoft miss, since Apollo
 * keys on the registrable domain. Companies routinely point this field at a
 * newsroom, a careers site or a landing page.
 */
function registrableDomain(host: string): string {
  const labels = host.split('.').filter((l) => l !== '');
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  const keep = COMPOUND_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-keep).join('.');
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
  host = registrableDomain(host);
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
  const industries: string[] = [];
  const rawInds = o['industries'];
  if (Array.isArray(rawInds)) {
    for (const i of rawInds) {
      const n = i !== null && typeof i === 'object' ? (i as Record<string, unknown>)['name'] : i;
      if (typeof n === 'string' && n.trim() !== '') industries.push(n.trim().toLowerCase());
    }
  }

  return {
    slug: slug === null ? null : slug.toLowerCase(),
    name,
    industries,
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

/**
 * Every id spelling of a company mapped onto ONE canonical id.
 *
 * `companyEntities` registers a company under its domain, name and slug ids so a
 * headcount can be found whichever spelling an affiliation used. That fixes size
 * lookup but not MATCHING: two people whose positions carry different spellings of
 * the same employer still resolve to different entity ids and never match.
 *
 * And they do differ, because a large company has several LinkedIn pages. Measured
 * live: Intel appeared as both `Intel` (sized 5,907) and `Intel Corporation`
 * (41,796) in one run, McKinsey as both the real firm and a 756-person page, and
 * Deepak Uppal's profile writes Salesforce as `salesforce.com`, which normalizes to
 * `salesforcecom` rather than `salesforce`. Name normalization cannot help — it
 * already collapses "Intel Corporation" to "intel" — because identity is taken from
 * the slug, and the slugs genuinely differ.
 *
 * The canonical id is the domain-derived one where a domain is known, since a domain
 * identifies a company far more stably than either a page slug or a display name.
 */
export function companyCanonicalIds(raws: unknown[], aliases: AliasMap): Map<string, string> {
  const out = new Map<string, string>();

  for (const raw of raws) {
    const d = toCompanyDetails(raw);
    if (d === null) continue;

    const label = d.name ?? d.slug ?? '';
    const ids: string[] = [];
    if (d.domain !== null) ids.push(resolveEntityId('company', { name: label, domain: d.domain }, aliases));
    if (d.name !== null) ids.push(resolveEntityId('company', { name: d.name }, aliases));
    if (d.slug !== null) ids.push(resolveEntityId('company', { name: d.slug }, aliases));
    if (ids.length === 0) continue;

    // Prefer the domain id; it is the first pushed when a domain exists.
    const canonical = ids[0]!;
    for (const id of ids) {
      // Never remap an id that another company already claimed: two companies
      // sharing a spelling is a collision to leave alone, not to merge blindly.
      if (!out.has(id)) out.set(id, canonical);
    }
  }
  return out;
}

/**
 * Rewrite company entity ids on every affiliation to their canonical form.
 *
 * Child ids are rewritten through their parent, so a function slice or cohort
 * follows its company: `company_function:company:name:intel|engineering` becomes
 * `company_function:company:domain:intel.com|engineering`. Without that the parent
 * would canonicalise while its slices stayed split, which is worse than leaving
 * both alone — the slice is the edge that usually scores highest.
 *
 * Pure: returns copies and never mutates the input.
 */
export function canonicalizeCompanyIds(people: Person[], canonical: Map<string, string>): Person[] {
  if (canonical.size === 0) return people;

  const remap = (entityId: string): string => {
    const direct = canonical.get(entityId);
    if (direct !== undefined) return direct;

    // A child id: `<kind>:<parentId>|<label>`.
    const sep = entityId.indexOf(CHILD_SEP);
    if (sep < 0) return entityId;
    const kindEnd = entityId.indexOf(':');
    if (kindEnd < 0) return entityId;
    const kind = entityId.slice(0, kindEnd);
    const parentId = entityId.slice(kindEnd + 1, sep);
    const label = entityId.slice(sep + CHILD_SEP.length);
    const parentCanonical = canonical.get(parentId);
    return parentCanonical === undefined ? entityId : `${kind}:${parentCanonical}${CHILD_SEP}${label}`;
  };

  return people.map((p) => ({
    ...p,
    affiliations: p.affiliations.map((a) => {
      const next = remap(a.entityId);
      return next === a.entityId ? a : { ...a, entityId: next };
    }),
  }));
}

/**
 * Company page urls harvested from raw POSITIONS, as stub entities.
 *
 * These carry no size and no function shares — only the url an affiliation's company
 * can be fetched at. They exist because graph expansion has to address a company
 * whose roster we do not hold, and the only place that url ever appears is inside the
 * position that named the company.
 *
 * Index time is the one moment it is available for OUR side. Our people are loaded
 * from SQLite at lookup time with their raw profiles long gone, so an url not
 * persisted here is an url that cannot be recovered — which is why the employer of
 * one of our investors was previously just a string.
 *
 * Registered under the NAME id and the SLUG id alike, exactly as `companyEntities` does.
 * That is not belt-and-braces: an affiliation frequently resolves its own id from the
 * company slug rather than its display name, and the two differ. Measured live —
 *
 *   affiliation  company:name:flybridge capital           (slug "flybridge-capital")
 *   name-only    company:name:flybridge capital partners  (name "Flybridge Capital Partners")
 *
 * — so a name-only stub could never be found by the affiliation that needed it. The
 * consequence was silent and expensive: fund expansion looked up its investors' employers
 * by entity id, missed Flybridge Capital, Link Ventures and PSG, and reported them as
 * having no url rather than as a mismatch. Those were the three most valuable funds on the
 * list.
 */
export function companyUrlEntities(raws: unknown[], aliases: AliasMap): Map<string, Entity> {
  const out = new Map<string, Entity>();

  /** The `/company/<slug>/` segment, when it is a slug rather than a numeric id. */
  const slugOf = (url: string): string | null => {
    const m = /\/company\/([^/?#]+)/i.exec(url);
    const raw = m?.[1];
    if (raw === undefined || raw === '') return null;
    // A numeric url (`/company/601679/`) names no company and must not become an alias for
    // one — it would collide across every numerically-addressed company.
    return /^\d+$/.test(raw) ? null : decodeURIComponent(raw).replace(/-/g, ' ');
  };

  const visit = (pos: Record<string, unknown>): void => {
    const url = asString(pos['companyLinkedinUrl']);
    const name = asString(
      pos['companyName'] ?? pos['company'] ?? pos['organizationName'] ?? pos['companyTitle'],
    );
    if (url === null || name === null) return;

    const slug = slugOf(url);
    const ids = [resolveEntityId('company', { name }, aliases)];
    if (slug !== null) ids.push(resolveEntityId('company', { name: slug }, aliases));

    for (const id of ids) {
      // First url wins. A company appears in many histories and they agree; taking the
      // last would make the result depend on profile ordering.
      if (out.has(id)) continue;
      out.set(id, {
        id,
        kind: 'company',
        name,
        domain: null,
        linkedinUrl: url,
        headcountCurrent: null,
        parentEntityId: null,
        aliases: [],
      });
    }
  };

  for (const raw of raws) {
    const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    for (const key of ['experience', 'currentPosition', 'positions'] as const) {
      const list = Array.isArray(o[key]) ? (o[key] as unknown[]) : [];
      for (const e of list) {
        if (e !== null && typeof e === 'object') visit(e as Record<string, unknown>);
      }
    }
  }
  return out;
}

/**
 * Merge stub urls into entities that already exist, without touching anything else.
 *
 * `saveEntities` overwrites a row's whole document, so persisting stubs as their own
 * pass would blank the headcount and function shares that a company page supplied —
 * the two fields that do the actual discriminating in scoring.
 */
export function withCompanyUrls(
  entities: Map<string, Entity>,
  urls: Map<string, Entity>,
): Map<string, Entity> {
  const out = new Map(entities);
  for (const [id, stub] of urls) {
    const existing = out.get(id);
    if (existing === undefined) out.set(id, stub);
    else if ((existing.linkedinUrl ?? null) === null) out.set(id, { ...existing, linkedinUrl: stub.linkedinUrl ?? null });
  }
  return out;
}

/**
 * Which of two pages claiming one domain is the domain's PRIMARY page.
 *
 * A page whose slug matches the domain's label is the parent — `salesforce` for
 * salesforce.com — and beats anything else. Failing that the larger headcount wins, which is
 * a structural fact rather than a heuristic: when several pages share a domain, the others
 * are sub-brands, regional arms or dormant acquisitions, and a part cannot be bigger than
 * its whole.
 */
function winsDomain(candidate: CompanyDetails, incumbent: Entity): boolean {
  const label = (candidate.domain ?? '').split('.')[0] ?? '';
  const slugMatches = (s: string | null): boolean =>
    s !== null && normalizeEntityName(s.replace(/-/g, ' ')) === normalizeEntityName(label);

  if (slugMatches(candidate.slug)) return true;
  const incumbentSlug = incumbent.linkedinUrl === null || incumbent.linkedinUrl === undefined
    ? null
    : /\/company\/([^/?#]+)/i.exec(incumbent.linkedinUrl)?.[1] ?? null;
  if (slugMatches(incumbentSlug)) return false;
  return (candidate.headcount ?? 0) > (incumbent.headcountCurrent ?? 0);
}

export function companyEntities(raws: unknown[], aliases: AliasMap): Map<string, Entity> {
  const out = new Map<string, Entity>();

  for (const raw of raws) {
    const d = toCompanyDetails(raw);
    if (d === null) continue;

    const shares = functionSharesFrom(raw);
    const ids: string[] = [];
    const label = d.name ?? d.slug ?? '';
    const domainId = d.domain === null
      ? null
      : resolveEntityId('company', { name: label, domain: d.domain }, aliases);
    if (domainId !== null) ids.push(domainId);
    if (d.name !== null) ids.push(resolveEntityId('company', { name: d.name }, aliases));
    // The slug is a third spelling worth covering: a position whose company name
    // differs from the page title ("Brex" vs "brexhq") still lands here.
    if (d.slug !== null) ids.push(resolveEntityId('company', { name: d.slug }, aliases));

    for (const id of ids) {
      // First page wins EXCEPT on a contested domain id, where the primary page wins.
      //
      // Several distinct LinkedIn pages can declare the same website, because an acquired
      // sub-brand keeps its own page and inherits the parent's domain. Measured: both
      // `linkedin.com/company/salesforce` (88,719 people) and
      // `linkedin.com/company/exacttarget` (98 people, dormant since the 2013 acquisition)
      // list salesforce.com, so both resolve to `company:domain:salesforce.com` — and the
      // dead 98-person page won on ordering. Salesforce was then scored as a 125-person
      // company, an 8.8x inflation of the size factor, which put four fabricated leads into
      // the top 24 of a live run.
      const existing = out.get(id);
      if (existing !== undefined && !(id === domainId && winsDomain(d, existing))) continue;
      out.set(id, {
        id,
        kind: 'company',
        name: d.name ?? d.slug ?? id,
        domain: d.domain,
        // The page's own canonical url, so an entity resolved from a page is
        // addressable for expansion exactly like one resolved from a position.
        linkedinUrl: d.slug === null ? null : `https://www.linkedin.com/company/${d.slug}/`,
        headcountCurrent: d.headcount,
        industries: d.industries,
        parentEntityId: null,
        aliases: [],
        functionShares: shares,
      });
    }
  }

  return out;
}
