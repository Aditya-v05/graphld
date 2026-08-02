import { describe, it, expect, vi } from 'vitest';
import type { Affiliation, Entity, Person } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import {
  affiliationRatioKey, applyHistoricalRatios, fillMissingHeadcounts,
} from '../../src/pipeline/fill-sizes.js';

function aff(o: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:name:x', entityKind: 'company', entityNameRaw: 'X', roleRaw: 'Engineer',
    function: null, seniority: null, location: null, sizeEst: null, sizeBasis: null,
    artifactKind: null, interval: { start: knownAt(2020, 1), end: currentEnd }, ...o,
  };
}
function person(id: string, affiliations: Affiliation[]): Person {
  return {
    id, linkedinId: null, linkedinSlug: id, linkedinUrlRaw: null, name: id, side: 'external',
    sources: [], possibleDuplicate: null, affiliations, recommendations: [],
    fetchedAt: '2026-08-01T00:00:00.000Z',
  };
}
const llmSaying = (results: { index: number; headcount: number | null; confidence: number }[]) =>
  ({ structured: vi.fn().mockResolvedValue({ results }) });

const jpm = aff({ entityId: 'company:name:jpmorgan chase', entityNameRaw: 'JPMorgan Chase & Co.' });

describe('fillMissingHeadcounts', () => {
  it('asks about a company both sides touched, and applies a large answer', () => {
    // Stage 1 sized JPMorgan at ~103,628 while stage 2 rendered the same employer as
    // "size unknown", so one pair scored differently depending on which stage found them.
    const entities = new Map<string, Entity>();
    const llm = llmSaying([{ index: 0, headcount: 317_000, confidence: 1 }]);
    return fillMissingHeadcounts({
      llm, entities, sides: [[person('a', [jpm])], [person('b', [jpm])]],
    }).then((r) => {
      expect(r).toEqual({ asked: 1, applied: 1 });
      expect(entities.get('company:name:jpmorgan chase')?.headcountCurrent).toBe(317_000);
    });
  });

  it('does NOT ask about a company only one side touched', async () => {
    // Only a shared employer can produce an edge, so a one-sided company cannot change a
    // score and is not worth a token.
    const llm = llmSaying([]);
    const r = await fillMissingHeadcounts({
      llm, entities: new Map(), sides: [[person('a', [jpm])], [person('b', [aff()])]],
    });
    expect(r.asked).toBe(0);
    expect(llm.structured).not.toHaveBeenCalled();
  });

  it('does not ask about a company that already has a headcount', async () => {
    const entities = new Map<string, Entity>([['company:name:jpmorgan chase', {
      id: 'company:name:jpmorgan chase', kind: 'company', name: 'JPMorgan', domain: null,
      headcountCurrent: 300_000, parentEntityId: null, aliases: [],
    }]]);
    const r = await fillMissingHeadcounts({
      llm: llmSaying([]), entities, sides: [[person('a', [jpm])], [person('b', [jpm])]],
    });
    expect(r.asked).toBe(0);
  });

  it('asks about an employer hosting an investor cohort even from one side only', async () => {
    // demoteFalseInvestorCohorts needs a headcount to tell a fund from a consultancy.
    // Without one, two Oliver Wyman partners keep a fabricated twelve-person group.
    const entities = new Map<string, Entity>();
    const cohort = aff({
      entityId: 'company_cohort:company:name:oliverwyman|investors and board',
      entityKind: 'company_cohort', entityNameRaw: 'Oliver Wyman Investors and Board',
      roleRaw: 'Senior Partner', sizeEst: 12, sizeBasis: 'title_cohort',
    });
    const r = await fillMissingHeadcounts({
      llm: llmSaying([{ index: 0, headcount: 7000, confidence: 0.9 }]),
      entities, sides: [[person('a', [cohort])]],
    });
    expect(r.applied).toBe(1);
    expect(entities.get('company:name:oliverwyman')?.headcountCurrent).toBe(7000);
  });

  it('skips a cohort employer whose industries are already known', async () => {
    // The industry settles the fund question directly; headcount is only the fallback.
    const entities = new Map<string, Entity>([['company:name:samaipata', {
      id: 'company:name:samaipata', kind: 'company', name: 'Samaipata', domain: null,
      headcountCurrent: null, industries: ['venture capital'], parentEntityId: null, aliases: [],
    }]]);
    const cohort = aff({
      entityId: 'company_cohort:company:name:samaipata|investors and board',
      entityKind: 'company_cohort', entityNameRaw: 'Samaipata Investors and Board', roleRaw: 'Partner',
    });
    const llm = llmSaying([]);
    expect((await fillMissingHeadcounts({ llm, entities, sides: [[person('a', [cohort])]] })).asked).toBe(0);
  });

  it('leaves the entity alone when the gate rejects a small answer', async () => {
    // The one-directional safety property: a hallucination can lower a score, never invent
    // a warm intro.
    const entities = new Map<string, Entity>();
    const r = await fillMissingHeadcounts({
      llm: llmSaying([{ index: 0, headcount: 25, confidence: 1 }]),
      entities, sides: [[person('a', [jpm])], [person('b', [jpm])]],
    });
    expect(r).toEqual({ asked: 1, applied: 0 });
    expect(entities.size).toBe(0);
  });
});

describe('applyHistoricalRatios', () => {
  const sized = (id: string, size: number): Affiliation =>
    aff({ entityId: id, sizeEst: size, sizeBasis: 'headcount_aged' });

  it('rescales a company AND its function slice by the same factor', () => {
    // Correcting only the company left "Twitter · ~3372 (recalled)" beside "Twitter
    // engineering · ~78 (kind_prior)" — and the slice, being smaller, is the edge that scores.
    const p = person('a', [
      sized('company:name:twitter', 319),
      sized('company_function:company:name:twitter|engineering', 78),
    ]);
    // Keyed per span now: `personId|parentEntityId|startYear`. The slice folds onto its
    // parent, which is what makes one correction cover both without a second lookup rule.
    const out = applyHistoricalRatios([p], new Map([
      [affiliationRatioKey('a', 'company:name:twitter', 2020), 11],
    ]));
    expect(out[0]!.affiliations[0]!.sizeEst).toBe(3509);
    expect(out[0]!.affiliations[1]!.sizeEst).toBe(858);
    expect(out[0]!.affiliations[1]!.sizeBasis).toBe('recalled_historical');
  });

  it('leaves a company with no correction alone', () => {
    const p = person('a', [sized('company:name:acme', 500)]);
    expect(applyHistoricalRatios([p], new Map([
      [affiliationRatioKey('a', 'company:name:other', 2020), 5],
    ]))[0]!.affiliations[0]!.sizeEst).toBe(500);
  });

  it('never scales down, since every accepted ratio is above 1', () => {
    const p = person('a', [sized('company:name:acme', 500)]);
    expect(applyHistoricalRatios([p], new Map([
      [affiliationRatioKey('a', 'company:name:acme', 2020), 0.5],
    ]))[0]!.affiliations[0]!.sizeEst).toBe(500);
  });
});
