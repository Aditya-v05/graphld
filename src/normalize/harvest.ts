import type {
  Affiliation,
  ArtifactKind,
  Interval,
  Person,
  Recommendation,
  Side,
  SourceRef,
} from '../types.js';
import { currentEnd, unknownEndpoint } from '../types.js';
import { childEntityId, resolveEntityId, type AliasMap } from '../entities.js';
import { canonicalSlug, personId } from '../identity.js';
import { parseEndpoint, parseInterval, parseYearRange } from './dates.js';
import { inferRoles, type RoleFacts } from './roles.js';
import type { LlmClient } from '../providers/llm.js';

/**
 * Shared by every provider normalizer. `aliases` is one alias file keyed by
 * name and consulted by `resolveEntityId` regardless of entity kind — see
 * `src/entities.ts`.
 */
export interface NormalizeOpts {
  side: Side;
  aliases: AliasMap;
  llm: LlmClient;
  fetchedAt: string;
}

/** A size hint for an artifact affiliation: proof of one thing done, not a cohort. */
const ARTIFACT_SIZE_HINT = 3;

/** A raw value "looks like a slug" only if it holds nothing a URL would: no `/`, no `:`. */
const BARE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;

function asString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : t;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function toArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function toObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/**
 * Every field path the HarvestAPI actors are assumed to use, in one place. The
 * real response shape is confirmed by Task 8's live probe; until then this is
 * deliberately generous with fallbacks so a correction there is a one-property
 * edit to `defaultHarvestAccessors`, never a rewrite of the logic below.
 */
export interface HarvestAccessors {
  id(o: Record<string, unknown>): string | null;
  linkedinUrl(o: Record<string, unknown>): string | null;
  /** A bare vanity identifier, when the provider exposes one separately from the URL. */
  publicIdentifier(o: Record<string, unknown>): string | null;
  name(o: Record<string, unknown>): string | null;

  positions(o: Record<string, unknown>): unknown[];
  positionCompany(pos: Record<string, unknown>): string | null;
  positionCompanyDomain(pos: Record<string, unknown>): string | null;
  positionTitle(pos: Record<string, unknown>): string | null;
  positionDescription(pos: Record<string, unknown>): string | null;
  positionStart(pos: Record<string, unknown>): unknown;
  positionEnd(pos: Record<string, unknown>): unknown;

  educations(o: Record<string, unknown>): unknown[];
  educationSchool(ed: Record<string, unknown>): string | null;
  educationDegree(ed: Record<string, unknown>): string | null;
  educationField(ed: Record<string, unknown>): string | null;
  /** One combined string such as "2014 - 2018", parsed with `parseYearRange`. */
  educationPeriod(ed: Record<string, unknown>): unknown;
  educationStart(ed: Record<string, unknown>): unknown;
  educationEnd(ed: Record<string, unknown>): unknown;

  volunteering(o: Record<string, unknown>): unknown[];
  volunteerOrg(v: Record<string, unknown>): string | null;
  volunteerRole(v: Record<string, unknown>): string | null;
  volunteerStart(v: Record<string, unknown>): unknown;
  volunteerEnd(v: Record<string, unknown>): unknown;

  publications(o: Record<string, unknown>): unknown[];
  patents(o: Record<string, unknown>): unknown[];
  projects(o: Record<string, unknown>): unknown[];
  artifactTitle(a: Record<string, unknown>): string | null;
  /** A patent number or other stable identifier, when the artifact has one. */
  artifactIdentifier(a: Record<string, unknown>): string | null;
  artifactDate(a: Record<string, unknown>): unknown;

  recommendationsGiven(o: Record<string, unknown>): unknown[];
  recommendationsReceived(o: Record<string, unknown>): unknown[];
  recommendationCounterpartyUrl(r: Record<string, unknown>): string | null;
  /** The employer the recommendation names, when it names one. */
  recommendationCompany(r: Record<string, unknown>): string | null;
  recommendationText(r: Record<string, unknown>): string | null;
}

