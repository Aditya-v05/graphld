import { z } from 'zod';
import {
  FUNCTIONS,
  type Derived,
  type EntityKind,
  type Function_,
  type Seniority,
  type SizeBasis,
} from '../types.js';
import type { LlmClient } from '../providers/llm.js';

/**
 * A role string mined for three independent facts: what the person did
 * (`function`), how senior they were (`seniority`), and — the piece that
 * actually moves `sizeEst` — whether the string implies something narrower
 * than the whole employer (`narrower`).
 *
 * `narrower` is null far more often than not, on purpose. Guessing that a
 * standing team name is a dated cohort asserts a large organisation is a
 * handful of people who all know each other; that is the expensive mistake
 * this module is built to avoid, so `narrower` is only ever populated on
 * explicit textual evidence, never on a hunch.
 */
export interface RoleFacts {
  function: Derived<Function_> | null;
  seniority: Derived<Seniority> | null;
  narrower: {
    kind: EntityKind;
    label: string;
    /** People in the implied cohort/unit, or null when unitsize.ts should estimate it. */
    sizeHint: number | null;
    sizeBasis: SizeBasis;
  } | null;
}

/** Rules first, model for the residue: how many role strings go in one LLM request. */
export const ROLE_BATCH = 25;

// ---------------------------------------------------------------------------
// Seniority and function — deterministic keyword rules.
// ---------------------------------------------------------------------------

/** Ordered highest-signal first: the first match wins, so "Senior Director" reads as director. */
/**
 * Titles where "manager" is part of the job name rather than a statement of rank.
 * A Product Manager, Programme Manager or Account Manager is conventionally an
 * individual contributor, so letting the generic manager rule claim them
 * overstates their tier and skews the seniority-distance factor in scoring.
 * Checked before SENIORITY_RULES; the senior/staff prefix still upgrades them.
 */
const IC_TRACK_MANAGER = /\b(product|program|programme|project|account|community|brand|category|partner|engagement|delivery)\s+manager\b/i;

const SENIORITY_RULES: Array<[RegExp, Seniority]> = [
  [/\b(co-?founder|founder)\b/i, 'founder'],
  [/\b(c[a-z]{1,2}o|chief\s+\w+(?:\s+\w+)?\s+officer|chief\s+of\s+staff)\b/i, 'cxo'],
  [/\b(s?vp|evp|avp|vice\s+president|head\s+of|global\s+head)\b/i, 'vp'],
  [/\b(director|dir\.)\b/i, 'director'],
  [/\b(manager|mgr\.?|supervisor)\b/i, 'manager'],
  [/\b(lead|principal|architect)\b/i, 'lead'],
  [/\b(senior|sr\.?|staff)\b/i, 'senior_ic'],
];

/**
 * Ordered so a more specific function wins over a generic one it overlaps
 * with in vocabulary: "design" before "product" (a Product Designer is
 * design, not product), "data" before "engineering" (a Data Engineer is
 * data, not plain engineering).
 */
const FUNCTION_RULES: Array<[RegExp, Function_]> = [
  [/\b(chief\s+executive|chief\s+operating|chief\s+of\s+staff|ceo|coo)\b/i, 'exec'],
  [/\b(product\s+design|\bux\b|\bui\b|designer|design)\b/i, 'design'],
  [/\b(product\s+(manager|owner|lead)|product)\b/i, 'product'],
  [/\b(data\s+(scientist|analyst|engineer|engineering)|machine\s+learning|\bml\b|analytics)\b/i, 'data'],
  [/\b(software|engineer|engineering|developer|devops|\bsre\b|infrastructure|platform|\bqa\b)\b/i, 'engineering'],
  [/\b(account\s+(executive|manager)|sales|business\s+development|\bbdr\b|\bsdr\b|revenue|quota)\b/i, 'sales'],
  [/\b(marketing|brand|demand\s+gen|growth|content|\bseo\b|communications|\bpr\b)\b/i, 'marketing'],
  [/\b(finance|financial|accounting|controller|treasury|fp&a|audit)\b/i, 'finance'],
  [/\b(legal|counsel|compliance|paralegal)\b/i, 'legal'],
  [/\b(recruit\w*|talent|people\s+ops|human\s+resources|hr)\b/i, 'hr'],
  [/\b(customer\s+(success|support)|support|service\s+desk)\b/i, 'support'],
  [/\b(operations|\bops\b|supply\s+chain|logistics|procurement)\b/i, 'operations'],
];

