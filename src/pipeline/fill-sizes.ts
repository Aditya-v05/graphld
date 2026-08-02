import type { Affiliation, Entity, Person, YearMonth } from '../types.js';
import { parentOf } from '../entities.js';
import {
  acceptHistorical, estimateHeadcounts, estimateHeadcountsAt, historicalKey,
  type HistoricalAsk,
} from '../normalize/llm-size.js';
import { estimateHeadcountThen, MAX_AGED_YEARS } from '../normalize/unitsize.js';
import { endedYearsAgo } from '../interval.js';
import type { LlmClient } from '../providers/llm.js';

/**
 * Fill headcounts no company page could supply, by asking the model.
 *
 * Shared rather than duplicated, because it was written for one stage and silently absent
 * from the other. Stage 1 sized JPMorgan at ~103,628 people while stage 2 rendered the same
 * employer as "JPMorgan Chase & Co. · size unknown" — an unsized large company takes the
 * `unknown` size prior, which is far more generous than the six-figure bucket it belongs in,
 * so the same pair scored differently depending on which stage found them.
 *
 * Two kinds of company are worth asking about, and nothing else:
 *
 *   1. One that appears on MORE THAN ONE side. Only a shared employer can produce an edge,
 *      so a company only one side touched cannot change any score.
 *   2. One hosting an "Investors and Board" cohort. That cohort is sized at twelve people and
 *      `demoteFalseInvestorCohorts` needs a headcount to tell a fund from a consultancy —
 *      without one, two Oliver Wyman partners keep a fabricated twelve-person group.
 *
 * The safety property comes from `estimateHeadcounts`, which accepts an answer only when it
 * makes a company LARGER than the unknown prior already assumes. A hallucination can lower a
 * score or dissolve a fabricated cohort; it cannot invent a warm intro.
 */
export async function fillMissingHeadcounts(opts: {
  llm: Pick<LlmClient, 'structured'>;
  entities: Map<string, Entity>;
  /** People grouped by side — our roster, the targets, any intermediates. */
  sides: Person[][];
  log?: (message: string) => void;
}): Promise<{ asked: number; applied: number }> {
  const { llm, entities, sides } = opts;

  // Which sides touched each company entity, so "shared" means what it says.
  const sidesTouching = new Map<string, Set<number>>();
  const nameFor = new Map<string, string>();
  const cohortParents = new Map<string, string>();

  sides.forEach((people, sideIdx) => {
    for (const p of people) {
      for (const a of p.affiliations) {
        if (a.entityKind === 'company') {
          const set = sidesTouching.get(a.entityId);
          if (set === undefined) sidesTouching.set(a.entityId, new Set([sideIdx]));
          else set.add(sideIdx);
          if (!nameFor.has(a.entityId)) nameFor.set(a.entityId, a.entityNameRaw);
          continue;
        }
        if (a.entityKind === 'company_cohort' && /investors and board/i.test(a.entityId)) {
          const parentId = parentOf(a.entityId);
          if (parentId === null) continue;
          // The cohort's own name carries the company: "Oliver Wyman Investors and Board".
          cohortParents.set(parentId, a.entityNameRaw.replace(/\s*Investors and Board\s*$/i, '').trim());
        }
      }
    }
  });

  const needSize = new Map<string, string>();
  const unsized = (id: string): boolean => {
    const e = entities.get(id);
    return (e?.headcountCurrent ?? null) === null;
  };

  for (const [id, touched] of sidesTouching) {
    if (touched.size < 2 || !unsized(id)) continue;
    const name = nameFor.get(id);
    if (name !== undefined) needSize.set(id, name);
  }
  for (const [parentId, name] of cohortParents) {
    const e = entities.get(parentId);
    // An entity with recorded industries needs nothing: the industry decides the fund
    // question directly, and headcount is only the fallback.
    if (!unsized(parentId) || (e?.industries ?? undefined) !== undefined) continue;
    if (name !== '') needSize.set(parentId, name);
  }

  if (needSize.size === 0) return { asked: 0, applied: 0 };

  opts.log?.(`asking the model for ${needSize.size} headcount(s) no page could supply`);
  const est = await estimateHeadcounts(llm, [...needSize.values()]);

  let applied = 0;
  for (const [id, name] of needSize) {
    const e = est.get(name.trim());
    if (e === undefined) continue;
    const existing = entities.get(id);
    entities.set(id, existing === undefined
      ? { id, kind: 'company', name, domain: null, headcountCurrent: e.headcount, parentEntityId: null, aliases: [] }
      : { ...existing, headcountCurrent: e.headcount });
    applied += 1;
  }
  opts.log?.(`  applied ${applied}, declined or rejected by the gate ${needSize.size - applied}`);
  return { asked: needSize.size, applied };
}