export const defaultHarvestAccessors: HarvestAccessors = {
  id: (o) => asString(o['id'] ?? o['profileId'] ?? o['linkedinId'] ?? o['entityUrn']),
  linkedinUrl: (o) => asString(o['linkedinUrl'] ?? o['url'] ?? o['profileUrl'] ?? o['link']),
  publicIdentifier: (o) => asString(o['publicIdentifier'] ?? o['publicId'] ?? o['vanityName']),
  name: (o) =>
    asString(o['fullName'] ?? o['name']) ??
    (() => {
      const first = asString(o['firstName']);
      const last = asString(o['lastName']);
      const joined = [first, last].filter((s): s is string => s !== null).join(' ').trim();
      return joined === '' ? null : joined;
    })(),

  positions: (o) => toArray(o['experience'] ?? o['positions'] ?? o['experiences']),
  positionCompany: (pos) =>
    asString(pos['companyName'] ?? pos['company'] ?? pos['organizationName'] ?? pos['companyTitle']),
  positionCompanyDomain: (pos) =>
    asString(pos['companyDomain'] ?? pos['companyWebsite'] ?? pos['companyUrl']),
  positionTitle: (pos) => asString(pos['title'] ?? pos['position'] ?? pos['role'] ?? pos['positionTitle']),
  positionDescription: (pos) => asString(pos['description'] ?? pos['summary']),
  positionStart: (pos) => pos['startDate'] ?? pos['start'] ?? pos['from'] ?? null,
  positionEnd: (pos) => pos['endDate'] ?? pos['end'] ?? pos['to'] ?? null,

  educations: (o) => toArray(o['education'] ?? o['educations']),
  educationSchool: (ed) => asString(ed['schoolName'] ?? ed['school'] ?? ed['institution'] ?? ed['institutionName']),
  educationDegree: (ed) => asString(ed['degree'] ?? ed['degreeName']),
  educationField: (ed) => asString(ed['fieldOfStudy'] ?? ed['field'] ?? ed['fieldOfStudyName']),
  educationPeriod: (ed) => ed['period'] ?? ed['duration'] ?? ed['dateRange'] ?? null,
  educationStart: (ed) => ed['startDate'] ?? ed['start'] ?? null,
  educationEnd: (ed) => ed['endDate'] ?? ed['end'] ?? null,

  volunteering: (o) => toArray(o['volunteering'] ?? o['volunteerExperience'] ?? o['volunteerExperiences']),
  volunteerOrg: (v) => asString(v['companyName'] ?? v['organization'] ?? v['organizationName']),
  volunteerRole: (v) => asString(v['role'] ?? v['title']),
  volunteerStart: (v) => v['startDate'] ?? v['start'] ?? null,
  volunteerEnd: (v) => v['endDate'] ?? v['end'] ?? null,

  publications: (o) => toArray(o['publications']),
  patents: (o) => toArray(o['patents']),
  projects: (o) => toArray(o['projects']),
  artifactTitle: (a) => asString(a['title'] ?? a['name']),
  artifactIdentifier: (a) => asString(a['patentNumber'] ?? a['number'] ?? a['id']),
  artifactDate: (a) => a['date'] ?? a['issueDate'] ?? a['publicationDate'] ?? null,

  recommendationsGiven: (o) =>
    toArray(o['recommendationsGiven'] ?? toObject(o['recommendations'])['given']),
  recommendationsReceived: (o) =>
    toArray(o['recommendationsReceived'] ?? toObject(o['recommendations'])['received']),
  recommendationCounterpartyUrl: (r) =>
    asString(r['linkedinUrl'] ?? r['profileUrl'] ?? r['recommenderUrl'] ?? r['url']),
  recommendationCompany: (r) => asString(r['company'] ?? r['companyName'] ?? r['organizationName']),
  recommendationText: (r) => asString(r['text'] ?? r['recommendationText'] ?? r['content']),
};

function bareSlug(raw: string | null): string | null {
  if (!raw) return null;
  const t = raw.trim();
  return BARE_SLUG_RE.test(t) ? t.toLowerCase() : null;
}

/** Resolves a person's slug: a canonicalised URL first, a bare identifier second, never a raw URL. */
function resolveSlug(url: string | null, bareCandidate: string | null): string | null {
  return canonicalSlug(url) ?? canonicalSlug(bareCandidate) ?? bareSlug(bareCandidate);
}

interface PositionCtx {
  profileIdx: number;
  pos: Record<string, unknown>;
  companyName: string;
}

function collectPositions(
  profiles: Record<string, unknown>[],
  acc: HarvestAccessors,
): PositionCtx[][] {
  return profiles.map((o, profileIdx) => {
    const positions = toArray(acc.positions(o));
    const withCompany: PositionCtx[] = [];
    for (const raw of positions) {
      const pos = toObject(raw);
      const companyName = acc.positionCompany(pos);
      // A position with no company is not an affiliation to anything; skip it
      // rather than emit a company affiliation with a fabricated name.
      if (!companyName) continue;
      withCompany.push({ profileIdx, pos, companyName });
    }
    return withCompany;
  });
}