// ---------------------------------------------------------------------------
// Cohorts — company_cohort, only on an explicit marker.
// ---------------------------------------------------------------------------

export const FOUNDING_TEAM_SIZE_HINT = 10;
export const INTERNSHIP_SIZE_HINT = 40;
export const CLASS_OF_SIZE_HINT = 50;

/**
 * People holding an investor or board seat at one company.
 *
 * A cap table and a board are order-ten people whatever the company's headcount,
 * and they all know the founders and usually each other. That is the whole point of
 * treating this as a narrow cohort rather than as employment: "Investor at Circle"
 * scored against Circle's full headcount is a weak diffuse edge, when in reality it
 * means the person knows Circle's founders personally.
 */
export const INVESTOR_GROUP_SIZE_HINT = 12;

/**
 * Investment, board and advisory roles, which LinkedIn carries as ordinary
 * positions. Measured on real rosters: 136 such positions among 120 Brex roster
 * members, and one person on Layerup's ten-person roster (Sean Dalton) listing
 * investor positions at twelve separate companies — EigenLayer, Perplexity, Circle,
 * Morpho Labs and more.
 *
 * That makes shared-investor connectivity available with no extra provider at all.
 * Crunchbase was evaluated for this and rejected: its actor is roughly 50%
 * reliable, fails outright on large companies, and yields only 15 of Brex's 58
 * investors — and the "person-level partners" it appeared to offer turned out to be
 * an advisors list, not investors.
 *
 * `advisor` is included deliberately. An advisor is not an investor, but the
 * relationship this models is the same: a small named group with direct access to
 * the founders.
 */
const INVESTOR_ROLE_RE =
  /\b(?:pre-?seed|seed|series\s+[a-z]|growth|angel)?\s*investor\b|\bangel\b|\bboard\s+(?:member|observer|director|of\s+directors)\b|\badvisory\s+board\b|\bpartner\b|\bgp\b|\blp\b|\bfund\s+(?:manager|partner)\b|\binvestment\s+(?:manager|director|partner|principal)\b|\bventure\s+(?:capital|partner)\b|\badvisor\b|\badviser\b/i;

/**
 * Titles that contain "partner" while describing a sales or alliances job.
 *
 * `partner` had to be admitted on its own, because it is the single most common
 * venture-capital title — a fund's staff are "Partner at Samaipata", not "General
 * Partner". But it collides with an entire family of go-to-market roles, and calling
 * a Channel Partner Manager an investor would be worse than missing a real one.
 */
/**
 * Titles that contain "partner" or "advisor" while describing PROFESSIONAL SERVICES.
 *
 * A separate problem from `PARTNERSHIP_JOB_RE`, which handles go-to-market roles. This one
 * is about the fact that "Partner" is the standard title at an accountancy or consultancy
 * as much as at a fund, and "Advisor" is an ordinary retail-finance job title.
 *
 * Measured on a real 4,426-row account list of bank and consultancy staff: 286 rows (6.5%)
 * tripped the investor test, essentially all of them wrongly — "Partner, Technology
 * Consulting" and "Partner - Technology Risk" at EY, "Tax Partner", "Audit Partner",
 * "Financial Advisor", "Wealth Advisor", "Client Advisor".
 *
 * The consequence was not a missing signal but a manufactured one. An investor role is
 * filed into an "Investors and Board" cohort sized at 12 people, so two people wrongly
 * tagged at the same employer share a fake 12-person group. A Merrill Lynch seasonal intern
 * and a Financial Solutions Advisor scored 0.92 that way and ranked FIRST in the run.
 *
 * Bare "Partner" is deliberately NOT excluded here. It cannot be resolved from the title —
 * a fund's staff really are just "Partner at Samaipata", which is the case that made
 * investor detection worth building. Disambiguating that needs the employer's industry,
 * which `matchUnit` does not have; `isInvestorFirm` is applied by the expansion gate
 * instead. Only the QUALIFIED forms are settled here, and they cover the bulk.
 */
