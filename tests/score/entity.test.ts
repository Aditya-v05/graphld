import { describe, it, expect } from 'vitest';
import type { Affiliation, EntityKind, Seniority } from '../../src/types.js';
import { ENTITY_KINDS, currentEnd, knownAt } from '../../src/types.js';
import type { EntityCandidate } from '../../src/match/entity.js';
import { scoreEntity, scoreArtifact } from '../../src/score/entity.js';
import { bucketFactor, loadScoringConfig } from '../../src/score/config.js';

const cfg = loadScoringConfig();

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'e1',
    entityKind: 'company',
    entityNameRaw: 'Acme',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 100,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: knownAt(2022, 1) },
    ...overrides,
  };
}

function candidate(overrides: Partial<EntityCandidate> = {}): EntityCandidate {
  return {
    fromPersonId: 'from',
    toPersonId: 'to',
    entityId: 'e1',
    entityKind: 'company',
    entityName: 'Acme',
    from: affiliation(),
    to: affiliation(),
    overlap: { months: 24, confidence: 1 },
    gapMonths: 0,
    endedYearsAgo: 1,
    sizeEst: 100,
    ...overrides,
  };
}

describe('scoreEntity — base rate coverage', () => {
  it('scores every configured entity kind except artifact without throwing', () => {
    for (const kind of ENTITY_KINDS) {
      if (kind === 'artifact') continue;
      const c = candidate({ entityKind: kind, from: affiliation({ entityKind: kind }), to: affiliation({ entityKind: kind }) });
      expect(() => scoreEntity(c, cfg)).not.toThrow();
    }
  });

  it('agrees with ENTITY_KINDS on which kinds need a base rate', () => {
    const nonArtifactKinds = ENTITY_KINDS.filter((k) => k !== 'artifact');
    expect(Object.keys(cfg.base).sort()).toEqual(nonArtifactKinds.slice().sort());
  });
});

describe('scoreEntity — rules', () => {
  it('throws for an artifact candidate — artifacts score by override, not through here', () => {
    const c = candidate({
      entityKind: 'artifact',
      from: affiliation({ entityKind: 'artifact', artifactKind: 'patent', sizeEst: null, sizeBasis: null }),
      to: affiliation({ entityKind: 'artifact', artifactKind: 'patent', sizeEst: null, sizeBasis: null }),
      sizeEst: null,
    });
    expect(() => scoreEntity(c, cfg)).toThrow();
  });

  it('throws when a kind has no configured base rate, rather than defaulting', () => {
    const badCfg = { ...cfg, base: { ...cfg.base } };
    delete (badCfg.base as Record<string, number>)['school'];
    const c = candidate({ entityKind: 'school', from: affiliation({ entityKind: 'school' }), to: affiliation({ entityKind: 'school' }) });
    expect(() => scoreEntity(c, badCfg)).toThrow();
  });
});

