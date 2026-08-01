import type { Entity, Person } from '../types.js';
import { parentOf } from '../entities.js';
import { estimateHeadcounts } from '../normalize/llm-size.js';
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