const PROFESSIONAL_SERVICES_RE =
  /\b(?:tax|audit|assurance|advisory|consulting|actuarial|transaction|deal|risk|legal|insurance|mortgage|wealth|financial|client|technical|solutions|trusted|business|career|academic|student|security|engineering|product|marketing|sales|talent|hr)\s+(?:partner|advisor|adviser)\b|\bpartner\s*[,|/-]?\s*(?:\w+\s+){0,3}(?:consulting|consultancy|advisory|risk|assurance|audit|tax|technology|digital|strategy)\b|\b(?:partner|advisor|adviser)\s+(?:in\s+)?(?:charge\s+of\s+)?(?:tax|audit|assurance|consulting|advisory|risk)\b/i;

const PARTNERSHIP_JOB_RE =
  /\bpartner(?:ship)?s?\s+(?:manager|lead|director|marketing|sales|success|operations|development|enablement|specialist|account)\b|\b(?:channel|alliance|alliances|strategic|technology|solution|solutions|referral|reseller|integration|ecosystem)\s+partner/i;

/**
 * True for a position that is an investment or governance relationship rather than
 * employment. Exported so the seniority inference can decline to call an investor
 * an individual contributor.
 */
export function isInvestorRole(roleRaw: string): boolean {
  // Both guards, and for the same reason in both directions: this function decides
  // expansion (whose employer is worth a roster fetch) as well as cohort membership, and a
  // consultancy partner tagged as an investor sends us fetching EY's roster as if it were
  // a fund.
  if (PARTNERSHIP_JOB_RE.test(roleRaw)) return false;
  if (PROFESSIONAL_SERVICES_RE.test(roleRaw)) return false;
  return INVESTOR_ROLE_RE.test(roleRaw);
}
export const ROTATIONAL_PROGRAM_SIZE_HINT = 40;

const FOUNDING_TEAM_RE = /\bfounding\s+(?:engineer|member)\b|\bemployee\s*#\s*\d+\b|\bfirst\s+\d+\s+employees\b/i;
const INTERN_RE = /\b(intern(?:ship)?|co-?op)\b/i;
const CLASS_OF_RE = /\bclass\s+of\s+(\d{4})\b/i;

/** Named rotational/graduate programmes, matched to a canonical display label. */
const ROTATIONAL_LABELS: Array<[RegExp, string]> = [
  [/\bapm\b/i, 'APM'],
  [/\brpm\b/i, 'RPM'],
  [/\banalyst\s+program\b/i, 'Analyst Program'],
  [/\bgraduate\s+scheme\b/i, 'Graduate Scheme'],
  [/\bgraduate\s+program\b/i, 'Graduate Program'],
  [/\brotational(?:\s+program)?\b/i, 'Rotational Program'],
  [/\bassociate\s+program\b/i, 'Associate Program'],
  [/\bmanagement\s+trainee\b/i, 'Management Trainee'],
  [/\bleadership\s+development\s+program\b/i, 'Leadership Development Program'],
];

const YEAR_RE = /\b(19|20)\d{2}\b/;

function extractYear(s: string): number | null {
  const m = YEAR_RE.exec(s);
  return m ? Number(m[0]) : null;
}

type Narrower = NonNullable<RoleFacts['narrower']>;