describe('scoreEntity — orderings the design argues for', () => {
  it('scores a dated degree programme above a bare school at equal size', () => {
    const program = scoreEntity(
      candidate({ entityKind: 'program', sizeEst: 90, from: affiliation({ entityKind: 'program' }), to: affiliation({ entityKind: 'program' }) }),
      cfg,
    ).probability;
    const school = scoreEntity(
      candidate({ entityKind: 'school', sizeEst: 90, from: affiliation({ entityKind: 'school' }), to: affiliation({ entityKind: 'school' }) }),
      cfg,
    ).probability;
    expect(program).toBeGreaterThan(school);
  });

  it('scores a company cohort above the whole-company overlap it sits inside', () => {
    // A narrow, dated cohort (small size_est) against the same people's
    // whole-company affiliation (large size_est) — this is exactly the
    // "Global Markets Technology, Mumbai" case design §7.1 describes.
    const cohort = scoreEntity(
      candidate({ entityKind: 'company_cohort', sizeEst: 25, from: affiliation({ entityKind: 'company_cohort' }), to: affiliation({ entityKind: 'company_cohort' }) }),
      cfg,
    ).probability;
    const company = scoreEntity(
      candidate({ entityKind: 'company', sizeEst: 3000, from: affiliation({ entityKind: 'company' }), to: affiliation({ entityKind: 'company' }) }),
      cfg,
    ).probability;
    expect(cohort).toBeGreaterThan(company);
  });

  it('computes a programme score as base × size alone — no MBA special case', () => {
    const c = candidate({ entityKind: 'program', sizeEst: 90, from: affiliation({ entityKind: 'program' }), to: affiliation({ entityKind: 'program' }) });
    const edge = scoreEntity(c, cfg);
    const expectedRaw =
      cfg.base.program *
      bucketFactor(90, cfg.entity.size.buckets, cfg.entity.size.above) *
      bucketFactor(24, cfg.entity.duration.buckets, cfg.entity.duration.above) *
      1.0 * // gap: zero (simultaneous)
      cfg.entity.function.unknown *
      1.0 * // seniority: neutral, both unknown
      bucketFactor(1, cfg.entity.recency.buckets, cfg.entity.recency.above) *
      1; // interval confidence
    expect(edge.probability).toBeCloseTo(Math.min(cfg.edgeClamp, expectedRaw), 10);
  });

  it('lands an MBA-scale (~90) programme in the same order of magnitude as a small-company (~40) overlap', () => {
    const mba = scoreEntity(
      candidate({ entityKind: 'program', sizeEst: 90, from: affiliation({ entityKind: 'program' }), to: affiliation({ entityKind: 'program' }) }),
      cfg,
    ).probability;
    const smallCompany = scoreEntity(
      candidate({ entityKind: 'company', sizeEst: 40, from: affiliation({ entityKind: 'company' }), to: affiliation({ entityKind: 'company' }) }),
      cfg,
    ).probability;
    const ratio = mba / smallCompany;
    expect(ratio).toBeGreaterThan(0.25);
    expect(ratio).toBeLessThan(4);
  });

  it('scores a smaller entity above a larger one, all else equal', () => {
    const small = scoreEntity(candidate({ sizeEst: 20 }), cfg).probability;
    const large = scoreEntity(candidate({ sizeEst: 3000 }), cfg).probability;
    expect(small).toBeGreaterThan(large);
  });

  it('scores a longer overlap above a shorter one, all else equal', () => {
    const long = scoreEntity(candidate({ overlap: { months: 30, confidence: 1 } }), cfg).probability;
    const short = scoreEntity(candidate({ overlap: { months: 2, confidence: 1 } }), cfg).probability;
    expect(long).toBeGreaterThan(short);
  });

  it('scores a recently-ended overlap above an ancient one', () => {
    const recent = scoreEntity(candidate({ endedYearsAgo: 1 }), cfg).probability;
    const ancient = scoreEntity(candidate({ endedYearsAgo: 20 }), cfg).probability;
    expect(recent).toBeGreaterThan(ancient);
  });

  it('penalises low interval confidence at equal overlap length', () => {
    const confident = scoreEntity(candidate({ overlap: { months: 12, confidence: 1 } }), cfg).probability;
    const unsure = scoreEntity(candidate({ overlap: { months: 12, confidence: 0.4 } }), cfg).probability;
    expect(confident).toBeGreaterThan(unsure);
  });

  it('scores an unknown size above a confirmed huge entity — unresolvable is uncertainty, not hugeness', () => {
    const unknown = scoreEntity(candidate({ sizeEst: null }), cfg).probability;
    const huge = scoreEntity(candidate({ sizeEst: 5000 }), cfg).probability;
    expect(unknown).toBeGreaterThan(huge);
  });

  it('keeps a small-entity sequential edge above the display floor, and a huge-entity one below it', () => {
    const sequential = (entityKind: EntityKind, sizeEst: number) =>
      candidate({
        entityKind,
        from: affiliation({ entityKind, interval: { start: knownAt(2017, 1), end: knownAt(2019, 1) } }),
        to: affiliation({ entityKind, interval: { start: knownAt(2020, 1), end: currentEnd } }),
        overlap: { months: 0, confidence: 1 },
        gapMonths: 12,
        sizeEst,
        endedYearsAgo: 2,
      });

    const DISPLAY_FLOOR = 0.15;
    const small = scoreEntity(sequential('company_cohort', 8), cfg).probability;
    const huge = scoreEntity(sequential('company', 5000), cfg).probability;
    expect(small).toBeGreaterThan(DISPLAY_FLOOR);
    expect(huge).toBeLessThan(DISPLAY_FLOOR);
  });

  it('clamps at edge_clamp when every factor is at its maximum', () => {
    const c = candidate({
      entityKind: 'military_unit',
      from: affiliation({
        entityKind: 'military_unit',
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'manager', confidence: 1 },
        location: { city: 'SF', region: null, country: 'US' },
      }),
      to: affiliation({
        entityKind: 'military_unit',
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'lead', confidence: 1 },
        location: { city: 'SF', region: null, country: 'US' },
      }),
      overlap: { months: 40, confidence: 1 },
      gapMonths: 0,
      sizeEst: 5,
      endedYearsAgo: 0,
    });
    const edge = scoreEntity(c, cfg);
    expect(edge.probability).toBe(cfg.edgeClamp);
  });

  it('keeps probability above zero when every factor is at its minimum', () => {
    const c = candidate({
      entityKind: 'school',
      from: affiliation({
        entityKind: 'school',
        function: { value: 'sales', confidence: 1 },
        seniority: { value: 'ic', confidence: 1 },
        location: { city: 'SF', region: null, country: 'US' },
      }),
      to: affiliation({
        entityKind: 'school',
        function: { value: 'legal', confidence: 1 },
        seniority: { value: 'cxo', confidence: 1 },
        location: { city: 'Tokyo', region: null, country: 'JP' },
      }),
      overlap: { months: 1, confidence: 0.01 },
      gapMonths: null,
      sizeEst: 5000,
      endedYearsAgo: 20,
    });
    const edge = scoreEntity(c, cfg);
    expect(edge.probability).toBeGreaterThan(0);
  });
});