function buildRecommendations(
  o: Record<string, unknown>,
  opts: NormalizeOpts,
  acc: HarvestAccessors,
): Recommendation[] {
  const out: Recommendation[] = [];
  const build = (raw: unknown, direction: Recommendation['direction']): void => {
    const r = toObject(raw);
    const slug = canonicalSlug(acc.recommendationCounterpartyUrl(r));
    // No reliable counterparty identity: skip rather than guess one.
    if (!slug) return;
    const companyName = acc.recommendationCompany(r);
    const entityId = companyName ? resolveEntityId('company', { name: companyName }, opts.aliases) : null;
    out.push({
      counterpartySlug: slug,
      direction,
      entityId,
      textPresent: Boolean(acc.recommendationText(r)),
    });
  };
  for (const raw of toArray(acc.recommendationsGiven(o))) build(raw, 'written');
  for (const raw of toArray(acc.recommendationsReceived(o))) build(raw, 'received');
  return out;
}

function eduInterval(ed: Record<string, unknown>, acc: HarvestAccessors): Interval {
  const period = acc.educationPeriod(ed);
  if (period !== null && period !== undefined) {
    const parsed = parseYearRange(period);
    if (parsed.start.kind !== 'unknown' || parsed.end.kind !== 'unknown') return parsed;
  }
  return parseInterval(acc.educationStart(ed), acc.educationEnd(ed));
}

function buildAffiliations(
  o: Record<string, unknown>,
  positions: PositionCtx[],
  facts: RoleFacts[],
  opts: NormalizeOpts,
  acc: HarvestAccessors,
  suppliedFields: string[],
): Affiliation[] {
  const affiliations: Affiliation[] = [];

  positions.forEach(({ pos, companyName }, idx) => {
    const companyId = resolveEntityId(
      'company',
      { name: companyName, domain: acc.positionCompanyDomain(pos) },
      opts.aliases,
    );
    const interval = parseInterval(acc.positionStart(pos), acc.positionEnd(pos));
    const roleRaw = acc.positionTitle(pos) ?? '';
    const roleFacts = facts[idx]!;

    affiliations.push({
      entityId: companyId,
      entityKind: 'company',
      entityNameRaw: companyName,
      roleRaw,
      function: roleFacts.function,
      seniority: roleFacts.seniority,
      location: null,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval,
    });

    if (roleFacts.narrower) {
      const childId = childEntityId(companyId, roleFacts.narrower.kind, roleFacts.narrower.label);
      affiliations.push({
        entityId: childId,
        entityKind: roleFacts.narrower.kind,
        entityNameRaw: roleFacts.narrower.label,
        roleRaw: roleFacts.narrower.label,
        function: roleFacts.function,
        seniority: roleFacts.seniority,
        location: null,
        sizeEst: roleFacts.narrower.sizeHint,
        sizeBasis: roleFacts.narrower.sizeBasis,
        artifactKind: null,
        interval,
      });
    }
  });
  if (positions.length > 0) suppliedFields.push('positions');

  const educations = toArray(acc.educations(o));
  for (const raw of educations) {
    const ed = toObject(raw);
    const school = acc.educationSchool(ed);
    if (!school) continue;
    const schoolId = resolveEntityId('school', { name: school }, opts.aliases);
    const interval = eduInterval(ed, acc);
    const degree = acc.educationDegree(ed);
    const field = acc.educationField(ed);
    const roleRaw = [degree, field].filter((s): s is string => s !== null).join(', ');

    affiliations.push({
      entityId: schoolId,
      entityKind: 'school',
      entityNameRaw: school,
      roleRaw,
      function: null,
      seniority: null,
      location: null,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval,
    });

    if (degree || field) {
      const label = [degree, field].filter((s): s is string => s !== null).join(' ');
      const programId = childEntityId(schoolId, 'program', label);
      affiliations.push({
        entityId: programId,
        entityKind: 'program',
        entityNameRaw: label,
        roleRaw,
        function: null,
        seniority: null,
        location: null,
        sizeEst: null,
        sizeBasis: null,
        artifactKind: null,
        interval,
      });
    }
  }
  if (educations.length > 0) suppliedFields.push('educations');

  const volunteering = toArray(acc.volunteering(o));
  for (const raw of volunteering) {
    const v = toObject(raw);
    const org = acc.volunteerOrg(v);
    if (!org) continue;
    const orgId = resolveEntityId('organization', { name: org }, opts.aliases);
    affiliations.push({
      entityId: orgId,
      entityKind: 'organization',
      entityNameRaw: org,
      roleRaw: acc.volunteerRole(v) ?? '',
      function: null,
      seniority: null,
      location: null,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval: parseInterval(acc.volunteerStart(v), acc.volunteerEnd(v)),
    });
  }
  if (volunteering.length > 0) suppliedFields.push('volunteering');

  const artifactSections: Array<[unknown[], ArtifactKind, string]> = [
    [toArray(acc.publications(o)), 'publication', 'publications'],
    [toArray(acc.patents(o)), 'patent', 'patents'],
    [toArray(acc.projects(o)), 'project', 'projects'],
  ];
  for (const [items, kind, fieldName] of artifactSections) {
    for (const raw of items) {
      const a = toObject(raw);
      const title = acc.artifactTitle(a);
      if (!title) continue;
      const identifier = acc.artifactIdentifier(a);
      const entityId = resolveEntityId('artifact', { name: identifier ?? title }, opts.aliases);
      const at = parseEndpoint(acc.artifactDate(a));
      affiliations.push({
        entityId,
        entityKind: 'artifact',
        entityNameRaw: title,
        roleRaw: title,
        function: null,
        seniority: null,
        location: null,
        sizeEst: ARTIFACT_SIZE_HINT,
        sizeBasis: 'kind_prior',
        artifactKind: kind,
        interval: { start: at, end: at },
      });
    }
    if (items.length > 0) suppliedFields.push(fieldName);
  }

  return affiliations;
}