function matchCohort(roleRaw: string): Narrower | null {
  // Checked before the founding-team rule, because "Founding Investor" and
  // "Founding Advisor" are investment relationships rather than founding team.
  if (INVESTOR_ROLE_RE.test(roleRaw) && !PROFESSIONAL_SERVICES_RE.test(roleRaw)) {
    return {
      kind: 'company_cohort',
      label: 'Investors and Board',
      sizeHint: INVESTOR_GROUP_SIZE_HINT,
      sizeBasis: 'title_cohort',
    };
  }

  if (FOUNDING_TEAM_RE.test(roleRaw)) {
    return { kind: 'company_cohort', label: 'Founding Team', sizeHint: FOUNDING_TEAM_SIZE_HINT, sizeBasis: 'title_cohort' };
  }

  if (INTERN_RE.test(roleRaw)) {
    const year = extractYear(roleRaw);
    const label = year ? `Internship ${year}` : 'Internship';
    return { kind: 'company_cohort', label, sizeHint: INTERNSHIP_SIZE_HINT, sizeBasis: 'title_cohort' };
  }

  const classOf = CLASS_OF_RE.exec(roleRaw);
  if (classOf) {
    return { kind: 'company_cohort', label: `Class of ${classOf[1]}`, sizeHint: CLASS_OF_SIZE_HINT, sizeBasis: 'title_cohort' };
  }

  for (const [re, base] of ROTATIONAL_LABELS) {
    if (re.test(roleRaw)) {
      const year = extractYear(roleRaw);
      const label = year ? `${base} ${year}` : base;
      return { kind: 'company_cohort', label, sizeHint: ROTATIONAL_PROGRAM_SIZE_HINT, sizeBasis: 'title_cohort' };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Units — company_unit, for structural tails that are not a cohort marker
// and not a location.
// ---------------------------------------------------------------------------

/** Exact (case-insensitive) segment matches. Common cities, regions, countries, plus remote/hybrid. */
const LOCATION_SET = new Set<string>([
  // cities
  'mumbai', 'bengaluru', 'bangalore', 'delhi', 'pune', 'chennai', 'hyderabad',
  'london', 'new york', 'nyc', 'sf', 'san francisco', 'singapore', 'dubai',
  'berlin', 'paris', 'tokyo', 'sydney', 'toronto', 'austin', 'seattle',
  'boston', 'chicago', 'amsterdam', 'dublin', 'los angeles',
  // Countries and regions matter far more than cities here, and unlike cities
  // they are a closed set worth covering properly.
  //
  // An unrecognised *city* falling through to `company_unit` is tolerable, even
  // useful: two people sharing "…|krakow" at one employer really were in the same
  // office, and same-office co-location is genuine narrowing at a large company.
  //
  // An unrecognised *country or region* falling through is not. "India" at a
  // 50,000-person employer would become a unit capped at ~120 people while
  // actually covering thousands, inflating an edge between two strangers. So this
  // list errs toward completeness on countries and regions specifically.
  'india', 'uk', 'usa', 'us', 'u.s.', 'u.s.a.', 'united states', 'united kingdom',
  'england', 'scotland', 'wales', 'canada', 'mexico', 'brazil', 'argentina',
  'chile', 'colombia', 'peru',
  'germany', 'france', 'spain', 'portugal', 'italy', 'netherlands', 'belgium',
  'switzerland', 'austria', 'sweden', 'norway', 'denmark', 'finland', 'iceland',
  'ireland', 'poland', 'czechia', 'czech republic', 'hungary', 'romania',
  'greece', 'turkey', 'ukraine', 'russia', 'estonia', 'latvia', 'lithuania',
  'china', 'japan', 'south korea', 'korea', 'taiwan', 'hong kong', 'vietnam',
  'thailand', 'malaysia', 'indonesia', 'philippines', 'pakistan', 'bangladesh',
  'sri lanka', 'nepal',
  'australia', 'new zealand',
  'israel', 'uae', 'united arab emirates', 'saudi arabia', 'qatar', 'kuwait',
  'egypt', 'south africa', 'nigeria', 'kenya', 'ghana', 'morocco',
  // multi-country regions
  'emea', 'apac', 'apj', 'latam', 'anz', 'na', 'north america', 'south america',
  'latin america', 'europe', 'asia', 'asia pacific', 'middle east', 'africa',
  'mena', 'dach', 'benelux', 'nordics', 'iberia', 'global', 'worldwide',
  'international',
  // work arrangement
  'remote', 'hybrid', 'on-site', 'onsite', 'work from home', 'wfh',
]);

function isLocationSegment(segment: string): boolean {
  return LOCATION_SET.has(segment.trim().toLowerCase());
}

/** True only when every non-blank comma-separated segment is a known location. */
function isLocationOnly(tail: string): boolean {
  const segments = tail.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (segments.length === 0) return false;
  return segments.every(isLocationSegment);
}

/** Drops location segments from a mixed tail, keeping whatever structural content remains. */
function stripLocationSegments(tail: string): string {
  const segments = tail.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  return segments.filter((s) => !isLocationSegment(s)).join(', ');
}

const unclassifiedTails = new Set<string>();

/** A comma or parenthetical tail seen but resolved to neither a unit nor a location. */
function recordUnclassifiedTail(roleRaw: string): void {
  unclassifiedTails.add(roleRaw);
}

/**
 * Every comma/parenthetical tail the rules saw but could not classify as a
 * unit or a location — e.g. an empty parenthetical or a trailing comma with
 * nothing after it. Review these after a real index run to see what the
 * conservative stance is costing us and to grow the pattern tables above.
 */
export function drainUnclassifiedTails(): string[] {
  const out = [...unclassifiedTails];
  unclassifiedTails.clear();
  return out;
}

/**
 * Words that make a phrase a JOB rather than a team.
 *
 * A comma or parenthetical tail is usually a team — "Engineering Manager, Payments"
 * — but not always. Nick Voll's Oracle title yielded the tail "Strategic
 * Partnerships Lead", which the rules turned into a company_unit: an organisational
 * unit that does not exist, invented from a continuation of his job title. A tail
 * naming a rank is describing the person, not a group of them.
 */
const ROLE_NOUN =
  /\b(lead|manager|mgr|director|head|chief|officer|president|vp|svp|evp|avp|engineer|developer|architect|analyst|scientist|specialist|consultant|associate|assistant|coordinator|administrator|executive|representative|rep|advisor|adviser|designer|researcher|technician|intern|trainee|apprentice|founder|partner|owner|principal|supervisor|strategist|recruiter|accountant|controller|counsel|nurse|physician|doctor|professor|teacher|writer|editor|producer|ambassador|evangelist|advocate|generalist|operator|planner|buyer|auditor|treasurer|actuary|paralegal)\b/i;

/**
 * True for a phrase that names a job rather than a group. Used to reject a tail
 * before it becomes a unit, and to decide whether a whole bare title is naming a
 * team.
 */
function namesAJob(phrase: string): boolean {
  return ROLE_NOUN.test(phrase);
}

function matchesAnyFunctionRule(phrase: string): boolean {
  return FUNCTION_RULES.some(([re]) => re.test(phrase));
}

/**
 * Single words that are a job GRADE or a whole function, never a team name.
 *
 * "Manager, Projects" is a standard Cognizant job grade held by thousands of people, and it
 * was being read as a named team called "Projects" — then sized by the kind prior at ~120
 * people, out of a company of 121,054. That fabricated a 120-person shared team and scored
 * 0.72, third in a real run.
 *
 * Function names are here for a different reason: a `company_function` entity already covers
 * "Engineering", so also minting a `company_unit` called "Engineering" double-counts one
 * relationship as two pieces of independent evidence.
 *
 * Only single-word labels are checked. Real teams are specific and multi-word — "Core
 * Banking Technology", "Global Markets", "Technology Consulting" — and those still pass.
 */
const GENERIC_UNIT_LABELS = new Set([
  'projects', 'project', 'programs', 'program', 'delivery', 'services', 'service',
  'operations', 'technology', 'engineering', 'product', 'sales', 'marketing', 'finance',
  'legal', 'design', 'research', 'development', 'support', 'strategy', 'consulting',
  'audit', 'risk', 'compliance', 'quality', 'administration', 'business', 'corporate',
  'general', 'staff', 'resources', 'systems', 'solutions', 'data', 'digital', 'cloud',
  'security', 'infrastructure', 'platform', 'analytics', 'accounting', 'hr', 'it',
]);

/** A unit label worth minting an entity for: not a bare grade word or function name. */
export function isSpecificUnitLabel(label: string): boolean {
  const t = label.trim().toLowerCase();
  if (t === '') return false;
  if (!t.includes(' ') && GENERIC_UNIT_LABELS.has(t)) return false;
  return true;
}

export function matchUnit(roleRaw: string): Narrower | null {
  const candidates: string[] = [];

  const paren = /\(([^)]*)\)/.exec(roleRaw);
  if (paren) candidates.push(paren[1]!);

  const commaIdx = roleRaw.indexOf(',');
  if (commaIdx >= 0) {
    // Strip any parenthetical embedded in the comma tail; it was already
    // considered as its own candidate above.
    candidates.push(roleRaw.slice(commaIdx + 1).replace(/\([^)]*\)/g, ''));
  }

  for (const raw of candidates) {
    const cleaned = raw.trim();
    if (!cleaned) {
      recordUnclassifiedTail(roleRaw);
      continue;
    }
    if (isLocationOnly(cleaned)) continue; // confidently a location: not narrower, not logged.

    const label = stripLocationSegments(cleaned);
    if (label) {
      // A tail naming a rank is a continuation of the job title, not a team. Nick
      // Voll's "Strategic Partnerships Lead" became a unit that does not exist.
      if (namesAJob(label)) {
        recordUnclassifiedTail(roleRaw);
        continue;
      }
      // A bare grade word or function name is not a team. "Manager, Projects" was minting a
      // 120-person unit called "Projects" out of a 121,054-person company.
      if (!isSpecificUnitLabel(label)) {
        recordUnclassifiedTail(roleRaw);
        continue;
      }
      return { kind: 'company_unit', label, sizeHint: null, sizeBasis: 'kind_prior' };
    }
    // Non-empty tail that fully evaporated after filtering — shouldn't
    // happen given isLocationOnly above, but stay conservative rather than
    // assert a unit with an empty label.
    recordUnclassifiedTail(roleRaw);
  }

  // No comma and no parenthetical, and the whole title names neither a rank nor a
  // recognised function — so it is naming something else, and at a company that
  // something is a team or a discipline. Anya Singh's SpaceX title is literally
  // "Automation and Controls", which produced no unit at all: her team was invisible,
  // at a 20,508-person employer where the team is the only discriminating signal.
  //
  // Both guards are load-bearing. Requiring no rank keeps "Software Engineer" and
  // "Founder" out. Requiring no function-rule match keeps a bare "Sales" or
  // "Marketing" out, which would otherwise become a unit capped at
  // NAMED_UNIT_CEILING instead of a function slice sized as a share of the company —
  // and at a large employer that cap would understate the group by an order of
  // magnitude, which inflates the score.
  const whole = roleRaw.trim();
  if (
    whole !== '' &&
    !whole.includes(',') &&
    !whole.includes('(') &&
    !namesAJob(whole) &&
    !matchesAnyFunctionRule(whole) &&
    !isLocationOnly(whole) &&
    isSpecificUnitLabel(whole)
  ) {
    return { kind: 'company_unit', label: whole, sizeHint: null, sizeBasis: 'kind_prior' };
  }

  return null;
}

function extractNarrower(roleRaw: string): Narrower | null {
  return matchCohort(roleRaw) ?? matchUnit(roleRaw);
}

// ---------------------------------------------------------------------------
// Public rule entry point.
// ---------------------------------------------------------------------------

/** Deterministic, pure, free. Returns nulls rather than guesses when unsure. */
export function ruleInferRole(roleRaw: string): RoleFacts {
  const t = roleRaw.trim();

  let seniority: Derived<Seniority> | null = null;
  for (const [re, value] of SENIORITY_RULES) {
    if (re.test(t)) { seniority = { value, confidence: 0.92 }; break; }
  }

  // The IC-track exception corrects the generic manager rule and nothing else, so
  // it applies only when that rule is what matched. Running it earlier would let
  // "VP, Product Manager" or "Director of Product Management" be demoted to IC.
  if (seniority?.value === 'manager' && IC_TRACK_MANAGER.test(t)) {
    seniority = /\b(senior|sr\.?|staff|principal|lead)\b/i.test(t)
      ? { value: 'senior_ic', confidence: 0.88 }
      : { value: 'ic', confidence: 0.88 };
  }

  let fn: Derived<Function_> | null = null;
  for (const [re, value] of FUNCTION_RULES) {
    if (re.test(t)) { fn = { value, confidence: 0.9 }; break; }
  }

  // A recognised function with no seniority marker at all is an individual
  // contributor — EXCEPT for an investment or governance role, which has no
  // employment rank at all. Calling a seed investor an IC was actively harmful:
  // the seniority-distance factor then discounted every edge from them to a
  // founder or executive, which is precisely the relationship an investor has.
  // Left null so the scorer treats the tier as unknown rather than as junior.
  if (!seniority && fn && !isInvestorRole(t)) seniority = { value: 'ic', confidence: 0.75 };

  const narrower = extractNarrower(t);

  return { function: fn, seniority, narrower };
}

// ---------------------------------------------------------------------------
// LLM fallback for whatever the rules could not classify.
// ---------------------------------------------------------------------------

const SYSTEM = `You classify job-role strings into a fixed taxonomy.

function: one of ${FUNCTIONS.join(', ')}
seniority: one of ic, senior_ic, lead, manager, director, vp, cxo, founder
cohortLabel: the name of a dated hiring cohort or rotational programme the
role string explicitly names (e.g. "APM 2018", "Founding Team"), or null.
A standing team, department, or division is NOT a cohort — return null for
those; do not guess narrower structure that isn't explicitly named.

Rules:
- Return one result per input index. Omit an index entirely if you cannot
  classify anything for it. Never guess.
- Do not report a headcount or size for any entry — none is accepted.
- confidence is your own certainty in [0,1], applied to every field you fill in.
- Output only what the schema allows.`;

const ResultSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      function: z.string().nullable(),
      seniority: z.string().nullable(),
      cohortLabel: z.string().nullable(),
      confidence: z.number().min(0).max(1),
    }),
  ),
});