/**
 * Only ask about a span that ended long enough ago for aging to be doing real work.
 *
 * Below this the aged figure and today's figure are close enough that a recalled number adds
 * noise rather than accuracy.
 */
const HISTORICAL_MIN_YEARS_AGO = 5;

/**
 * Replace aged headcounts with recalled historical ones where aging went wrong.
 *
 * `estimateHeadcountThen` divides today's headcount by a compounding growth rate to reach the
 * past, which assumes companies only ever grow. Twitter is stored at 980 after the layoffs
 * took it from ~7,500; aged back eight years that becomes 320, and the real figure was ~2,700
 * at IPO in 2013. The error direction INFLATES the edge, because a smaller shared employer
 * scores higher — so this is not a cosmetic inaccuracy.
 *
 * Writes the result onto the affiliation's `sizeEst` directly, which is the existing hook:
 * `estimateAffiliationSize` returns early when a size is already present, so a historical
 * figure simply wins over the heuristic without touching the pure sizing function.
 *
 * Bounded three ways: only companies BOTH sides touched, only spans that ended at least
 * `HISTORICAL_MIN_YEARS_AGO` ago, and only where the recalled figure is LARGER than the aged
 * one (see `acceptHistorical`). The last is what keeps a hallucination from inventing a warm
 * intro rather than merely burying one.
 */
/**
 * The key a correction is stored under: one person's span at one organisation.
 *
 * Parent and child share it deliberately. A `company_function` slice is derived from the
 * same position as its `company` affiliation and has the same interval, so keying on the
 * parent lets the slice find the correction computed for the company without a second
 * lookup rule.
 */
export function affiliationRatioKey(personId: string, entityId: string, startYear: number): string {
  return `${personId}|${parentOf(entityId) ?? entityId}|${startYear}`;
}

