import type { Affiliation, Entity, Person } from '../types.js';
import { parentOf } from '../entities.js';

/**
 * Two corrections to title-derived cohorts that can only be made once the employer is known.
 *
 * `matchUnit` sees a job title and nothing else. That is enough for most of what it does, but
 * two of its cohorts are wrong in ways only the company can settle, and both produced the
 * top result of a live run.
 */

/**
 * Investor and board titles that are unambiguous on their own.
 *
 * "Board Member", "Angel Investor", "Seed Investor", "Venture Partner" state the
 * relationship outright, and they are correct at a company of any size — a board is about ten
 * people whether the company has fifty employees or ninety thousand.
 *
 * Bare "Partner" and bare "Advisor" are the problem. They are the standard title at a venture
 * fund AND at every consultancy, accountancy and law firm, and the title cannot settle which.
 */
const EXPLICIT_INVESTOR_RE =
  /\b(?:pre-?seed|seed|series\s+[a-z]|growth|angel)?\s*investor\b|\bangel\b|\bboard\s+(?:member|observer|director|of\s+directors)\b|\badvisory\s+board\b|\bgp\b|\blp\b|\bfund\s+(?:manager|partner)\b|\binvestment\s+(?:manager|director|partner|principal|associate)\b|\bventure\s+(?:capital|partner)\b/i;

/**
 * Above this headcount, a bare "Partner" is professional services rather than investment.
 *
 * Used only when the company page carried no industry labels. Venture and growth funds are
 * small — Flybridge is about 20 people, Samaipata 34, PSG a couple of hundred — while Oliver
 * Wyman is around 7,000 and the big four are six figures. The threshold is deliberately
 * generous so that a large PE firm is not misread; industries are consulted first anyway.
 */
export const INVESTOR_FIRM_MAX_HEADCOUNT = 1000;

const INVESTOR_INDUSTRY_PHRASES: readonly string[] = [
  'venture capital', 'private equity', 'investment management',
  'investment banking', 'capital markets', 'asset management',
];

function looksLikeInvestorFirm(e: Entity | undefined): boolean | null {
  if (e === undefined) return null;
  const inds = e.industries;
  if (inds !== undefined && inds.length > 0) {
    return inds.some((i) => INVESTOR_INDUSTRY_PHRASES.some((p) => i.includes(p)));
  }
  if (e.headcountCurrent === null) return null;
  return e.headcountCurrent <= INVESTOR_FIRM_MAX_HEADCOUNT;
}

const INVESTOR_COHORT_RE = /investors and board/i;

/**
 * Drop "Investors and Board" cohorts that only exist because of an ambiguous title at a firm
 * that is plainly not an investor.
 *
 * The cohort is sized at twelve people, so two colleagues wrongly placed in it share a
 * twelve-person group and score very high on fabricated evidence. Measured live: two Oliver
 * Wyman partners — a management consultancy of roughly 7,000 people — scored 0.85 and ranked
 * FIRST, on "Both at Oliver Wyman Investors and Board · ~12 people · Partner / Senior
 * Partner". This is the residual of an ambiguity deliberately left in place when the
 * qualified forms ("Tax Partner", "Partner, Technology Consulting") were guarded, because
 * bare "Partner" genuinely cannot be settled from the title.
 *
 * Conservative in both directions. An explicit title is never touched. A company whose
 * industry and headcount are both unknown is never touched either — an unresolvable employer
 * is not evidence of anything, and silently deleting real board seats would be the worse
 * error.
 */
export function demoteFalseInvestorCohorts(people: Person[], entities: Map<string, Entity>): Person[] {
  return people.map((p) => {
    const keep: Affiliation[] = [];
    for (const a of p.affiliations) {
      if (a.entityKind !== 'company_cohort' || !INVESTOR_COHORT_RE.test(a.entityId)) {
        keep.push(a);
        continue;
      }
      if (EXPLICIT_INVESTOR_RE.test(a.roleRaw)) { keep.push(a); continue; }

      const parentId = parentOf(a.entityId);
      const parent = parentId === null ? undefined : entities.get(parentId);
      // `false` means we positively know it is not a fund. `null` means we do not know, and
      // the affiliation survives.
      if (looksLikeInvestorFirm(parent) === false) continue;
      keep.push(a);
    }
    return keep.length === p.affiliations.length ? p : { ...p, affiliations: keep };
  });
}

/**
 * Scale an internship or class cohort to the size of its employer.
 *
 * `matchUnit` assigns a flat size hint — 40 for an internship — regardless of who the
 * employer is. That is about right for a startup and badly wrong for Microsoft, which runs
 * thousands of interns a year. Measured live: "Both at Microsoft Internship · ~40 people"
 * scored 0.85 for a pair who were interns 39 months apart.
 *
 * Only ever scales UP. A cohort at a small company keeps its hint, and the flat hint stays
 * the floor, so this cannot make any existing edge stronger — only weaker, and only where the
 * employer is large enough for the flat number to be indefensible.
 *
 * Board cohorts are deliberately excluded by the caller's regex choice: a board does not grow
 * with the company.
 */
export function scaleCohortSizes(
  people: Person[],
  entities: Map<string, Entity>,
  cohortShare: number,
): Person[] {
  return people.map((p) => ({
    ...p,
    affiliations: p.affiliations.map((a) => {
      if (a.sizeBasis !== 'title_cohort' || a.sizeEst === null) return a;
      if (INVESTOR_COHORT_RE.test(a.entityId)) return a;

      const parentId = parentOf(a.entityId);
      const parent = parentId === null ? undefined : entities.get(parentId);
      const headcount = parent?.headcountCurrent ?? null;
      if (headcount === null) return a;

      const scaled = Math.round(headcount * cohortShare);
      return scaled <= a.sizeEst ? a : { ...a, sizeEst: scaled };
    }),
  }));
}