const JSON_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          function: { type: ['string', 'null'] },
          seniority: { type: ['string', 'null'] },
          cohortLabel: { type: ['string', 'null'] },
          confidence: { type: 'number' },
        },
        required: ['index', 'function', 'seniority', 'cohortLabel', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

const VALID_FUNCTION = new Set<string>(FUNCTIONS);
const VALID_SENIORITY = new Set<string>(['ic', 'senior_ic', 'lead', 'manager', 'director', 'vp', 'cxo', 'founder']);

/**
 * Rules first, model only for the residue: entries where the rules could not
 * pin down a `function` or a `seniority`. Order is preserved, batches are
 * `ROLE_BATCH` entries, and anything the model declines to classify — or
 * proposes outside the fixed taxonomy — stays null rather than being
 * invented. The model may add a `function`, a `seniority`, or a cohort
 * label; it is never asked for and cannot supply a size, because an
 * unverifiable headcount guess is exactly what must not drive `sizeEst`.
 */
export async function inferRoles(
  items: Array<{ roleRaw: string; entityNameRaw: string; description?: string | null }>,
  llm: LlmClient,
): Promise<RoleFacts[]> {
  if (items.length === 0) return [];

  const out: RoleFacts[] = items.map((i) => ruleInferRole(i.roleRaw));

  const gaps: number[] = [];
  out.forEach((f, i) => { if (!f.function || !f.seniority) gaps.push(i); });
  if (gaps.length === 0) return out;

  // Batches are independent, so they go out together rather than one after the
  // next. This is pure latency: a 120-person roster carries ~350 role strings,
  // which is a dozen-plus sequential round trips, each several seconds. The
  // deployment allows 1,000 requests/min, so a dozen concurrent calls is well
  // inside budget. Results are applied in batch order afterwards, so the merge
  // stays deterministic regardless of which response lands first.
  const batches: number[][] = [];
  for (let start = 0; start < gaps.length; start += ROLE_BATCH) {
    batches.push(gaps.slice(start, start + ROLE_BATCH));
  }

  const responses = await Promise.all(
    batches.map((batch) => {
      const user = batch
        .map((gi, local) => {
          const it = items[gi]!;
          const desc = it.description ? ` | context: ${it.description.slice(0, 200)}` : '';
          return `${local}. role: ${it.roleRaw} | entity: ${it.entityNameRaw}${desc}`;
        })
        .join('\n');

      return llm.structured({
        system: SYSTEM,
        user,
        schemaName: 'RoleFactsBatch',
        schema: JSON_SCHEMA,
        validate: (v) => ResultSchema.parse(v),
      });
    }),
  );

  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b]!;
    const parsed = responses[b]!;

    for (const r of parsed.results) {
      const gi = batch[r.index];
      if (gi === undefined) continue;
      const target = out[gi]!;

      if (!target.function && r.function && VALID_FUNCTION.has(r.function)) {
        target.function = { value: r.function as Function_, confidence: r.confidence };
      }
      // An investment or governance role has no employment rank, and the rules
      // deliberately left `seniority` null to say so. That null is a gap by the
      // definition above, so the model gets asked and cheerfully answers "ic" —
      // reinstating exactly the mis-inference the rule exists to prevent, and
      // discounting every edge from an investor to a founder. The rule wins.
      if (
        !target.seniority &&
        r.seniority &&
        VALID_SENIORITY.has(r.seniority) &&
        !isInvestorRole(items[gi]!.roleRaw)
      ) {
        target.seniority = { value: r.seniority as Seniority, confidence: r.confidence };
      }
      if (!target.narrower && r.cohortLabel) {
        // The model names a cohort but supplies no size: leave sizeHint null
        // and mark the basis as a kind prior rather than a verified cohort
        // size, so unitsize.ts (not an unverifiable model guess) sets sizeEst.
        target.narrower = { kind: 'company_cohort', label: r.cohortLabel, sizeHint: null, sizeBasis: 'kind_prior' };
      }
    }
  }

  return out;
}