export async function fillHistoricalSizes(opts: {
  llm: Pick<LlmClient, 'structured'>;
  entities: Map<string, Entity>;
  sides: Person[][];
  now: YearMonth;
  log?: (message: string) => void;
}): Promise<{ asked: number; applied: number; examples: string[]; ratios: Map<string, number> }> {
  const { llm, entities, sides, now } = opts;

  const sidesTouching = new Map<string, Set<number>>();
  sides.forEach((people, i) => {
    for (const p of people) {
      for (const a of p.affiliations) {
        if (a.entityKind !== 'company') continue;
        const set = sidesTouching.get(a.entityId);
        if (set === undefined) sidesTouching.set(a.entityId, new Set([i]));
        else set.add(i);
      }
    }
  });
  const shared = new Set([...sidesTouching].filter(([, v]) => v.size >= 2).map(([k]) => k));

  // One ask per (company, midpoint year). The midpoint is what the span is really about, and
  // deduplicating on it keeps the cache hot across everybody who shared that employer.
  const asks = new Map<string, HistoricalAsk>();
  const targetsOf = new Map<string, { aff: Affiliation; person: Person }[]>();

  for (const people of sides) {
    for (const p of people) {
      for (const a of p.affiliations) {
        if (a.entityKind !== 'company' || !shared.has(a.entityId)) continue;
        const ago = endedYearsAgo(a.interval, now);
        if (ago === null || ago < HISTORICAL_MIN_YEARS_AGO) continue;
        const start = a.interval.start.kind === 'known' ? a.interval.start.at.year : null;
        if (start === null) continue;
        const midpoint = Math.round(start + Math.min(ago, MAX_AGED_YEARS) / 2);
        const name = entities.get(a.entityId)?.name ?? a.entityNameRaw;
        const ask: HistoricalAsk = { name, year: Math.min(midpoint, now.year) };
        const key = `${a.entityId}@${historicalKey(ask)}`;
        asks.set(key, ask);
        const list = targetsOf.get(key);
        if (list === undefined) targetsOf.set(key, [{ aff: a, person: p }]);
        else list.push({ aff: a, person: p });
      }
    }
  }

  if (asks.size === 0) return { asked: 0, applied: 0, examples: [], ratios: new Map() };
  opts.log?.(`asking the model for ${asks.size} historical headcount(s)`);
  const recalled = await estimateHeadcountsAt(llm, [...asks.values()]);

  let applied = 0;
  const examples: string[] = [];
  const ratios = new Map<string, number>();
  for (const [key, ask] of asks) {
    const est = recalled.get(historicalKey(ask));
    if (est === undefined) continue;
    for (const { aff, person } of targetsOf.get(key) ?? []) {
      const entityHeadcount = entities.get(aff.entityId)?.headcountCurrent ?? null;
      const ago = endedYearsAgo(aff.interval, now);
      const aged = estimateHeadcountThen(entityHeadcount, ago);
      // No aged figure to beat means nothing was being claimed; leave it to the heuristic.
      if (aged === null || !acceptHistorical(est, aged)) continue;
      // Recorded as a RATIO rather than written straight onto the affiliation.
      //
      // Writing the company affiliation's size directly fixed only the company edge and left
      // its function slice alone: `estimateSizes` derives a slice from the PARENT's aged
      // headcount independently, so "Twitter · ~3372 (recalled)" sat next to "Twitter
      // engineering · ~78 (kind_prior)" — and the slice, being smaller, is the edge that
      // scores. A ratio applied after sizing corrects the company, its functions, its units
      // and its cohorts together.
      /**
       * One correction per affiliation, not per company.
       *
       * Aging divides today's headcount by a growth rate, so `aged` depends on when THIS
       * person's span ended — a company's affiliations legitimately disagree about the
       * ratio, and collapsing them to one number means picking arbitrarily. The old code
       * picked whichever came last, which is not a rule at all; and the obvious
       * replacements are not neutral either. Measured across the full run: last gives 76
       * leads, median 69, max 63, min 97.
       *
       * Keying per affiliation removes the choice instead of making it. Each span gets the
       * correction computed for that span, which is the only one the data actually
       * supports, and the result cannot depend on iteration order.
       */
      const startYear = aff.interval.start.kind === 'known' ? aff.interval.start.at.year : 0;
      ratios.set(affiliationRatioKey(person.id, aff.entityId, startYear), est.headcount / aged);
      applied += 1;
      if (examples.length < 12) {
        examples.push(`${ask.name} in ${ask.year}: aged ${aged} -> recalled ${est.headcount}`);
      }
    }
  }
  opts.log?.(`  applied ${applied} historical size(s) across ${ratios.size} span(s)`);
  return { asked: asks.size, applied, examples, ratios };
}

/**
 * Apply historical size corrections to already-sized people. Pure.
 *
 * Runs AFTER `estimateSizes`, so a company's function slices, named units and cohorts are all
 * rescaled by the same factor as the company itself. Correcting only the company affiliation
 * left "Twitter · ~3372 (recalled)" beside "Twitter engineering · ~78 (kind_prior)", and the
 * slice is the smaller entity, so it is the one that scores.
 *
 * Only ever scales UP, since `acceptHistorical` accepts nothing else — every ratio is above 1.
 */
export function applyHistoricalRatios(people: Person[], ratios: Map<string, number>): Person[] {
  if (ratios.size === 0) return people;
  return people.map((p) => ({
    ...p,
    affiliations: p.affiliations.map((a) => {
      if (a.sizeEst === null) return a;
      // Keyed per span. `affiliationRatioKey` folds a child entity onto its parent, so a
      // function slice picks up the correction computed for the company it belongs to.
      const startYear = a.interval.start.kind === 'known' ? a.interval.start.at.year : 0;
      const ratio = ratios.get(affiliationRatioKey(p.id, a.entityId, startYear));
      if (ratio === undefined || ratio <= 1) return a;
      return { ...a, sizeEst: Math.round(a.sizeEst * ratio), sizeBasis: 'recalled_historical' as const };
    }),
  }));
}
