import type {
  Affiliation,
  Derived,
  Entity,
  Function_,
  Person,
  Seniority,
  SourceRef,
} from '../types.js';
import { currentEnd, unknownEndpoint } from '../types.js';
import { resolveEntityId } from '../entities.js';
import { canonicalSlug, personId } from '../identity.js';
import { inferRoles } from './roles.js';
import type { NormalizeOpts } from './harvest.js';

export type { NormalizeOpts };

function asString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : t;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function toObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function toArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Every field path Apollo's `mixed_people/search` response is assumed to use,
 * mirrored from the `contact.*` / `account.*` field projection in
 * `src/providers/apollo.ts` — the only concrete lead before Task 8's live
 * probe. Generous fallbacks throughout so a correction there is a one-property
 * edit to `defaultApolloAccessors`, not a rewrite.
 */
export interface ApolloAccessors {
  /** The array of person records at the root of the response. */
  people(root: Record<string, unknown>): unknown[];

  id(p: Record<string, unknown>): string | null;
  name(p: Record<string, unknown>): string | null;
  title(p: Record<string, unknown>): string | null;
  linkedinUrl(p: Record<string, unknown>): string | null;
  city(p: Record<string, unknown>): string | null;
  state(p: Record<string, unknown>): string | null;
  country(p: Record<string, unknown>): string | null;

  organizationName(p: Record<string, unknown>): string | null;
  organizationDomain(p: Record<string, unknown>): string | null;
  headcount(p: Record<string, unknown>): number | null;

  /** Apollo's own coarse classification — a prior, overridden by title inference. */
  department(p: Record<string, unknown>): string | null;
  seniority(p: Record<string, unknown>): string | null;
}

function accountOf(p: Record<string, unknown>): Record<string, unknown> {
  return toObject(p['organization'] ?? p['account']);
}

export const defaultApolloAccessors: ApolloAccessors = {
  people: (root) => {
    if (Array.isArray(root)) return root;
    return toArray(root['people'] ?? root['contacts']);
  },

  id: (p) => asString(p['id'] ?? p['contact_id']),
  name: (p) =>
    asString(p['name']) ??
    (() => {
      const first = asString(p['first_name'] ?? p['firstName']);
      const last = asString(p['last_name'] ?? p['lastName']);
      const joined = [first, last].filter((s): s is string => s !== null).join(' ').trim();
      return joined === '' ? null : joined;
    })(),
  title: (p) => asString(p['title'] ?? p['headline']),
  linkedinUrl: (p) => asString(p['linkedin_url'] ?? p['linkedinUrl']),
  city: (p) => asString(p['city']),
  state: (p) => asString(p['state']),
  country: (p) => asString(p['country']),

  organizationName: (p) =>
    asString(p['organization_name'] ?? p['organizationName'] ?? accountOf(p)['name']),
  organizationDomain: (p) =>
    asString(
      accountOf(p)['domain'] ??
        accountOf(p)['primary_domain'] ??
        accountOf(p)['website_url'] ??
        p['organization_domain'],
    ),
  headcount: (p) =>
    asNumber(
      accountOf(p)['estimated_num_employees'] ??
        p['estimated_num_employees'] ??
        p['organization_headcount'],
    ),

  department: (p) => {
    const raw = p['departments'] ?? p['department'] ?? p['functions'];
    if (Array.isArray(raw)) return asString(raw[0]);
    return asString(raw);
  },
  seniority: (p) => asString(p['seniority'] ?? p['seniority_level']),
};

/**
 * Apollo's coarse department strings, mapped to graphld's fixed `Function_`
 * taxonomy. Anything unrecognised stays null rather than defaulting to
 * `other`, which would let a genuinely unseen Apollo value silently look like
 * a considered classification.
 */
const APOLLO_DEPARTMENT_MAP: Record<string, Function_> = {
  sales: 'sales',
  marketing: 'marketing',
  engineering: 'engineering',
  information_technology: 'engineering',
  product_management: 'product',
  design: 'design',
  data_science: 'data',
  finance: 'finance',
  accounting: 'finance',
  legal: 'legal',
  operations: 'operations',
  human_resources: 'hr',
  human_resources_and_recruitment: 'hr',
  customer_service: 'support',
  support: 'support',
  executive: 'exec',
  consulting: 'other',
};

/** Apollo's coarse seniority strings, mapped to graphld's fixed `Seniority` ladder. */
const APOLLO_SENIORITY_MAP: Record<string, Seniority> = {
  founder: 'founder',
  owner: 'founder',
  c_suite: 'cxo',
  csuite: 'cxo',
  partner: 'vp',
  head: 'vp',
  vp: 'vp',
  director: 'director',
  manager: 'manager',
  senior: 'senior_ic',
  entry: 'ic',
  individual_contributor: 'ic',
  intern: 'ic',
};

/** Apollo's own classification, as a low-confidence prior — title inference always wins over it. */
const APOLLO_PRIOR_CONFIDENCE = 0.5;

