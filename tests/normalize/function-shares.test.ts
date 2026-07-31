import { describe, it, expect } from 'vitest';
import { functionSharesFrom, companyEntities } from '../../src/normalize/company.js';
import { estimateSizes } from '../../src/normalize/unitsize.js';
import { loadScoringConfig } from '../../src/score/config.js';
import { currentEnd, knownAt, type Entity, type Function_, type Person } from '../../src/types.js';

const PRIORS = loadScoringConfig().entity.functionShare;

/** HackerRank's real `Current Function` block, verbatim (sum 2248). */
const HACKERRANK = {
  universalName: 'hackerrank', name: 'HackerRank',
  website: 'https://www.hackerrank.com/', employeeCount: 2182,
  peopleStats: [
    { statTitle: 'Locations', values: [{ title: 'India', count: 945 }] },
    {
      statTitle: 'Current Function',
      values: [
        { title: 'Engineering', count: 1000 },
        { title: 'Education', count: 234 },
        { title: 'Operations', count: 178 },
        { title: 'Information Technology', count: 149 },
        { title: 'Arts and Design', count: 126 },
        { title: 'Business Development', count: 89 },
        { title: 'Marketing', count: 82 },
        { title: 'Sales', count: 78 },
        { title: 'Human Resources', count: 60 },
        { title: 'Consulting', count: 55 },
        { title: 'Research', count: 40 },
        { title: 'Finance', count: 30 },
        { title: 'Accounting', count: 20 },
        { title: 'Product Management', count: 18 },
        { title: 'Customer Success and Support', count: 89 },
      ],
    },
  ],
};

describe('functionSharesFrom', () => {
  it('joins the LinkedIn vocabulary onto our taxonomy', () => {
    const s = functionSharesFrom(HACKERRANK)!;
    // engineering = Engineering 1000 + Information Technology 149, over the group total.
    expect(s.engineering).toBeCloseTo(1149 / 2248, 4);
    // sales = Sales 78 + Business Development 89.
    expect(s.sales).toBeCloseTo(167 / 2248, 4);
    // finance = Finance 30 + Accounting 20.
    expect(s.finance).toBeCloseTo(50 / 2248, 4);
  });

  it('normalises over the group total, so shares are inflation-proof', () => {
    // The counts are associated-member counts and carry the same alumni inflation
    // as employeeCount. A ratio is immune as long as inflation is not
    // function-specific, which is why shares are used rather than counts.
    const s = functionSharesFrom(HACKERRANK)!;
    const sum = Object.values(s).reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThan(0);
    expect(sum).toBeLessThanOrEqual(1);
  });

  it('excludes `other` while keeping its members in the denominator', () => {
    // Education 234 and Consulting 55 are real people who belong in the total but
    // are never scored as a shared function. Dropping them from the denominator
    // instead would inflate every remaining share.
    const s = functionSharesFrom(HACKERRANK)!;
    expect(s.other).toBeUndefined();
    // Education 234 + Consulting 55 map to `other`. Dropping them from the
    // denominator would lift engineering (1000 + 149 IT) from 51% to 59%.
    expect(s.engineering).toBeLessThan(1149 / (2248 - 234 - 55));
  });

  it('beats the invented prior on real data', () => {
    // The prior was a flat 35%. HackerRank measures 51%; measured across 20
    // companies the true range was 15% to 54%, which no single number covers.
    expect(functionSharesFrom(HACKERRANK)!.engineering).toBeGreaterThan(0.4);
  });

  it('returns null rather than a fabricated distribution', () => {
    for (const bad of [
      null, undefined, 'nope', {}, { peopleStats: [] }, { peopleStats: 'x' },
      { peopleStats: [{ statTitle: 'Locations', values: [{ title: 'India', count: 9 }] }] },
      { peopleStats: [{ statTitle: 'Current Function', values: [] }] },
      { peopleStats: [{ statTitle: 'Current Function', values: [{ title: 'Show me only', count: null }] }] },
    ]) {
      expect(functionSharesFrom(bad)).toBeNull();
    }
  });

  it('returns null when nothing maps, rather than dividing by zero', () => {
    // Every value is unmapped or `other`: there is no usable share, and the caller
    // must fall back to the priors.
    expect(functionSharesFrom({
      peopleStats: [{ statTitle: 'Current Function', values: [{ title: 'Consulting', count: 50 }] }],
    })).toBeNull();
  });

  it('rides along on every entity id the company registers under', () => {
    const m = companyEntities([HACKERRANK], {});
    expect(m.size).toBeGreaterThan(1);
    for (const e of m.values()) expect(e.functionShares?.engineering).toBeCloseTo(1149 / 2248, 4);
  });
});

