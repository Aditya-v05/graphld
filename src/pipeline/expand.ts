import type { Entity, Person } from '../types.js';
import { isInvestorFirm, toCompanyDetails, type CompanyDetails } from '../normalize/company.js';
import { isInvestorRole } from '../normalize/roles.js';
import { EntityIndex } from '../entity-index.js';

/**
 * Graph expansion: fetching rosters for companies nobody asked about, because the
 * person who bridges the two sides is in none of the rosters a lookup already fetches.
 *
 * Searching deeper does not help on its own. The Enginy → Nory route runs through a
 * Samaipata partner who sits on Nory's board, and Samaipata's staff appear in neither
 * Enginy's roster nor Nory's — so no amount of path search over what we hold can find
 * them. Something has to go and get them.
 *
 * The naive version of this is unbounded: every company in every history, which was
 * measured at 781 seconds and contributed nothing. So expansion is a small set of
 * rules, each bounded by something small, and each gated before it costs a fetch.
 *
 * The rule that governs whether a NEW rule belongs here: a company is worth expanding
 * only if it is a hub with high fan-out toward companies we cannot enumerate, or if it
 * sits in the target's own history. "Somewhere one of our people has a relationship"
 * is not enough — see the deleted board-seat rule in the history of this file's
 * sibling script for what that costs.
 */
export type ExpansionRule = 'investor_fund' | 'target_past_employer';

export interface ExpansionCandidate {
  /** The LinkedIn company page url, which is how the roster actor is addressed. */
  url: string;
  /** The entity this company resolved to, for an exact-id size fallback. */
  entityId: string;
  /** The company's name, for pairing a page that cannot be matched by url. */
  name: string;
  /** Human-readable justification, for the operator log. */
  why: string;
  rule: ExpansionRule;
}

export interface GateDecision {
  candidate: ExpansionCandidate;
  reason: string;
}

/**
 * Whether somebody holds an investment or board seat anywhere.
 *
 * The cohort id is the marker: `matchUnit` files a board seat under an "Investors and
 * Board" cohort of the company invested in, which is a stated relationship rather than an
 * inference.
 */
function holdsInvestorSeat(p: Person): boolean {
  return p.affiliations.some((a) => a.entityKind === 'company_cohort' && /investors and board/i.test(a.entityId))
    || p.affiliations.some((a) => isInvestorRole(a.roleRaw));
}

/**
 * The funds employing the investors and advisors on a given side.
 *
 * Split out from `expansionCandidates` because it is useful on its OWN side too, not only
 * against a target. Measured on a live run: 12 of one company's 168 indexed people were
 * investors or advisors, and they opened 0.50 targets each against 0.12 for an employee —
 * 4.1x more productive per person, with more than double the history (48.9 affiliations
 * against 21.7). Their funds are the obvious next place to look, because a fund's other
 * partners sit on boards nobody could enumerate in advance.
 *
 * The result still has to pass `gateExpansion`, which is what decides whether an employer
 * is really a fund rather than merely employing somebody with a board seat.
 */
export function investorFundCandidates(opts: {
  people: Person[];
  entities: Map<string, Entity>;
}): ExpansionCandidate[] {
  const bySlot = new Map<string, ExpansionCandidate>();
  for (const p of opts.people) {
    if (!holdsInvestorSeat(p)) continue;
    for (const a of p.affiliations) {
      if (a.entityKind !== 'company' || a.interval.end.kind !== 'current') continue;
      const url = opts.entities.get(a.entityId)?.linkedinUrl ?? null;
      if (url === null || url.trim() === '') continue;
      const key = url.toLowerCase();
      if (bySlot.has(key)) continue;
      bySlot.set(key, {
        url, entityId: a.entityId, name: a.entityNameRaw,
        why: `${p.name} @ ${a.entityNameRaw}`, rule: 'investor_fund',
      });
    }
  }
  return [...bySlot.values()];
}

/**
 * Which companies to expand, from what we already hold. Pure.
 *
 * Urls come from the entity map, which `companyUrlEntities` populated at index time
 * from the raw positions. A company with no persisted url is unreachable and is
 * silently absent — it cannot be fetched, so there is nothing to report.
 */
export function expansionCandidates(opts: {
  internal: Person[];
  target: Person;
  entities: Map<string, Entity>;
}): ExpansionCandidate[] {
  const { internal, target, entities } = opts;
  const bySlot = new Map<string, ExpansionCandidate>();

  const add = (entityId: string, name: string, why: string, rule: ExpansionRule): void => {
    const url = entities.get(entityId)?.linkedinUrl ?? null;
    if (url === null || url.trim() === '') return;
    const key = url.toLowerCase();
    if (bySlot.has(key)) return;
    bySlot.set(key, { url, entityId, name, why, rule });
  };

  for (const p of [...internal, target]) {
    // Somebody who holds an investment or board seat ANYWHERE. The cohort id is the
    // marker: `matchUnit` files a board seat under an "Investors and Board" cohort of
    // the company invested in, which is a stated relationship rather than an inference.
    const isInvestor = holdsInvestorSeat(p);

    for (const a of p.affiliations) {
      if (a.entityKind !== 'company') continue;

      // RULE 1 — the current employer of an investor or board-seat holder.
      //
      // Their colleagues at that fund sit on OTHER portfolio boards, and those boards
      // are companies we could never enumerate in advance. That fan-out is the whole
      // point: Íñigo Laucirica is in Enginy's roster as a seed investor, his employer
      // is Samaipata, and Samaipata's Luis Garay is a board member at Nory — the exact
      // bridge to Nory's founder.
      //
      // Whether the employer is really a fund is decided by `gateExpansion` from the
      // company page's industry labels, not guessed from the job title here.
      if (isInvestor && a.interval.end.kind === 'current') {
        add(a.entityId, a.entityNameRaw, `${p.name} @ ${a.entityNameRaw}`, 'investor_fund');
      }

      // RULE 2 — a company in the TARGET's own past.
      //
      // Whoever worked alongside them at a previous small company knows them properly,
      // which is the warmest kind of introduction there is, and those people are in no
      // roster a lookup fetches. Bounded by the length of one person's history.
      if (p.id === target.id && a.interval.end.kind !== 'current') {
        add(a.entityId, a.entityNameRaw, `${target.name} previously at ${a.entityNameRaw}`, 'target_past_employer');
      }
    }
  }

  // Deliberately NOT a rule: "any shared past employer". If both sides worked
  // somewhere, they already match there directly and expansion adds nothing but third
  // parties, at the cost of a roster per past employer across our whole side.
  return [...bySlot.values()];
}

