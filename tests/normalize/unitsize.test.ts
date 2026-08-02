import { describe, it, expect } from 'vitest';
import type { Affiliation, Entity, EntityKind, Person, YearMonth } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import {
  ANNUAL_GROWTH,
  MAX_AGED_YEARS,
  NAMED_UNIT_CEILING,
  estimateHeadcountThen,
  estimateSizes,
} from '../../src/normalize/unitsize.js';
import { loadScoringConfig } from '../../src/score/config.js';

/**
 * The real shares from config/scoring.toml, not a test-local copy: these tests
 * are partly checking that the shipped table produces sane sizes.
 */
const FUNCTION_SHARES = loadScoringConfig().entity.functionShare;

const NOW: YearMonth = { year: 2026, month: 7 };

const NARROW_KINDS: EntityKind[] = [
  'company_unit',
  'company_cohort',
  'program',
  'accelerator_batch',
  'fellowship',
  'military_unit',
  'organization',
];

function entity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: 'e-default',
    kind: 'company',
    name: 'Some Entity',
    domain: null,
    headcountCurrent: 1000,
    parentEntityId: null,
    aliases: [],
    ...overrides,
  };
}

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'e-default',
    entityKind: 'company',
    entityNameRaw: 'Some Entity',
    roleRaw: 'Engineer',
    function: null,
    seniority: null,
    location: null,
    sizeEst: null,
    sizeBasis: null,
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: currentEnd },
    ...overrides,
  };
}

function person(overrides: Partial<Person> = {}): Person {
  return {
    id: 'p-default',
    linkedinId: null,
    linkedinSlug: null,
    linkedinUrlRaw: null,
    name: 'Someone',
    side: 'external',
    sources: [],
    fetchedAt: '2026-07-01T00:00:00.000Z',
    possibleDuplicate: null,
    affiliations: [affiliation()],
    recommendations: [],
    ...overrides,
  };
}

describe('estimateHeadcountThen', () => {
  it('returns null when current headcount is null', () => {
    expect(estimateHeadcountThen(null, 5)).toBeNull();
  });

  it('returns the current value when yearsAgo is null', () => {
    expect(estimateHeadcountThen(1000, null)).toBe(1000);
  });

  it('returns the current value when yearsAgo is zero (ongoing)', () => {
    expect(estimateHeadcountThen(1000, 0)).toBe(1000);
  });

  it('returns the current value when yearsAgo is negative', () => {
    expect(estimateHeadcountThen(1000, -4)).toBe(1000);
  });

  it('discounts headcount further back for more years ago', () => {
    const oneYear = estimateHeadcountThen(1000, 1)!;
    const fiveYears = estimateHeadcountThen(1000, 5)!;
    expect(oneYear).toBe(Math.round(1000 / ANNUAL_GROWTH));
    expect(fiveYears).toBe(Math.round(1000 / Math.pow(ANNUAL_GROWTH, 5)));
    expect(fiveYears).toBeLessThan(oneYear);
  });

  it('floors the aged estimate at 5', () => {
    expect(estimateHeadcountThen(10, 30)).toBe(5);
  });
});