function mapApolloDepartment(raw: string | null): Derived<Function_> | null {
  if (!raw) return null;
  const value = APOLLO_DEPARTMENT_MAP[raw.trim().toLowerCase()];
  return value ? { value, confidence: APOLLO_PRIOR_CONFIDENCE } : null;
}

function mapApolloSeniority(raw: string | null): Derived<Seniority> | null {
  if (!raw) return null;
  const value = APOLLO_SENIORITY_MAP[raw.trim().toLowerCase()];
  return value ? { value, confidence: APOLLO_PRIOR_CONFIDENCE } : null;
}

/**
 * Roster/firmographics normaliser. Apollo reports no dates, so every person
 * gets exactly one affiliation — their current company — with an unknown
 * start: Apollo does not report when someone joined, and inventing a start
 * would manufacture an overlap that was never observed.
 *
 * Title strings across every person are batched into a single `inferRoles`
 * call, same reasoning as `normalizeHarvestProfiles`: one LLM round trip
 * instead of one per person.
 */
export async function normalizeApolloPeople(
  raw: unknown,
  opts: NormalizeOpts,
): Promise<{ people: Person[]; entities: Entity[] }> {
  const acc = defaultApolloAccessors;
  const root = toObject(raw);
  const rawPeople = acc.people(root).map(toObject);

  const roleFacts = await inferRoles(
    rawPeople.map((p) => ({
      roleRaw: acc.title(p) ?? '',
      entityNameRaw: acc.organizationName(p) ?? '',
    })),
    opts.llm,
  );

  const entities = new Map<string, Entity>();
  const people: Person[] = [];

  rawPeople.forEach((p, idx) => {
    const suppliedFields: string[] = [];

    const title = acc.title(p);
    if (title) suppliedFields.push('title');
    const url = acc.linkedinUrl(p);
    if (url) suppliedFields.push('linkedinUrl');
    const orgName = acc.organizationName(p);
    if (orgName) suppliedFields.push('organizationName');
    const domain = acc.organizationDomain(p);
    if (domain) suppliedFields.push('organizationDomain');
    const headcount = acc.headcount(p);
    if (headcount !== null) suppliedFields.push('headcount');

    const city = acc.city(p);
    const state = acc.state(p);
    const country = acc.country(p);
    if (city || state || country) suppliedFields.push('location');
    const location = city || state || country ? { city, region: state, country } : null;

    const slug = canonicalSlug(url);
    const name = acc.name(p) ?? slug ?? 'Unknown';
    if (acc.name(p)) suppliedFields.push('name');

    const facts = roleFacts[idx]!;
    const departmentPrior = mapApolloDepartment(acc.department(p));
    if (departmentPrior) suppliedFields.push('department');
    const seniorityPrior = mapApolloSeniority(acc.seniority(p));
    if (seniorityPrior) suppliedFields.push('seniority');

    // Title-derived facts win on disagreement: the title text is closer to
    // ground truth than Apollo's coarse department/seniority buckets.
    const fn = facts.function ?? departmentPrior;
    const sen = facts.seniority ?? seniorityPrior;

    const affiliations: Affiliation[] = [];
    let entityId: string | null = null;
    if (orgName) {
      entityId = resolveEntityId('company', { name: orgName, domain }, opts.aliases);
      affiliations.push({
        entityId,
        entityKind: 'company',
        entityNameRaw: orgName,
        roleRaw: title ?? '',
        function: fn,
        seniority: sen,
        location,
        sizeEst: null,
        sizeBasis: null,
        artifactKind: null,
        // Apollo reports no start date; a current-and-unknown interval is a
        // roster snapshot, never a dated span to build a bridge edge from.
        interval: { start: unknownEndpoint, end: currentEnd },
      });

      if (!entities.has(entityId)) {
        entities.set(entityId, {
          id: entityId,
          kind: 'company',
          name: orgName,
          domain,
          headcountCurrent: headcount,
          parentEntityId: null,
          aliases: [],
        });
      }
    }

    // Apollo never supplies a genuine LinkedIn numeric id, only a profile
    // URL — using Apollo's own opaque contact id as `linkedinId` would claim
    // a cross-provider identity Apollo never actually gave us.
    const primaryOrgId = entityId;
    const id = personId({ linkedinId: null, linkedinSlug: slug, name, primaryOrgId });

    const sources: SourceRef[] = [{ provider: 'apollo', fields: suppliedFields, fetchedAt: opts.fetchedAt }];

    people.push({
      id,
      linkedinId: null,
      linkedinSlug: slug,
      linkedinUrlRaw: url,
      name,
      side: opts.side,
      sources,
      fetchedAt: opts.fetchedAt,
      possibleDuplicate: null,
      affiliations,
      recommendations: [],
    });
  });

  return { people, entities: [...entities.values()] };
}

/**
 * False for an Apollo-only record: a single affiliation with an unknown start
 * (and, for Apollo, always a current end) carries no dated evidence of a
 * shared past, so it cannot anchor a bridge edge. True once any affiliation
 * has a known endpoint — the mark of real, dated history from a deep source.
 */
export function hasUsableHistory(p: Person): boolean {
  return p.affiliations.some((a) => a.interval.start.kind === 'known' || a.interval.end.kind === 'known');
}