/**
 * Which candidates survive to cost a fetch. Pure — takes the pages, decides.
 *
 * Both gates were learned from runs that had already been paid for, and both failure
 * modes were the same shape: cost with no possible payoff.
 */
export function gateExpansion(opts: {
  candidates: ExpansionCandidate[];
  /** Raw company pages for the candidate urls. */
  pages: unknown[];
  entities: Map<string, Entity>;
  /** Urls whose rosters this lookup already holds. */
  already: string[];
  smallCompanyMax: number;
}): { keep: ExpansionCandidate[]; skipped: GateDecision[] } {
  // Pages indexed under every spelling — slug, numeric url segment, display name, domain —
  // rather than matched by testing whether the candidate url CONTAINS the page slug. That test
  // can never succeed for a numeric url like `/company/601679/`, which is how Northzone and
  // Vestigo Ventures were both rejected as "not resolvable as a fund": the wrong answer arrived
  // at by the right rule. See src/entity-index.ts.
  const pageIndex = new EntityIndex<CompanyDetails>();
  for (const raw of opts.pages) {
    const d = toCompanyDetails(raw);
    if (d === null) continue;
    pageIndex.add({
      name: d.name,
      domain: d.domain,
      linkedinUrl: d.slug === null ? null : `https://www.linkedin.com/company/${d.slug}/`,
    }, d);
  }
  const already = new Set(opts.already.map((u) => u.toLowerCase()));

  const keep: ExpansionCandidate[] = [];
  const skipped: GateDecision[] = [];

  for (const c of opts.candidates) {
    if (already.has(c.url.toLowerCase())) {
      skipped.push({ candidate: c, reason: 'already fetched' });
      continue;
    }

    const page = pageIndex.find({ url: c.url, name: c.name }) ?? null;
    // The entity is an exact-id fallback for size when the page will not resolve. The
    // script matched on a normalised company name here and returned null for
    // Accenture while holding its headcount under the id all along.
    const size = page?.headcount ?? opts.entities.get(c.entityId)?.headcountCurrent ?? null;

    // The fund rule alone needs an industry check. Size by itself kept Amphora
    // (software), Mad Egg (a restaurant group), La Salle Finance Society (a student
    // society) and Clarbi (consulting) — all small, none of them a fund whose partners
    // share portfolio boards. It also kept Endeavor and YPO, a global nonprofit and a
    // CEO membership network, which together dominated a 781-second run.
    //
    // The other rule needs no industry check: the target's own past employer is one
    // entry in one history, whatever business it is in.
    if (c.rule === 'investor_fund' && !isInvestorFirm(page)) {
      skipped.push({ candidate: c, reason: page === null ? 'not resolvable as a fund' : `${page.industries[0] ?? 'unknown industry'}` });
      continue;
    }

    // The size gate FAILS CLOSED.
    //
    // It read `size !== null && size > max`, so an unknown size passed. Accenture went
    // through at 695,247 people; its 750 profiles consumed the whole shared fetch
    // budget and starved out Samaipata's 34, which was the roster holding the answer.
    // The run took 553 seconds and the result regressed from 0.76 to nothing.
    //
    // So the failure mode is not merely cost — it is crowding out the roster that
    // mattered. Fetching a roster blind is a bet with no ceiling, and refusing is the
    // only bound available before the money is spent.
    if (size === null) {
      skipped.push({ candidate: c, reason: 'size unknown, refusing to fetch blind' });
      continue;
    }
    if (size > opts.smallCompanyMax) {
      skipped.push({ candidate: c, reason: `${size} people, too large to fetch` });
      continue;
    }

    keep.push(c);
  }

  return { keep, skipped };
}

/**
 * The fetch budget for a batch of rosters.
 *
 * Every kept roster has a known size — the gate guarantees it — so the budget is the
 * measured total plus headroom rather than a per-company guess. An earlier run
 * reported exactly 250 people against a maxItems of 250, sitting on the cap, which is
 * indistinguishable from a large roster in the batch having starved a small one.
 */
export function fetchBudget(keep: ExpansionCandidate[], smallCompanyMax: number): number {
  return Math.max(smallCompanyMax, smallCompanyMax * keep.length);
}
