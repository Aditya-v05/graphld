import { describe, it, expect } from 'vitest';
import type { Affiliation, Function_, Interval, YearMonth } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import type { InternalCandidate } from '../../src/match/internal.js';
import { scoreColleague } from '../../src/score/colleague.js';
import { loadScoringConfig } from '../../src/score/config.js';

const cfg = loadScoringConfig();
const NOW: YearMonth = { year: 2026, month: 7 };

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'acme',
    entityKind: 'company',
    entityNameRaw: 'Acme Corp',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 300,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2022, 1), end: currentEnd },
    ...overrides,
  };
}

function candidate(overrides: Partial<InternalCandidate> = {}): InternalCandidate {
  return {
    fromPersonId: 'from',
    toPersonId: 'to',
    entityId: 'acme',
    entityName: 'Acme Corp',
    headcount: 300,
    fromAffiliation: affiliation(),
    toAffiliation: affiliation(),
    rosterFetchedAt: '2026-07-15T00:00:00.000Z',
    stale: false,
    ...overrides,
  };
}

function withInterval(interval: Interval): Affiliation {
  return affiliation({ interval });
}

describe('scoreColleague', () => {
  it('applies neutral (1.0) factors, not spec numbers, for the cells the design table leaves open', () => {
    // 6 months tenure on both sides: neither ">18mo" nor "<3mo" — the
    // mixed middle the design's tenure table doesn't name. No function or
    // seniority derived on either side either.
    const c = candidate({
      headcount: null,
      fromAffiliation: withInterval({ start: knownAt(2026, 1), end: currentEnd }),
      toAffiliation: withInterval({ start: knownAt(2026, 1), end: currentEnd }),
    });
    const edge = scoreColleague(c, cfg, NOW);
    expect(edge.factors.base).toBe(cfg.colleague.base);
    expect(edge.factors.headcount).toBe(cfg.colleague.headcount.unknown);
    expect(edge.factors.function).toBe(1);
    expect(edge.factors.seniority).toBe(1);
    expect(edge.factors.tenure).toBe(1);
  });

  it('scores a smaller headcount above a larger one, all else equal', () => {
    const small = scoreColleague(candidate({ headcount: 40 }), cfg, NOW).probability;
    const large = scoreColleague(candidate({ headcount: 8000 }), cfg, NOW).probability;
    expect(small).toBeGreaterThan(large);
  });

  it('scores same function above adjacent, and adjacent above distant', () => {
    const scoreWith = (a: Function_, b: Function_) =>
      scoreColleague(
        candidate({
          fromAffiliation: affiliation({ function: { value: a, confidence: 1 } }),
          toAffiliation: affiliation({ function: { value: b, confidence: 1 } }),
        }),
        cfg,
        NOW,
      ).probability;
    const same = scoreWith('sales', 'sales');
    const adjacent = scoreWith('sales', 'marketing');
    const distant = scoreWith('sales', 'legal');
    expect(same).toBeGreaterThan(adjacent);
    expect(adjacent).toBeGreaterThan(distant);
  });

  it('scores both-VP+ above same-tier, and same-tier above 3+ tiers apart — the leadership-team effect', () => {
    const bothVpPlus = scoreColleague(
      candidate({
        fromAffiliation: affiliation({ seniority: { value: 'vp', confidence: 1 } }),
        toAffiliation: affiliation({ seniority: { value: 'cxo', confidence: 1 } }),
      }),
      cfg,
      NOW,
    ).probability;
    const sameTier = scoreColleague(
      candidate({
        fromAffiliation: affiliation({ seniority: { value: 'ic', confidence: 1 } }),
        toAffiliation: affiliation({ seniority: { value: 'ic', confidence: 1 } }),
      }),
      cfg,
      NOW,
    ).probability;
    const farApart = scoreColleague(
      candidate({
        fromAffiliation: affiliation({ seniority: { value: 'ic', confidence: 1 } }),
        toAffiliation: affiliation({ seniority: { value: 'vp', confidence: 1 } }),
      }),
      cfg,
      NOW,
    ).probability;
    expect(bothVpPlus).toBeGreaterThan(sameTier);
    expect(sameTier).toBeGreaterThan(farApart);
  });

  it('scores both-long tenure above the mixed middle, and the mixed middle above either-short', () => {
    const longInterval: Interval = { start: knownAt(2020, 1), end: currentEnd }; // well over 18mo
    const midInterval: Interval = { start: knownAt(2026, 1), end: currentEnd }; // ~6mo
    const shortInterval: Interval = { start: knownAt(2026, 6), end: currentEnd }; // ~1mo

    const bothLong = scoreColleague(
      candidate({ fromAffiliation: withInterval(longInterval), toAffiliation: withInterval(longInterval) }),
      cfg,
      NOW,
    ).probability;
    const mixed = scoreColleague(
      candidate({ fromAffiliation: withInterval(midInterval), toAffiliation: withInterval(midInterval) }),
      cfg,
      NOW,
    ).probability;
    const eitherShort = scoreColleague(
      candidate({ fromAffiliation: withInterval(longInterval), toAffiliation: withInterval(shortInterval) }),
      cfg,
      NOW,
    ).probability;

    expect(bothLong).toBeGreaterThan(mixed);
    expect(mixed).toBeGreaterThan(eitherShort);
  });

  it('carries the staleness flag through into evidence', () => {
    const fresh = scoreColleague(candidate({ stale: false }), cfg, NOW);
    const stale = scoreColleague(candidate({ stale: true }), cfg, NOW);
    expect(fresh.evidence.kind).toBe('colleague');
    if (fresh.evidence.kind === 'colleague') expect(fresh.evidence.stale).toBe(false);
    if (stale.evidence.kind === 'colleague') expect(stale.evidence.stale).toBe(true);
  });

  it('clamps at edge_clamp when every factor is at its maximum', () => {
    const c = candidate({
      headcount: 10,
      fromAffiliation: affiliation({
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'vp', confidence: 1 },
        interval: { start: knownAt(2020, 1), end: currentEnd },
      }),
      toAffiliation: affiliation({
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'cxo', confidence: 1 },
        interval: { start: knownAt(2020, 1), end: currentEnd },
      }),
    });
    const edge = scoreColleague(c, cfg, NOW);
    expect(edge.probability).toBe(cfg.edgeClamp);
  });

  it('keeps probability above zero when every factor is at its minimum', () => {
    const c = candidate({
      headcount: 50000,
      fromAffiliation: affiliation({
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'ic', confidence: 1 },
        interval: { start: knownAt(2026, 6), end: currentEnd },
      }),
      toAffiliation: affiliation({
        function: { value: 'legal', confidence: 1 },
        seniority: { value: 'vp', confidence: 1 },
        interval: { start: knownAt(2020, 1), end: currentEnd },
      }),
    });
    const edge = scoreColleague(c, cfg, NOW);
    expect(edge.probability).toBeGreaterThan(0);
  });
});