describe('estimateSizes uses the measured share, not the prior', () => {
  const COMPANY_ID = 'company:name:hackerrank';
  const FN_ID = `company_function:${COMPANY_ID}|engineering`;

  function sizeOf(shares: Partial<Record<Function_, number>> | null): number | null {
    const entities = new Map<string, Entity>([
      [COMPANY_ID, {
        id: COMPANY_ID, kind: 'company', name: 'HackerRank', domain: 'hackerrank.com',
        headcountCurrent: 400, parentEntityId: null, aliases: [], functionShares: shares,
      }],
    ]);
    const person: Person = {
      id: 'p', linkedinId: null, linkedinSlug: null, linkedinUrlRaw: null, name: 'P',
      side: 'internal', sources: [], fetchedAt: '2026-07-31T00:00:00.000Z',
      possibleDuplicate: null, recommendations: [],
      affiliations: [{
        entityId: FN_ID, entityKind: 'company_function', entityNameRaw: 'HackerRank engineering',
        roleRaw: 'SDE', function: { value: 'engineering', confidence: 0.9 }, seniority: null,
        location: null, sizeEst: null, sizeBasis: null, artifactKind: null,
        interval: { start: knownAt(2024, 1), end: currentEnd },
      }],
    };
    return estimateSizes([person], entities, { year: 2026, month: 7 }, PRIORS)[0]!.affiliations[0]!.sizeEst;
  }

  it('reads the share off the PARENT company, not the slice entity', () => {
    // The bug this pins. A slice's own id is company_function:<parent>|engineering,
    // so looking the shares up on its own entity finds nothing and silently falls
    // back to the prior. Caught only by checking a live score: HackerRank's
    // engineering slice stayed at 400*0.35 when the measured share was 0.51.
    expect(sizeOf({ engineering: 0.51 })).toBe(Math.round(400 * 0.51));
  });

  it('falls back to the configured prior when the page carried no distribution', () => {
    expect(sizeOf(null)).toBe(Math.round(400 * PRIORS.engineering));
  });

  it('ignores a zero or missing share rather than collapsing the slice', () => {
    expect(sizeOf({ sales: 0.2 })).toBe(Math.round(400 * PRIORS.engineering));
    expect(sizeOf({ engineering: 0 })).toBe(Math.round(400 * PRIORS.engineering));
  });
});

describe('an unmapped function is safe, not silent', () => {
  it('keeps unmapped people in the denominator', () => {
    // The property an earlier comment got backwards. Kaiser Permanente's workforce
    // is 49% "Healthcare Services"; if that dropped out of the denominator, every
    // other share would roughly double. Counts are summed before the map is
    // consulted, so anything unrecognised behaves exactly like `other`.
    const s = functionSharesFrom({
      peopleStats: [{ statTitle: 'Current Function', values: [
        { title: 'Some Function LinkedIn Invented Yesterday', count: 50 },
        { title: 'Engineering', count: 25 },
        { title: 'Operations', count: 25 },
      ] }],
    })!;
    expect(s.engineering).toBeCloseTo(0.25, 4);
    expect(Object.values(s).reduce((a, b) => a + b, 0)).toBeCloseTo(0.5, 4);
  });

  it('maps purchasing to operations and healthcare services to other', () => {
    const s = functionSharesFrom({
      peopleStats: [{ statTitle: 'Current Function', values: [
        { title: 'Purchasing', count: 10 },
        { title: 'Healthcare Services', count: 40 },
        { title: 'Operations', count: 10 },
        { title: 'Engineering', count: 40 },
      ] }],
    })!;
    expect(s.operations).toBeCloseTo(0.2, 4); // purchasing 10 + operations 10, over 100
    expect(s.engineering).toBeCloseTo(0.4, 4);
  });
});