/**
 * Deep-source normaliser. Harvest is the only provider returning dated
 * history, so it is the only source of bridge edges: every affiliation here
 * carries a real (if sometimes unknown) interval, never a manufactured one.
 *
 * Role strings across every profile are batched into a single `inferRoles`
 * call rather than one per profile, since it batches LLM requests internally
 * and per-profile calls would multiply traffic by the profile count.
 */
export async function normalizeHarvestProfiles(raws: unknown[], opts: NormalizeOpts): Promise<Person[]> {
  const acc = defaultHarvestAccessors;
  const profiles = raws.map(toObject);
  const positionsByProfile = collectPositions(profiles, acc);

  const roleItems = positionsByProfile.flatMap((positions) =>
    positions.map(({ pos, companyName }) => ({
      roleRaw: acc.positionTitle(pos) ?? '',
      entityNameRaw: companyName,
      description: acc.positionDescription(pos),
    })),
  );
  const roleFacts = await inferRoles(roleItems, opts.llm);

  let cursor = 0;
  const people: Person[] = [];

  for (let i = 0; i < profiles.length; i += 1) {
    const o = profiles[i]!;
    const positions = positionsByProfile[i]!;
    const facts = positions.map(() => roleFacts[cursor++]!);

    const suppliedFields: string[] = [];

    const linkedinId = acc.id(o);
    if (linkedinId) suppliedFields.push('id');

    const url = acc.linkedinUrl(o);
    if (url) suppliedFields.push('linkedinUrl');
    const bareCandidate = acc.publicIdentifier(o);
    const slug = resolveSlug(url, bareCandidate);
    if (slug) suppliedFields.push('linkedinSlug');

    const rawName = acc.name(o);
    if (rawName) suppliedFields.push('name');
    const name = rawName ?? slug ?? 'Unknown';

    const affiliations = buildAffiliations(o, positions, facts, opts, acc, suppliedFields);

    const recommendations = buildRecommendations(o, opts, acc);
    if (recommendations.length > 0) suppliedFields.push('recommendations');

    const primaryOrgId = affiliations.find((a) => a.entityKind === 'company')?.entityId ?? null;
    const id = personId({ linkedinId, linkedinSlug: slug, name, primaryOrgId });

    const sources: SourceRef[] = [{ provider: 'harvest', fields: suppliedFields, fetchedAt: opts.fetchedAt }];

    people.push({
      id,
      linkedinId,
      linkedinSlug: slug,
      linkedinUrlRaw: url,
      name,
      side: opts.side,
      sources,
      fetchedAt: opts.fetchedAt,
      possibleDuplicate: null,
      affiliations,
      recommendations,
    });
  }

  return people;
}

/** Convenience wrapper for the common one-profile call site. */
export async function normalizeHarvestProfile(raw: unknown, opts: NormalizeOpts): Promise<Person> {
  const [person] = await normalizeHarvestProfiles([raw], opts);
  return person!;
}