describe('estimateSizes — companies', () => {
  it('uses current headcount as-is for an ongoing affiliation', () => {
    const e = entity({ id: 'acme', headcountCurrent: 500 });
    const p = person({ affiliations: [affiliation({ entityId: 'acme', interval: { start: knownAt(2020), end: currentEnd } })] });
    const [result] = estimateSizes([p], new Map([['acme', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBe(500);
    expect(result!.affiliations[0]!.sizeBasis).toBe('headcount_aged');
  });

  it('ages headcount backwards using the affiliation end date', () => {
    const e = entity({ id: 'acme', headcountCurrent: 1000 });
    const p = person({
      affiliations: [
        affiliation({ entityId: 'acme', interval: { start: knownAt(2018, 1), end: knownAt(2025, 7) } }),
      ],
    });
    const [result] = estimateSizes([p], new Map([['acme', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBe(Math.round(1000 / ANNUAL_GROWTH));
    expect(result!.affiliations[0]!.sizeBasis).toBe('headcount_aged');
  });

  it('does not inflate a small company toward the named-unit ceiling', () => {
    const e = entity({ id: 'tiny', kind: 'company', headcountCurrent: 20 });
    const p = person({
      affiliations: [affiliation({ entityId: 'tiny', interval: { start: knownAt(2020), end: currentEnd } })],
    });
    const [result] = estimateSizes([p], new Map([['tiny', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBe(20);
    expect(result!.affiliations[0]!.sizeBasis).toBe('headcount_aged');
  });

  it('leaves sizeEst null when the entity cannot be found', () => {
    const p = person({ affiliations: [affiliation({ entityId: 'ghost' })] });
    const [result] = estimateSizes([p], new Map(), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBeNull();
    expect(result!.affiliations[0]!.sizeBasis).toBeNull();
  });

  it('leaves sizeEst null when the entity has no headcountCurrent', () => {
    const e = entity({ id: 'acme', headcountCurrent: null });
    const p = person({ affiliations: [affiliation({ entityId: 'acme' })] });
    const [result] = estimateSizes([p], new Map([['acme', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBeNull();
  });
});

describe('estimateSizes — narrow kinds', () => {
  it.each(NARROW_KINDS)('caps %s at NAMED_UNIT_CEILING regardless of parent size', (kind) => {
    const e = entity({ id: 'unit', kind, headcountCurrent: 50_000 });
    const p = person({
      affiliations: [affiliation({ entityId: 'unit', entityKind: kind, interval: { start: knownAt(2022), end: currentEnd } })],
    });
    const [result] = estimateSizes([p], new Map([['unit', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBe(NAMED_UNIT_CEILING);
    expect(result!.affiliations[0]!.sizeBasis).toBe('kind_prior');
  });

  it('falls back to the parent entity headcount when the narrow entity has none of its own', () => {
    const parent = entity({ id: 'bigbank', kind: 'company', headcountCurrent: 50_000 });
    const unit = entity({ id: 'unit', kind: 'company_unit', headcountCurrent: null, parentEntityId: 'bigbank' });
    const p = person({
      affiliations: [
        affiliation({ entityId: 'unit', entityKind: 'company_unit', interval: { start: knownAt(2022), end: currentEnd } }),
      ],
    });
    const [result] = estimateSizes(
      [p],
      new Map([
        ['unit', unit],
        ['bigbank', parent],
      ]),
      NOW,
      FUNCTION_SHARES,
    );
    expect(result!.affiliations[0]!.sizeEst).toBe(NAMED_UNIT_CEILING);
    expect(result!.affiliations[0]!.sizeBasis).toBe('kind_prior');
  });

  it('leaves sizeEst null when neither the narrow entity nor its parent has headcount', () => {
    const parent = entity({ id: 'bigbank', kind: 'company', headcountCurrent: null });
    const unit = entity({ id: 'unit', kind: 'company_unit', headcountCurrent: null, parentEntityId: 'bigbank' });
    const p = person({ affiliations: [affiliation({ entityId: 'unit', entityKind: 'company_unit' })] });
    const [result] = estimateSizes(
      [p],
      new Map([
        ['unit', unit],
        ['bigbank', parent],
      ]),
      NOW,
      FUNCTION_SHARES,
    );
    expect(result!.affiliations[0]!.sizeEst).toBeNull();
  });
});

describe('estimateSizes — existing data and purity', () => {
  it('leaves an affiliation with an existing sizeEst untouched', () => {
    const e = entity({ id: 'acme', headcountCurrent: 999 });
    const p = person({
      affiliations: [affiliation({ entityId: 'acme', sizeEst: 42, sizeBasis: 'provider' })],
    });
    const [result] = estimateSizes([p], new Map([['acme', e]]), NOW, FUNCTION_SHARES);
    expect(result!.affiliations[0]!.sizeEst).toBe(42);
    expect(result!.affiliations[0]!.sizeBasis).toBe('provider');
  });

  it('does not mutate the input people or affiliations', () => {
    const e = entity({ id: 'acme', headcountCurrent: 1000 });
    const original = person({ affiliations: [affiliation({ entityId: 'acme' })] });
    const snapshot = JSON.parse(JSON.stringify(original));
    const result = estimateSizes([original], new Map([['acme', e]]), NOW, FUNCTION_SHARES);

    expect(original).toEqual(snapshot);
    expect(result[0]).not.toBe(original);
    expect(result[0]!.affiliations).not.toBe(original.affiliations);
    expect(result[0]!.affiliations[0]).not.toBe(original.affiliations[0]);
  });
});

describe('estimateSizes — function slices', () => {
  const COMPANY_ID = 'company:domain:big.com';
  const FN_ID = 'company_function:company:domain:big.com|engineering';

  function fnSetup(fn: 'engineering' | 'other', headcount: number | null) {
    const entities = new Map<string, Entity>([
      [COMPANY_ID, entity({ id: COMPANY_ID, kind: 'company', headcountCurrent: headcount })],
    ]);
    const aff = affiliation({
      entityId: `company_function:${COMPANY_ID}|${fn}`,
      entityKind: 'company_function',
      function: { value: fn, confidence: 0.9 },
      interval: { start: knownAt(2020, 1), end: currentEnd },
    });
    return estimateSizes([person({ affiliations: [aff] })], entities, NOW, FUNCTION_SHARES)[0]!.affiliations[0]!;
  }

  it('sizes a function as a share of the company, not the whole company', () => {
    const out = fnSetup('engineering', 1000);
    expect(out.sizeEst).toBe(Math.round(1000 * FUNCTION_SHARES.engineering));
    expect(out.sizeBasis).toBe('kind_prior');
  });

  it('does not cap a function at the named-unit ceiling', () => {
    // The distinction that motivates the separate kind: engineering at a large
    // company is genuinely several hundred people. Capping it at 120 would
    // overstate two engineers' closeness as badly as using the full headcount
    // understates it.
    const out = fnSetup('engineering', 5000);
    expect(out.sizeEst).toBeGreaterThan(NAMED_UNIT_CEILING);
    expect(out.sizeEst).toBe(Math.round(5000 * FUNCTION_SHARES.engineering));
  });

  it('lets an unclassified function narrow nothing', () => {
    // `other` must not shrink the denominator: that would manufacture closeness
    // out of a failure to classify the title.
    const out = fnSetup('other', 1000);
    expect(out.sizeEst).toBe(1000);
    expect(FUNCTION_SHARES.other).toBe(1);
  });

  it('inherits the parent headcount with no Entity record of its own', () => {
    // The latent bug this fixed. Units, cohorts and function slices are
    // synthesised from titles during extraction, while the entity map is built
    // from what the providers returned — so a child usually has no record.
    // Requiring one meant sizeEst stayed null and the affiliation fell into the
    // unknown-size bucket, discarding the term that does the discriminating.
    const out = fnSetup('engineering', 1000);
    expect(out.sizeEst).not.toBeNull();
    expect(FN_ID).toBe(`company_function:${COMPANY_ID}|engineering`);
  });

  it('still reports genuine uncertainty when the parent has no headcount', () => {
    const out = fnSetup('engineering', null);
    expect(out.sizeEst).toBeNull();
    expect(out.sizeBasis).toBeNull();
  });

  it('ages the company before taking the share', () => {
    const entities = new Map<string, Entity>([
      [COMPANY_ID, entity({ id: COMPANY_ID, kind: 'company', headcountCurrent: 1000 })],
    ]);
    const aff = affiliation({
      entityId: FN_ID,
      entityKind: 'company_function',
      function: { value: 'engineering', confidence: 0.9 },
      // Exactly ten years before NOW, so the aging factor is unambiguous.
      interval: { start: knownAt(2016, 1), end: knownAt(2016, 7) },
    });
    const out = estimateSizes([person({ affiliations: [aff] })], entities, NOW, FUNCTION_SHARES)[0]!.affiliations[0]!;
    // Growth reversed, then the engineering share of that. The order matters:
    // sharing first and aging second would give a different number, and the share
    // is of the company as it was then. Compounding is capped at MAX_AGED_YEARS,
    // so a ten-year-old affiliation is discounted by eight years, not ten.
    const aged = Math.round(1000 / Math.pow(ANNUAL_GROWTH, MAX_AGED_YEARS));
    expect(out.sizeEst).toBe(Math.round(aged * FUNCTION_SHARES.engineering));
  });
});

describe('estimateSizes — a function slice never exceeds its company', () => {
  const COMPANY_ID = 'company:domain:tiny.com';

  function sizes(headcount: number) {
    const entities = new Map<string, Entity>([
      [COMPANY_ID, entity({ id: COMPANY_ID, kind: 'company', headcountCurrent: headcount })],
    ]);
    const p = person({
      affiliations: [
        affiliation({ entityId: COMPANY_ID, entityKind: 'company', interval: { start: knownAt(2024, 1), end: currentEnd } }),
        affiliation({
          entityId: `company_function:${COMPANY_ID}|engineering`,
          entityKind: 'company_function',
          function: { value: 'engineering', confidence: 0.9 },
          interval: { start: knownAt(2024, 1), end: currentEnd },
        }),
      ],
    });
    const out = estimateSizes([p], entities, NOW, FUNCTION_SHARES)[0]!.affiliations;
    return { company: out[0]!.sizeEst!, fn: out[1]!.sizeEst! };
  }

  it.each([1, 2, 3, 4, 5, 10, 18, 500])('holds at headcount %i', (hc) => {
    // An ongoing affiliation's headcount is returned unfloored, so a 3-person
    // company stays 3 — while the slice's MIN_HEADCOUNT floor made its
    // engineering team 5, larger than the company. A bigger denominator scores
    // lower, so that inverted the narrowing at the smallest employers, where it
    // should be strongest. Caught by the batch stress harness across all 14
    // targets before it was caught here.
    const { company, fn } = sizes(hc);
    expect(fn).toBeLessThanOrEqual(company);
  });

  it('still floors the slice rather than letting it reach zero', () => {
    // exec share is 0.02, so a 100-person company would otherwise round to 2.
    const entities = new Map<string, Entity>([
      [COMPANY_ID, entity({ id: COMPANY_ID, kind: 'company', headcountCurrent: 100 })],
    ]);
    const p = person({
      affiliations: [affiliation({
        entityId: `company_function:${COMPANY_ID}|exec`,
        entityKind: 'company_function',
        function: { value: 'exec', confidence: 0.9 },
        interval: { start: knownAt(2024, 1), end: currentEnd },
      })],
    });
    expect(estimateSizes([p], entities, NOW, FUNCTION_SHARES)[0]!.affiliations[0]!.sizeEst).toBe(5);
  });
});

describe('an absorbed company is not aged backwards', () => {
  // After an acquisition the page is a shell inside the buyer and its headcount stops
  // describing the company that once existed. Aging it is backwards: the independent company
  // was almost always LARGER than the remnant, and dividing by a growth rate pushes the
  // estimate further down.
  //
  // This produced the highest-scoring lead in a 4,426-target run. NuView Systems' page reads
  // "NuView Systems (acquired by Ignite Technologies in July 2014)" with a headcount of 20;
  // aged back to 2011 that became SEVEN, the smallest bucket and the largest factor in the
  // system (2.4), and the pair scored 0.92. The model was asked for a historical figure and
  // declined, as instructed for obscure companies, so nothing caught it.
  const past = { start: knownAt(2011, 1), end: knownAt(2012, 1) };

  it('leaves the size unknown rather than inventing a tiny company', () => {
    const entities = new Map<string, Entity>([['c', {
      id: 'c', kind: 'company', name: 'NuView Systems (acquired by Ignite Technologies in July 2014)',
      domain: null, headcountCurrent: 20, parentEntityId: null, aliases: [],
    }]]);
    const [p] = estimateSizes([person({ affiliations: [affiliation({ entityId: 'c', interval: past })] })], entities, NOW, FUNCTION_SHARES);
    expect(p!.affiliations[0]!.sizeEst).toBeNull();
  });

  it('still sizes a CURRENT role there, where today\'s headcount is the right answer', () => {
    const entities = new Map<string, Entity>([['c', {
      id: 'c', kind: 'company', name: 'NuView Systems (acquired by Ignite Technologies)',
      domain: null, headcountCurrent: 20, parentEntityId: null, aliases: [],
    }]]);
    const [p] = estimateSizes([person({ affiliations: [affiliation({ entityId: 'c', interval: { start: knownAt(2024, 1), end: currentEnd } })] })], entities, NOW, FUNCTION_SHARES);
    expect(p!.affiliations[0]!.sizeEst).toBe(20);
  });

  it('treats "formerly" as a rename and ages it normally', () => {
    // A rename preserves the organisation and its headcount continuity. "Salesforce Marketing
    // Cloud (formerly ExactTarget)" is the same people under a new sign.
    const entities = new Map<string, Entity>([['c', {
      id: 'c', kind: 'company', name: 'Zillion (formerly HealthFleet, Inc.)',
      domain: null, headcountCurrent: 200, parentEntityId: null, aliases: [],
    }]]);
    const [p] = estimateSizes([person({ affiliations: [affiliation({ entityId: 'c', interval: past })] })], entities, NOW, FUNCTION_SHARES);
    expect(p!.affiliations[0]!.sizeEst).not.toBeNull();
  });
});
