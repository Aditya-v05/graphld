import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENTITY_KINDS, FUNCTIONS } from '../../src/types.js';
import {
  loadScoringConfig,
  bucketFactor,
  functionRelation,
  gapFactor,
  labelFixesWindow,
} from '../../src/score/config.js';

const cfg = loadScoringConfig();

const SHIPPED = readFileSync('config/scoring.toml', 'utf8');

/**
 * Load a mutated copy of the shipped config. Mutating the real file text rather
 * than hand-writing a minimal one keeps these tests honest: a schema that only
 * ever sees a fixture cannot catch a table the shipped file has drifted away
 * from.
 */
function writeAndLoad(mutate: (raw: string) => string): ReturnType<typeof loadScoringConfig> {
  const dir = mkdtempSync(join(tmpdir(), 'graphld-cfg-'));
  try {
    const path = join(dir, 'scoring.toml');
    writeFileSync(path, mutate(SHIPPED));
    return loadScoringConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('loadScoringConfig', () => {
  it('loads with a non-empty version string, recorded on every prediction', () => {
    expect(cfg.version.length).toBeGreaterThan(0);
  });

  it('carries the clamp and champion cap (design §7.5 / §8.1)', () => {
    expect(cfg.edgeClamp).toBe(0.92);
    expect(cfg.maxPathsPerChampion).toBe(2);
  });

  it('has the named adjacent-function pairs', () => {
    expect(cfg.adjacentFunctionPairs).toContainEqual(['sales', 'marketing']);
    expect(cfg.adjacentFunctionPairs).toContainEqual(['engineering', 'product']);
  });

  it('has the corroboration weights and cap from design §8.1', () => {
    expect(cfg.corroboration.edgeWeights).toEqual([1.0, 0.7, 0.5, 0.35]);
    expect(cfg.corroboration.maxEdges).toBe(4);
  });

  it('has a base rate for every entity kind except artifact, and only those', () => {
    const expectedKinds = ENTITY_KINDS.filter((k) => k !== 'artifact').slice().sort();
    const actualKinds = Object.keys(cfg.base).sort();
    expect(actualKinds).toEqual(expectedKinds);
  });

  it('sits every artifact floor above every entity base rate — proof outranks inference', () => {
    const maxBase = Math.max(...Object.values(cfg.base));
    const minFloor = Math.min(...Object.values(cfg.artifact));
    expect(minFloor).toBeGreaterThan(maxBase);
  });
});

describe('bucketFactor', () => {
  const buckets = [
    { max: 10, factor: 2.4 },
    { max: 40, factor: 2.0 },
  ];

  it('returns the first bucket whose max is at least the value', () => {
    expect(bucketFactor(1, buckets, 0.1)).toBe(2.4);
    expect(bucketFactor(10, buckets, 0.1)).toBe(2.4);
    expect(bucketFactor(11, buckets, 0.1)).toBe(2.0);
    expect(bucketFactor(40, buckets, 0.1)).toBe(2.0);
  });

  it('falls back to `above` past the last bucket', () => {
    expect(bucketFactor(41, buckets, 0.1)).toBe(0.1);
  });

  it('matches the configured entity-size buckets at their boundaries', () => {
    expect(bucketFactor(10, cfg.entity.size.buckets, cfg.entity.size.above)).toBe(2.4);
    expect(bucketFactor(11, cfg.entity.size.buckets, cfg.entity.size.above)).toBe(2.0);
    expect(bucketFactor(2001, cfg.entity.size.buckets, cfg.entity.size.above)).toBe(0.45);
  });
});

describe('functionRelation', () => {
  it('is "same" for identical functions', () => {
    expect(functionRelation('sales', 'sales', cfg)).toBe('same');
  });

  it('is "adjacent" for a configured pair, in either order', () => {
    expect(functionRelation('sales', 'marketing', cfg)).toBe('adjacent');
    expect(functionRelation('marketing', 'sales', cfg)).toBe('adjacent');
    expect(functionRelation('engineering', 'product', cfg)).toBe('adjacent');
    expect(functionRelation('product', 'engineering', cfg)).toBe('adjacent');
  });

  it('is "distant" for an unrelated pair', () => {
    expect(functionRelation('sales', 'legal', cfg)).toBe('distant');
  });

  it('is "unknown" when either side has no derived function', () => {
    expect(functionRelation(null, 'sales', cfg)).toBe('unknown');
    expect(functionRelation('sales', null, cfg)).toBe('unknown');
    expect(functionRelation(null, null, cfg)).toBe('unknown');
  });
});

describe('gapFactor', () => {
  it('is monotonically non-increasing as the gap widens, for every size band', () => {
    const gaps = [0, 6, 24, 60, 120];
    for (const size of [20, 100, 5000]) {
      const values = gaps.map((g) => gapFactor(g, size, cfg));
      for (let i = 1; i < values.length; i++) {
        expect(values[i]!).toBeLessThanOrEqual(values[i - 1]!);
      }
    }
  });

  it('is monotonically non-decreasing as the entity shrinks, for every fixed gap', () => {
    for (const gap of [0, 6, 24, 60, 120]) {
      const small = gapFactor(gap, 20, cfg);
      const medium = gapFactor(gap, 100, cfg);
      const large = gapFactor(gap, 5000, cfg);
      expect(small).toBeGreaterThanOrEqual(medium);
      expect(medium).toBeGreaterThanOrEqual(large);
    }
  });

  it('gives an unknown size the large-band (>150) treatment', () => {
    for (const gap of [0, 6, 24, 60, 120]) {
      expect(gapFactor(gap, null, cfg)).toBe(gapFactor(gap, 5000, cfg));
    }
    expect(gapFactor(null, null, cfg)).toBe(gapFactor(null, 5000, cfg));
  });

  it('routes a null gap to its own untimed row, not the widest numeric-gap row', () => {
    // Small and medium bands: the design table gives untimed a distinct,
    // higher value than the >84-month row (0.20 vs 0.15, 0.08 vs 0.06).
    expect(gapFactor(null, 20, cfg)).not.toBe(gapFactor(121, 20, cfg));
    expect(gapFactor(null, 100, cfg)).not.toBe(gapFactor(121, 100, cfg));
    expect(gapFactor(null, 20, cfg)).toBeGreaterThan(gapFactor(121, 20, cfg));
    expect(gapFactor(null, 100, cfg)).toBeGreaterThan(gapFactor(121, 100, cfg));
    // In the large/unknown band the design table happens to give untimed
    // and >84 the same value (0.02 both) — noted as a numeric coincidence,
    // not a bug: it is still its own row, just one that ties here.
    expect(gapFactor(null, 5000, cfg)).toBe(gapFactor(121, 5000, cfg));
  });

  it('keeps the untimed row well below the "simultaneous" row in every band', () => {
    for (const size of [20, 100, 5000]) {
      expect(gapFactor(null, size, cfg)).toBeLessThan(gapFactor(0, size, cfg));
    }
  });
});

describe('function shares', () => {
  it('supplies a share for every function in the taxonomy', () => {
    // A missing entry would not fail loudly — it would size that function's
    // slice as `undefined`, and the arithmetic would silently produce NaN.
    const cfg = loadScoringConfig();
    for (const fn of FUNCTIONS) {
      expect(typeof cfg.entity.functionShare[fn]).toBe('number');
    }
  });

  it('keeps `other` at 1 so an unclassified function narrows nothing', () => {
    // Anything below 1 would let a failure to classify a title shrink the
    // denominator and manufacture closeness out of ignorance.
    expect(loadScoringConfig().entity.functionShare.other).toBe(1);
  });

  it('rejects a share outside (0, 1]', () => {
    // Zero would peg every slice of that function at the MIN_HEADCOUNT floor
    // whatever the company's size, which is fabricated closeness, not small.
    expect(() => writeAndLoad((raw) => raw.replace('engineering = 0.35', 'engineering = 0'))).toThrow();
    expect(() => writeAndLoad((raw) => raw.replace('engineering = 0.35', 'engineering = 1.5'))).toThrow();
  });

  it('rejects an unknown function name in the table', () => {
    expect(() =>
      writeAndLoad((raw) => raw.replace('engineering = 0.35', 'engineering = 0.35\nwizardry = 0.1')),
    ).toThrow();
  });

  it('rejects a table missing a function', () => {
    expect(() => writeAndLoad((raw) => raw.replace('engineering = 0.35\n', ''))).toThrow();
  });
});

describe('self-dated entity kinds', () => {
  it('covers the cohort kinds whose identity fixes the window', () => {
    // "Y Combinator S21" names a specific cohort at a specific time: two members
    // were present together by definition of membership.
    for (const k of ['accelerator_batch', 'company_cohort', 'fellowship']) {
      expect(cfg.selfDatedKinds).toContain(k);
    }
  });

  it('excludes school and program, where dates are the only evidence', () => {
    // A university spans decades and two alumni may never have overlapped, so
    // the dates are what separate a classmate from a stranger.
    expect(cfg.selfDatedKinds).not.toContain('school');
    expect(cfg.selfDatedKinds).not.toContain('program');
    expect(cfg.selfDatedKinds).not.toContain('company');
  });

  it('rejects an unknown kind in the list', () => {
    expect(() =>
      writeAndLoad((raw) => raw.replace('"accelerator_batch"', '"accelerator_batches"')),
    ).toThrow();
  });
});

describe('gapFactor is never applied to an overlapping pair', () => {
  it('charges the untimed penalty only when there is no overlap', () => {
    // The bug: gapMonths needs one side's END and the other's START to establish
    // separation, and an end date is often missing — so it returns null even for a
    // pair whose overlap was computed successfully from known start dates. That null
    // lands on the `untimed` row, 0.02 for a large entity: a 50x penalty aimed at
    // affiliations with no dates at all. Two people who overlapped at university for
    // 37 months were paying it.
    expect(gapFactor(null, null, cfg)).toBe(cfg.gap.large.untimed);
    expect(gapFactor(0, null, cfg)).toBe(cfg.gap.large.zero);
    expect(cfg.gap.large.zero / cfg.gap.large.untimed).toBeGreaterThan(20);
  });

  it('keeps zero at 1.0 in every size band, so overlap is never penalised', () => {
    for (const band of ['small', 'medium', 'large'] as const) {
      expect(cfg.gap[band].zero, band).toBe(1);
    }
  });
});

describe('labelFixesWindow', () => {
  // Self-dating is a property of the LABEL, not the entity kind. `self_dated_kinds` holds
  // `company_cohort`, which turns duration AND gap neutral — right for "Y Combinator S21",
  // whose identity IS a window, but that kind is a grab-bag which also holds generic
  // "Internship" and "Investors and Board". Conflating them switched off both penalties for
  // exactly the pairs that needed them: two EMC interns 64 months apart scored 0.39 with no
  // gap penalty, and a 2-month board overlap scored 0.20 with no duration penalty.
  it.each([
    'Y Combinator S21',
    'Techstars W2021',
    'Class of 2015',
    'Summer 2019 Internship',
    'Analyst Program 2018',
    'Winter Internship',
  ])('%s states a window', (name) => {
    expect(labelFixesWindow(name)).toBe(true);
  });

  it.each([
    'EMC Internship',
    'Investors and Board',
    'Microsoft Internship',
    'Founding Team',
    'Deloitte Internship',
  ])('%s states no window, so dates must still be judged', (name) => {
    expect(labelFixesWindow(name)).toBe(false);
  });
});

describe('duration curve — six months is a relationship', () => {
  const d = (m: number): number => bucketFactor(m, cfg.entity.duration.buckets, cfg.entity.duration.above);

  it('does not penalise six months as sub-par', () => {
    // The previous curve put 6 months at 0.75, a 25% penalty, and made TWELVE months the
    // baseline for knowing somebody. Half a year of standups and reviews makes two people
    // colleagues.
    expect(d(6)).toBeGreaterThan(0.9);
  });

  it('still discounts a two-month overlap', () => {
    // Two months is either a genuine near-miss — one arriving as the other left — or the
    // measurement floor from year-only dates.
    expect(d(2)).toBeLessThan(0.7);
  });

  it('rises monotonically and caps', () => {
    expect(d(2)).toBeLessThan(d(6));
    expect(d(6)).toBeLessThanOrEqual(d(12));
    expect(d(12)).toBeLessThan(d(24));
    expect(d(60)).toBe(d(240));
  });
});