describe('scoreArtifact', () => {
  function patentAffiliation(): Affiliation {
    return affiliation({
      entityKind: 'artifact',
      artifactKind: 'patent',
      sizeEst: null,
      sizeBasis: null,
      interval: { start: knownAt(2019), end: knownAt(2019) },
    });
  }

  it('returns the configured floor for the artifact kind, bypassing the multiplier chain', () => {
    const c = candidate({
      entityKind: 'artifact',
      from: patentAffiliation(),
      to: patentAffiliation(),
      sizeEst: null,
      overlap: { months: 0, confidence: 0.1 },
      gapMonths: null,
      endedYearsAgo: null,
    });
    const edge = scoreArtifact(c, cfg);
    expect(edge.probability).toBe(cfg.artifact.patent);
    expect(edge.evidence.kind).toBe('artifact');
    if (edge.evidence.kind === 'artifact') {
      expect(edge.evidence.artifactKind).toBe('patent');
      expect(edge.evidence.year).toBe(2019);
    }
  });

  it('throws for a non-artifact candidate', () => {
    expect(() => scoreArtifact(candidate(), cfg)).toThrow();
  });

  it('throws when neither affiliation has an artifactKind', () => {
    const c = candidate({
      entityKind: 'artifact',
      from: affiliation({ entityKind: 'artifact', artifactKind: null }),
      to: affiliation({ entityKind: 'artifact', artifactKind: null }),
    });
    expect(() => scoreArtifact(c, cfg)).toThrow();
  });

  it('sits every artifact floor above every entity base rate', () => {
    const floors = Object.values(cfg.artifact);
    const bases = Object.values(cfg.base);
    expect(Math.min(...floors)).toBeGreaterThan(Math.max(...bases));
  });
});

