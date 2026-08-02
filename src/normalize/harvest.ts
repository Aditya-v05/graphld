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
import {
  childEntityId,
  isPlaceholderEntityName,
  normalizeEntityName,
  resolveEntityId,
  type AliasMap,
} from '../entities.js';
import { canonicalSlug, personId } from '../identity.js';
import { parseLocation } from './location.js';
import { parseEndpoint, parseInterval, parseYearRange } from './dates.js';
import { matchAccelerator, parseBatchLabel } from './accelerator.js';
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
  /** Where the person sat during THIS job — not their current residence. */
  positionLocation(pos: Record<string, unknown>): string | null;
  positionCompanyDomain(pos: Record<string, unknown>): string | null;
  /** LinkedIn's own canonical slug for the employer, e.g. `"gates-foundation"` — more stable than the display name. */
  positionCompanySlug(pos: Record<string, unknown>): string | null;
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
  positionLocation: (pos) => asString(pos['location'] ?? pos['locationName'] ?? pos['geoLocationName']),
  positionCompanyDomain: (pos) =>
    asString(pos['companyDomain'] ?? pos['companyWebsite'] ?? pos['companyUrl']),
  positionCompanySlug: (pos) =>
    asString(pos['companyUniversalName'] ?? pos['companySlug'] ?? pos['universalName']),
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

  // HarvestAPI's field is `receivedRecommendations` — the words the other way
  // round from the name guessed here originally, which silently dropped every
  // recommendation on every profile. Measured before the fix: 391 recommendations
  // across 67 of 120 Brex profiles, all discarded.
  recommendationsGiven: (o) =>
    toArray(o['givenRecommendations'] ?? o['recommendationsGiven'] ?? toObject(o['recommendations'])['given']),
  recommendationsReceived: (o) =>
    toArray(
      o['receivedRecommendations'] ?? o['recommendationsReceived'] ?? toObject(o['recommendations'])['received'],
    ),
  // And the counterparty link is `givenByLink`, so fixing the field name alone
  // would still have produced nothing usable.
  recommendationCounterpartyUrl: (r) =>
    asString(r['givenByLink'] ?? r['linkedinUrl'] ?? r['profileUrl'] ?? r['recommenderUrl'] ?? r['url']),
  recommendationCompany: (r) => asString(r['company'] ?? r['companyName'] ?? r['organizationName']),
  recommendationText: (r) => asString(r['description'] ?? r['text'] ?? r['recommendationText'] ?? r['content']),
};

/**
 * True for the profile-scraper actor's failure envelope: `{ element: null,
 * status: 404, error: 'Profile not found', query, originalQuery, ... }`. The
 * success envelope has no `status` field at all, so a missing `status` must
 * never be read as a failure signal — only a `status` that is present and not
 * `200`, or a present and non-null `error`, counts. Detection is deliberately
 * permissive (either signal is enough) so a differently-shaped failure from
 * the same actor is still caught.
 */
function isHarvestFailure(o: Record<string, unknown>): boolean {
  const hasStatus = Object.prototype.hasOwnProperty.call(o, 'status') && o['status'] !== undefined;
  if (hasStatus && o['status'] !== 200) return true;
  const hasError = Object.prototype.hasOwnProperty.call(o, 'error');
  if (hasError && o['error'] !== null && o['error'] !== undefined) return true;
  return false;
}

/**
 * The probe only ever saw `element: null` on failures, but the field's mere
 * existence implies the actor may wrap a success payload in `element` under
 * some configuration. If it is ever a populated object, normalize that rather
 * than the outer envelope; otherwise fall through to the item itself.
 */
function unwrapElement(o: Record<string, unknown>): Record<string, unknown> {
  const element = o['element'];
  if (element !== null && typeof element === 'object' && !Array.isArray(element)) {
    return element as Record<string, unknown>;
  }
  return o;
}

/**
 * Resolves a position's employer to an entity id, in priority order: a real
 * domain (rare for Harvest, but honored if ever supplied); an alias — whether
 * hand-curated or bridged in from Apollo's domain-derived entities (see
 * `pipeline/entity-bridge.ts`) — keyed on the employer's *display* name, since
 * that is what both the alias file and the bridge key on; and only then
 * LinkedIn's own canonical slug, preferred over hashing the display name
 * because the same employer's display string varies across scraped profiles
 * ("Gates Foundation" vs "Bill & Melinda Gates Foundation") while the slug
 * does not. The alias check happens before the slug fallback specifically so
 * the entity-bridge keeps working: it never registers an alias under a slug.
 */
