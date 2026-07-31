import { describe, it, expect } from 'vitest';
import { findRecommendationEdges } from '../../src/match/recommendation.js';
import { loadScoringConfig } from '../../src/score/config.js';
import type { Person, Recommendation } from '../../src/types.js';

const cfg = loadScoringConfig();

function person(id: string, slug: string | null, recs: Recommendation[] = []): Person {
  return {
    id, linkedinId: null, linkedinSlug: slug, linkedinUrlRaw: null, name: id,
    side: 'internal', sources: [], fetchedAt: '2026-07-31T00:00:00.000Z',
    possibleDuplicate: null, affiliations: [], recommendations: recs,
  };
}
const rec = (o: Partial<Recommendation> & { counterpartySlug: string }): Recommendation => ({
  direction: 'received', entityId: null, textPresent: true, ...o,
});

describe('findRecommendationEdges', () => {
  it('finds a recommendation recorded on the champion', () => {
    const a = person('a', 'alice', [rec({ counterpartySlug: 'bob', direction: 'written' })]);
    const edges = findRecommendationEdges(a, person('b', 'bob'), cfg);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.kind).toBe('recommendation');
    expect(edges[0]!.evidence).toMatchObject({ kind: 'recommendation', direction: 'written' });
  });

  it('finds one recorded on the OTHER person, inverting the direction', () => {
    // The two profiles are scraped independently, so either side may be the one
    // that lists it. From the champion's point of view a recommendation the target
    // wrote is one the champion received.
    const b = person('b', 'bob', [rec({ counterpartySlug: 'alice', direction: 'written' })]);
    const edges = findRecommendationEdges(person('a', 'alice'), b, cfg);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.evidence).toMatchObject({ direction: 'received' });
  });

  it('scores written above received', () => {
    // A champion who chose to vouch is likelier to make the introduction than one
    // who was merely vouched for.
    const w = findRecommendationEdges(
      person('a', 'alice', [rec({ counterpartySlug: 'bob', direction: 'written' })]), person('b', 'bob'), cfg)[0]!;
    const r = findRecommendationEdges(
      person('a', 'alice', [rec({ counterpartySlug: 'bob', direction: 'received' })]), person('b', 'bob'), cfg)[0]!;
    expect(w.probability).toBeGreaterThan(r.probability);
  });

  it('outranks an inferred shared-employer edge', () => {
    // The whole justification for a floor: a public endorsement is a stated fact
    // about the relationship, where co-membership is an inference discounted by how
    // many other people were also there.
    const w = findRecommendationEdges(
      person('a', 'alice', [rec({ counterpartySlug: 'bob', direction: 'written' })]), person('b', 'bob'), cfg)[0]!;
    expect(w.probability).toBeGreaterThan(cfg.base.company);
    expect(w.probability).toBeGreaterThan(cfg.artifact.project);
  });

  it('counts one endorsement once, even when both profiles list it', () => {
    // Noisy-OR must not treat a single recommendation as two independent signals.
    const a = person('a', 'alice', [rec({ counterpartySlug: 'bob', direction: 'written' })]);
    const b = person('b', 'bob', [rec({ counterpartySlug: 'alice', direction: 'received' })]);
    expect(findRecommendationEdges(a, b, cfg)).toHaveLength(1);
  });

  it('keeps two genuinely different recommendations between the same pair', () => {
    const a = person('a', 'alice', [
      rec({ counterpartySlug: 'bob', direction: 'written' }),
      rec({ counterpartySlug: 'bob', direction: 'received' }),
    ]);
    expect(findRecommendationEdges(a, person('b', 'bob'), cfg)).toHaveLength(2);
  });

  it('refuses to match without a slug on both sides', () => {
    // A slug is the only identifier a recommendation carries. Pairing on a name
    // risks linking the wrong two people, and a wrong warm intro is worse than a
    // missing one.
    const a = person('a', null, [rec({ counterpartySlug: 'bob', direction: 'written' })]);
    expect(findRecommendationEdges(a, person('b', 'bob'), cfg)).toEqual([]);
    const c = person('c', 'carol', [rec({ counterpartySlug: 'bob', direction: 'written' })]);
    expect(findRecommendationEdges(c, person('d', null), cfg)).toEqual([]);
  });

  it('ignores recommendations naming somebody else, and self-pairs', () => {
    const a = person('a', 'alice', [rec({ counterpartySlug: 'zoe', direction: 'written' })]);
    expect(findRecommendationEdges(a, person('b', 'bob'), cfg)).toEqual([]);
    expect(findRecommendationEdges(a, a, cfg)).toEqual([]);
  });
});