describe('investor reach — how far an investor relationship goes into a company', () => {
  // An investor sits across the table from founders and the exec team. Nothing here could
  // tell that apart from reaching an engineering manager three levels down, because an
  // investor role plus any counterparty at the same company produced the same twelve-person
  // cohort whoever the counterparty was. Live: Bussgang as an INVESTOR in Codecademy matched
  // its ENGINEERING MANAGER at 0.30, identical to Bussgang as a BOARD MEMBER at edX matched
  // to its Chief Data Scientist. Only the second is a relationship.
  const investorTo = (seniority: Seniority, sizeEst = 5000): number => scoreEntity(candidate({
    sizeEst,
    from: affiliation({ roleRaw: 'Investor', seniority: null }),
    to: affiliation({ roleRaw: 'Engineering Manager', seniority: { value: seniority, confidence: 1 } }),
  }), cfg).probability;

  it('reaches a founder or CXO at full strength', () => {
    expect(investorTo('cxo')).toBeGreaterThan(investorTo('vp'));
    expect(investorTo('founder')).toBeGreaterThan(investorTo('director'));
  });

  it('falls off steeply down the ladder', () => {
    expect(investorTo('vp')).toBeGreaterThan(investorTo('director'));
    expect(investorTo('director')).toBeGreaterThan(investorTo('manager'));
    expect(investorTo('manager')).toBeGreaterThan(investorTo('ic'));
  });

  it('discounts an engineering manager to a fraction of a CXO at a LARGE company', () => {
    expect(investorTo('manager', 20_000) / investorTo('cxo', 20_000)).toBeLessThan(0.4);
  });

  it('softens the discount at a small company, where an investor knows everyone', () => {
    // The premise — an investor knows the exec team and not the middle — is a fact about BIG
    // organisations. A director at a 420-person company is two rungs from the CEO and in the
    // room. The first version ignored size and deleted a genuine lead to prove it: a board
    // member at edX (420 people) matched to its head of data science fell below the floor.
    const bigRatio = investorTo('director', 20_000) / investorTo('cxo', 20_000);
    const smallRatio = investorTo('director', 420) / investorTo('cxo', 420);
    expect(smallRatio).toBeGreaterThan(bigRatio);
    expect(smallRatio).toBeGreaterThan(0.6);
  });

  it('leaves two fund colleagues at full strength via their null seniority', () => {
    // "Partner / Principal" at Samaipata is two fund colleagues, and `isInvestorRole`
    // recognises the first title but not the second — so the match LOOKS asymmetric. What
    // saves it is that investment roles carry a null seniority by design, and a null means no
    // penalty. This is the hop fund-to-fund routing depends on.
    const peers = scoreEntity(candidate({
      from: affiliation({ roleRaw: 'Partner', seniority: null }),
      to: affiliation({ roleRaw: 'Principal', seniority: null }),
    }), cfg);
    const oneSided = scoreEntity(candidate({
      from: affiliation({ roleRaw: 'Partner', seniority: null }),
      to: affiliation({ roleRaw: 'Software Engineer', seniority: { value: 'ic', confidence: 1 } }),
    }), cfg);
    expect(peers.factors.investorReach).toBe(1);
    expect(peers.probability).toBeGreaterThan(oneSided.probability);
  });

  it('does not touch a pair with no investor on either side', () => {
    const plain = scoreEntity(candidate({
      from: affiliation({ roleRaw: 'Software Engineer' }),
      to: affiliation({ roleRaw: 'Engineering Manager' }),
    }), cfg);
    expect(plain.factors.investorReach).toBe(1);
  });
});

describe('co-location, and only within a shared employer', () => {
  const at = (city: string | null, kind: EntityKind = 'company') => candidate({
    entityKind: kind,
    from: affiliation({ entityKind: kind, location: city === null ? null : { city, region: null, country: null } }),
    to: affiliation({ entityKind: kind, location: city === null ? null : { city, region: null, country: null } }),
  });

  it('rewards the same city and penalises different ones', () => {
    // Salesforce has 88,719 people, and nothing could distinguish an account executive in San
    // Francisco from a solution engineer in Dublin — both scored simply as "at Salesforce".
    const same = scoreEntity(at('dublin'), cfg).probability;
    const diff = scoreEntity(candidate({
      from: affiliation({ location: { city: 'san francisco', region: null, country: null } }),
      to: affiliation({ location: { city: 'dublin', region: null, country: null } }),
    }), cfg).probability;
    expect(same).toBeGreaterThan(diff);
  });

  it('is neutral when either side is silent, never a penalty', () => {
    // 30% of positions carry no location. Charging them for the provider's silence would
    // repeat the unknown-size mistake.
    expect(scoreEntity(at(null), cfg).factors.location).toBe(1);
  });

  it('does NOT fire on a school, where it would be circular', () => {
    // Everyone at one campus is in one city, so the factor would hand a flat boost to every
    // classmate pair for a fact the school already implies.
    expect(scoreEntity(at('chennai', 'school'), cfg).factors.location).toBe(1);
  });

  it('does NOT fire on a cohort, which is distributed by construction', () => {
    // A board or investor group convenes periodically and its members fly in. Two Flybridge
    // partners in Boston and New York certainly know each other. When the factor was first
    // applied to cohorts, all seven leads it pushed below the floor were investor hops.
    const spread = scoreEntity(candidate({
      entityKind: 'company_cohort',
      from: affiliation({ entityKind: 'company_cohort', location: { city: 'boston', region: null, country: null } }),
      to: affiliation({ entityKind: 'company_cohort', location: { city: 'new york', region: null, country: null } }),
    }), cfg);
    expect(spread.factors.location).toBe(1);
  });

  it('fires on a function slice, which is usually the edge that scores', () => {
    expect(scoreEntity(at('dublin', 'company_function'), cfg).factors.location)
      .toBeGreaterThan(1);
  });
});