function resolveCompanyId(
  displayName: string,
  slug: string | null,
  domain: string | null,
  aliases: AliasMap,
): string {
  if (domain) {
    return resolveEntityId('company', { name: displayName, domain }, aliases);
  }

  const aliasHit = aliases[normalizeEntityName(displayName)];
  if (aliasHit && aliasHit.startsWith('company:')) return aliasHit;

  return resolveEntityId('company', { name: slug ?? displayName }, aliases);
}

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
    // A placeholder employer is not an entity: two people who both selected
    // "Self-employed" share nothing, and matching on it presents noise as
    // history. Skipped outright rather than emitted and later filtered.
    if (isPlaceholderEntityName(companyName)) return;

    // Same treatment when the accelerator is listed as an employer, which is how
    // founders usually record it ("Y Combinator — Founder, W21").
    const accel = matchAccelerator(companyName);
    if (accel) {
      const interval = parseInterval(acc.positionStart(pos), acc.positionEnd(pos));
      const roleRaw = acc.positionTitle(pos) ?? '';
      const accelId = resolveEntityId('organization', { name: accel.name }, opts.aliases);
      affiliations.push({
        entityId: accelId,
        entityKind: 'organization',
        entityNameRaw: accel.name,
        roleRaw,
        function: null,
        seniority: null,
        location: null,
        sizeEst: accel.alumniSizeEst,
        sizeBasis: 'kind_prior',
        artifactKind: null,
        interval,
      });
      const batch = parseBatchLabel(companyName, roleRaw, acc.positionDescription(pos));
      if (batch !== null) {
        affiliations.push({
          entityId: childEntityId(accelId, 'accelerator_batch', batch),
          entityKind: 'accelerator_batch',
          entityNameRaw: `${accel.name} ${batch}`,
          roleRaw,
          function: null,
          seniority: null,
          location: null,
          // Set here rather than derived by unitsize: an accelerator has no
          // Entity record with a headcount to inherit from, and a batch size is
          // a property of the programme, not a share of an alumni body.
          sizeEst: accel.batchSizeEst,
          sizeBasis: 'kind_prior',
          artifactKind: null,
          interval,
        });
      }
      return;
    }

    const companyId = resolveCompanyId(
      companyName,
      acc.positionCompanySlug(pos),
      acc.positionCompanyDomain(pos),
      opts.aliases,
    );
    const interval = parseInterval(acc.positionStart(pos), acc.positionEnd(pos));
    const roleRaw = acc.positionTitle(pos) ?? '';
    const roleFacts = facts[idx]!;
    // Where they sat during THIS job, carried onto every affiliation derived from the
    // position — the company, its function slice and any named unit. Putting it only on the
    // company edge would have left the signal unable to fire where it matters: the function
    // slice is the smaller entity and therefore usually the edge that scores.
    const positionLoc = parseLocation(acc.positionLocation(pos));

    affiliations.push({
      entityId: companyId,
      entityKind: 'company',
      entityNameRaw: companyName,
      roleRaw,
      function: roleFacts.function,
      seniority: roleFacts.seniority,
      // Where they SAT during this job. 69.8% of positions carry it (98,780 of 141,540),
      // and unlike the profile-level location it describes the past rather than today.
      location: positionLoc,
      sizeEst: null,
      sizeBasis: null,
      artifactKind: null,
      interval,
    });

    // A shared function at a shared company, when the title names no narrower
    // team. Two engineers at an 1,800-person firm were not two of 1,800 people:
    // they were two of that firm's engineers, which is the denominator the size
    // factor should see. `function` is already inferred for every position, so
    // this is extraction, not new scoring logic — the existing matcher and scorer
    // handle it as they handle any other entity kind.
    //
    // Only when there is no structural unit, and never for `other`. A named team
    // is the more specific claim and supersedes this one; emitting both would
    // enter two corroborating edges for what is a single fact about a single
    // position, which the noisy-OR would then read as independent support.
    if (!roleFacts.narrower && roleFacts.function && roleFacts.function.value !== 'other') {
      const fn = roleFacts.function.value;
      affiliations.push({
        entityId: childEntityId(companyId, 'company_function', fn),
        entityKind: 'company_function',
        entityNameRaw: `${companyName} ${fn}`,
        roleRaw,
        function: roleFacts.function,
        seniority: roleFacts.seniority,
        location: positionLoc,
        // Left null so unitsize derives it as a share of the parent headcount;
        // a share is only meaningful once the company's size is known.
        sizeEst: null,
        sizeBasis: null,
        artifactKind: null,
        interval,
      });
    }

    if (roleFacts.narrower) {
      const childId = childEntityId(companyId, roleFacts.narrower.kind, roleFacts.narrower.label);
      affiliations.push({
        entityId: childId,
        entityKind: roleFacts.narrower.kind,
        // Qualified with the parent company, because this string is what the
        // evidence line renders. A bare label produced "Both at Founding Team",
        // which names no company at all; "Both at Layerup Founding Team" is the
        // fact the reader needs. Identity still comes from `childId`, so this is
        // display only.
        entityNameRaw: `${companyName} ${roleFacts.narrower.label}`,
        roleRaw: roleFacts.narrower.label,
        function: roleFacts.function,
        seniority: roleFacts.seniority,
        location: positionLoc,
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
    const interval = eduInterval(ed, acc);
    const degree = acc.educationDegree(ed);
    const field = acc.educationField(ed);
    const roleRaw = [degree, field].filter((s): s is string => s !== null).join(', ');

    // Accelerators appear here as often as in the experience section, which is
    // how "Y Combinator" was resolving to a `school` and scoring below a shared
    // university. It becomes an `organization` carrying its real (large) alumni
    // size, plus an `accelerator_batch` child when a batch label is present.
    // Sharing the accelerator is near-worthless — YC alumni number in the tens
    // of thousands — while sharing the batch is one of the strongest signals
    // available, so the size does the separating.
    const accel = matchAccelerator(school);
    if (accel) {
      const accelId = resolveEntityId('organization', { name: accel.name }, opts.aliases);
      affiliations.push({
        entityId: accelId,
        entityKind: 'organization',
        entityNameRaw: accel.name,
        roleRaw,
        function: null,
        seniority: null,
        location: null,
        sizeEst: accel.alumniSizeEst,
        sizeBasis: 'kind_prior',
        artifactKind: null,
        interval,
      });

      const batch = parseBatchLabel(school, degree, field);
      if (batch !== null) {
        affiliations.push({
          entityId: childEntityId(accelId, 'accelerator_batch', batch),
          entityKind: 'accelerator_batch',
          entityNameRaw: `${accel.name} ${batch}`,
          roleRaw,
          function: null,
          seniority: null,
          location: null,
          // Set here rather than derived by unitsize: an accelerator has no
          // Entity record with a headcount to inherit from, and a batch size is
          // a property of the programme, not a share of an alumni body.
          sizeEst: accel.batchSizeEst,
          sizeBasis: 'kind_prior',
          artifactKind: null,
          interval,
        });
      }
      continue;
    }

    const schoolId = resolveEntityId('school', { name: school }, opts.aliases);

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
        // Qualified with the school, for the same reason company children are
        // qualified with the company: this string is the evidence line, and a
        // bare label rendered as "Both at Bachelor of Engineering - BE Computer
        // Science", which names no institution and so states no shared fact.
        entityNameRaw: `${school} ${label}`,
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
    if (!org || isPlaceholderEntityName(org)) continue;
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
      // A generic project name is a CATEGORY, not a shared piece of work.
      //
      // An artifact edge is scored as a floor and bypasses the entire multiplier chain — no
      // size, duration or gap discount can touch it — because two people who built something
      // together did so on purpose. That reasoning fails completely when the "something" is
      // called "Portfolio Website", which every developer has one of.
      //
      // Measured: this produced the TOP-RANKED lead of a 4,405-target run at 0.75. Shlok
      // Chaudhari built a React portfolio in Jun 2025; Haramrit Khurana built his own,
      // hosted at haramrit09k.github.io, from Jan 2021. Different years, different
      // descriptions, his own GitHub Pages link. They have never met, and no downstream
      // factor could have argued the score down.
      //
      // Patents and publications are exempt: their titles are specific by nature, and the
      // one real artifact in that run was a patent called "Systems and methods for a
      // community-based e-consultant brokerage". An identifier — a patent number — also
      // exempts, since it names one specific thing.
      if (kind === 'project' && identifier === null && !isSpecificArtifactTitle(title)) continue;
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
 * Project titles that name a CATEGORY of work rather than one piece of it.
 *
 * Every developer has a portfolio site and a capstone project. Matching two people on such a
 * title asserts they collaborated, and an artifact edge cannot be argued down by any other
 * factor, so the assertion stands unchallenged at 0.75.
 *
 * Deliberately a blocklist rather than a length or word-count rule: "Kubestr" is one word and
 * a real shared project, while "Machine Learning Project" is three words and a category. What
 * separates them is whether the title NAMES something.
 */
const GENERIC_ARTIFACT_TITLES: ReadonlySet<string> = new Set([
  'portfolio website', 'portfolio', 'personal website', 'personal portfolio', 'my portfolio',
  'portfolio site', 'resume website', 'personal site', 'my website', 'website',
  'capstone project', 'capstone', 'final year project', 'final project', 'senior project',
  'side project', 'side projects', 'personal project', 'personal projects', 'hobby project',
  'thesis', 'bachelor thesis', 'master thesis', "master's thesis", 'dissertation',
  'machine learning project', 'data science project', 'web development project',
  'todo app', 'to do app', 'chat app', 'weather app', 'calculator', 'blog',
  'e-commerce website', 'ecommerce website', 'landing page', 'various projects',
]);

/** True when a project title names one specific piece of work rather than a category. */
export function isSpecificArtifactTitle(title: string): boolean {
  const t = title.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!]+$/, '');
  if (t === '') return false;
  return !GENERIC_ARTIFACT_TITLES.has(t);
}

/** What `normalizeHarvestProfiles` did with a batch: the people it built, plus what it had to throw away. */
export interface HarvestNormalizeResult {
  people: Person[];
  /** Count of items that were the failure envelope, not a profile. */
  skipped: number;
  /** The `query`/`originalQuery` URL named by each skipped failure item, when one was present. */
  failedQueries: string[];
}

/**
 * Deep-source normaliser. Harvest is the only provider returning dated
 * history, so it is the only source of bridge edges: every affiliation here
 * carries a real (if sometimes unknown) interval, never a manufactured one.
 *
 * The profile-scraper actor returns two envelopes in the same dataset: a bare
 * profile on success, or `{ element: null, status, error, query,
 * originalQuery, ... }` on failure — Apollo-sourced profile URLs are
 * sometimes truncated, and feeding a truncated URL to HarvestAPI is exactly
 * what produces one of these. Failure items carry no identity fields at all,
 * so they are filtered out before any of the accessors below ever see them,
 * and the caller gets a count plus the failed queries back rather than a
 * batch that silently lost a fraction of its people.
 *
 * Role strings across every profile are batched into a single `inferRoles`
 * call rather than one per profile, since it batches LLM requests internally
 * and per-profile calls would multiply traffic by the profile count.
 */
export async function normalizeHarvestProfiles(
  raws: unknown[],
  opts: NormalizeOpts,
): Promise<HarvestNormalizeResult> {
  const acc = defaultHarvestAccessors;

  let skipped = 0;
  const failedQueries: string[] = [];
  const profiles: Record<string, unknown>[] = [];
  for (const raw of raws) {
    const o = toObject(raw);
    if (isHarvestFailure(o)) {
      skipped += 1;
      const query = asString(o['query'] ?? o['originalQuery']);
      if (query) failedQueries.push(query);
      continue;
    }
    profiles.push(unwrapElement(o));
  }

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

  return { people, skipped, failedQueries };
}

/** Convenience wrapper for the common one-profile call site. */
export async function normalizeHarvestProfile(raw: unknown, opts: NormalizeOpts): Promise<Person> {
  const { people } = await normalizeHarvestProfiles([raw], opts);
  return people[0]!;
}


/**
 * What we ASKED for, mapped to what came back.
 *
 * A LinkedIn vanity url can be changed, and the old one redirects to the new one. The
 * scraper follows the redirect and returns the CURRENT slug, so a caller holding the old url
 * cannot tie the record back to the row it came from. Measured on a 4,426-row list: requested
 * `gautam-vyavaharkar-b0505416` came back as `gautam-vyavaharkar`, requested
 * `kenil-paul-aa95282` came back as `kenilpaul`. Those targets were paid for, scraped,
 * normalised, and then silently dropped from every count downstream.
 *
 * The provider echoes the original request in `originalQuery.query`, which makes this exactly
 * recoverable rather than a guess. Keys and values are canonical slugs.
 */
export function requestedSlugMap(raws: unknown[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of raws) {
    if (raw === null || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const oq = o['originalQuery'];
    const requested = oq !== null && typeof oq === 'object'
      ? (oq as Record<string, unknown>)['query']
      : undefined;
    if (typeof requested !== 'string') continue;
    const from = canonicalSlug(requested);
    const to = canonicalSlug(
      typeof o['linkedinUrl'] === 'string' ? o['linkedinUrl']
        : typeof o['publicIdentifier'] === 'string' ? `https://www.linkedin.com/in/${o['publicIdentifier']}` : null,
    );
    if (from === null || to === null || from === to) continue;
    out.set(from, to);
  }
  return out;
}
