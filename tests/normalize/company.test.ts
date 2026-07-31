import { describe, it, expect } from 'vitest';
import { websiteToDomain, toCompanyDetails, companyEntities } from '../../src/normalize/company.js';

/** The four live shapes, verbatim from harvestapi/linkedin-company. */
const BREX = {
  universalName: 'brexhq', name: 'Brex',
  website: 'https://brex.com/', employeeCount: 1928, employeeCountRange: { start: 1001, end: 5000 },
};
const MONACO = { universalName: 'monaco-gtm', name: 'Monaco', website: 'www.monaco.com', employeeCount: 106 };
const SERVICENOW = { universalName: 'servicenow', name: 'ServiceNow', website: 'http://www.servicenow.com', employeeCount: 35296 };
const HUNTD = {
  universalName: 'huntd', name: 'Huntd',
  website: 'https://gethuntd.com/', employeeCount: 18, employeeCountRange: { start: 2, end: 10 },
};

describe('websiteToDomain', () => {
  it('reduces every live shape to a bare host', () => {
    // The field is free text a company typed into a form, so all three of these
    // are real values observed in one four-company batch.
    expect(websiteToDomain('https://brex.com/')).toBe('brex.com');
    expect(websiteToDomain('www.monaco.com')).toBe('monaco.com');
    expect(websiteToDomain('http://www.servicenow.com')).toBe('servicenow.com');
    expect(websiteToDomain('https://gethuntd.com/')).toBe('gethuntd.com');
  });

  it('strips paths, ports, queries and case', () => {
    expect(websiteToDomain('HTTPS://Brex.COM:8443/careers?x=1')).toBe('brex.com');
  });

  it('rejects anything that is not a registrable domain', () => {
    // A bare token would resolve to a bogus entity id, which is worse than none.
    for (const bad of [null, undefined, '', '   ', 'localhost', 'not a url', 'mailto:a@b.com', 'ftp://x.com', 42]) {
      expect(websiteToDomain(bad)).toBeNull();
    }
  });
});

describe('toCompanyDetails', () => {
  it('prefers employeeCount when the declared band is one of the two smallest', () => {
    // Huntd declares 2-10 while 18 profiles list it and a roster fetch returned
    // 19 real people. The smallest bands are the ones companies outgrow fastest
    // and update least, so they are not trusted as a ceiling.
    expect(toCompanyDetails(HUNTD)?.headcount).toBe(18);
  });

  it('reads the fields Apollo could not supply at all', () => {
    expect(toCompanyDetails(SERVICENOW)).toEqual({
      slug: 'servicenow', name: 'ServiceNow', domain: 'servicenow.com', headcount: 35296,
    });
  });

  it('returns null headcount rather than zero or a guess', () => {
    expect(toCompanyDetails({ universalName: 'x', name: 'X' })?.headcount).toBeNull();
    expect(toCompanyDetails({ universalName: 'x', name: 'X', employeeCount: 0 })?.headcount).toBeNull();
  });

  it('rejects a record with no identity at all', () => {
    expect(toCompanyDetails({ website: 'https://x.com' })).toBeNull();
    expect(toCompanyDetails(null)).toBeNull();
    expect(toCompanyDetails('nope')).toBeNull();
  });
});

describe('companyEntities', () => {
  it('registers one company under both its domain id and its name id', () => {
    // The whole point: HarvestAPI positions carry no domain and resolve to
    // company:name:brex, while Apollo's carry one and resolve to
    // company:domain:brex.com. Without both keys the two ids split one company
    // and half its affiliations lose the size estimate.
    const m = companyEntities([BREX], {});
    expect(m.get('company:domain:brex.com')?.headcountCurrent).toBe(1928);
    expect(m.get('company:name:brex')?.headcountCurrent).toBe(1928);
  });

  it('covers the slug spelling too', () => {
    expect(companyEntities([BREX], {}).get('company:name:brexhq')?.headcountCurrent).toBe(1928);
  });

  it('carries the domain onto every registration', () => {
    for (const e of companyEntities([BREX], {}).values()) expect(e.domain).toBe('brex.com');
  });

  it('handles a batch without letting one company displace another', () => {
    const m = companyEntities([BREX, MONACO, SERVICENOW, HUNTD], {});
    expect(m.get('company:domain:brex.com')?.headcountCurrent).toBe(1928);
    expect(m.get('company:domain:monaco.com')?.headcountCurrent).toBe(106);
    expect(m.get('company:domain:servicenow.com')?.headcountCurrent).toBe(35296);
    expect(m.get('company:domain:gethuntd.com')?.headcountCurrent).toBe(18);
  });

  it('skips unusable records instead of throwing', () => {
    const m = companyEntities([null, 'nope', {}, BREX], {});
    expect(m.get('company:domain:brex.com')).toBeDefined();
  });
});


/**
 * The calibration set from scripts/calibrate-headcount.ts, verbatim. Reference is
 * Apollo's independent estimate for the companies where it falls inside LinkedIn's
 * declared band, which makes it independent of the associated-member count being
 * checked.
 */
const CALIBRATION: Array<{ name: string; low: number; high: number; ref: number; count: number }> = [
  { name: 'Linear',        low: 51,   high: 200,   ref: 71,   count: 72 },
  { name: 'Amplitude',     low: 501,  high: 1000,  ref: 740,  count: 1068 },
  { name: 'Airtable',      low: 501,  high: 1000,  ref: 940,  count: 1062 },
  { name: 'Segment',       low: 51,   high: 200,   ref: 110,  count: 114 },
  { name: 'Ramco Systems', low: 1001, high: 5000,  ref: 1800, count: 3945 },
  { name: 'Pluralsight',   low: 1001, high: 5000,  ref: 2000, count: 1835 },
  { name: 'Fivetran',      low: 1001, high: 5000,  ref: 1700, count: 1899 },
  { name: 'HackerRank',    low: 201,  high: 500,   ref: 360,  count: 2182 },
  { name: 'Algolia',       low: 501,  high: 1000,  ref: 840,  count: 939 },
  { name: 'Contentful',    low: 501,  high: 1000,  ref: 850,  count: 1045 },
  { name: 'Gong',          low: 1001, high: 5000,  ref: 1400, count: 2706 },
  { name: 'dbt Labs',      low: 501,  high: 1000,  ref: 900,  count: 1166 },
  { name: 'PlanetScale',   low: 51,   high: 200,   ref: 110,  count: 99 },
  { name: 'Hex',           low: 51,   high: 200,   ref: 170,  count: 280 },
  { name: 'Ramp',          low: 1001, high: 5000,  ref: 1600, count: 2636 },
  { name: 'Deel',          low: 5001, high: 10000, ref: 8400, count: 9715 },
  { name: 'Supabase',      low: 201,  high: 500,   ref: 390,  count: 407 },
];

function headcountFor(c: { low: number; high: number; count: number }): number {
  return toCompanyDetails({
    universalName: 'x', name: 'X',
    employeeCount: c.count,
    employeeCountRange: { start: c.low, end: c.high },
  })!.headcount!;
}

describe('headcount clamping, against the calibration set', () => {
  it('never moves a company further from its reference', () => {
    // The safety property: the clamp only ever reduces an above-band count to the
    // band's upper bound, and the reference sits inside the band, so the result is
    // still at or above the reference. It cannot overshoot.
    for (const c of CALIBRATION) {
      const before = Math.abs(c.count - c.ref);
      const after = Math.abs(headcountFor(c) - c.ref);
      expect(after, `${c.name} moved away from its reference`).toBeLessThanOrEqual(before);
    }
  });

  it('improves exactly the six above-band cases and leaves the rest alone', () => {
    const improved = CALIBRATION.filter((c) => Math.abs(headcountFor(c) - c.ref) < Math.abs(c.count - c.ref));
    expect(improved.map((c) => c.name).sort()).toEqual(
      ['Airtable', 'Amplitude', 'Contentful', 'HackerRank', 'Hex', 'dbt Labs'],
    );
  });

  it('fixes the case that caused false negatives', () => {
    // At 2182 two genuine HackerRank colleagues who overlapped for two years fell
    // below the display floor and the product reported no path at all.
    const hr = CALIBRATION.find((c) => c.name === 'HackerRank')!;
    expect(headcountFor(hr)).toBe(500);
  });

  it('does not pretend to catch an error hiding inside a wide band', () => {
    // Ramco reports 3,945 inside a declared 1001-5000 against Apollo's 1,800. A
    // 2x error fits comfortably in a 5x-wide band; this rule does not address it,
    // and the test records that rather than implying coverage.
    const ramco = CALIBRATION.find((c) => c.name === 'Ramco Systems')!;
    expect(headcountFor(ramco)).toBe(3945);
  });

  it('leaves the two smallest bands untrusted', () => {
    // Huntd: declared 2-10, 18 associated members, 19 real people counted.
    expect(toCompanyDetails({
      universalName: 'huntd', name: 'Huntd', employeeCount: 18, employeeCountRange: { start: 2, end: 10 },
    })?.headcount).toBe(18);
    // A 11-50 band is equally untrusted.
    expect(toCompanyDetails({
      universalName: 'x', name: 'X', employeeCount: 90, employeeCountRange: { start: 11, end: 50 },
    })?.headcount).toBe(90);
  });

  it('treats an open-ended top band as no constraint', () => {
    // ServiceNow's `10001+` arrives as end: null.
    expect(toCompanyDetails({
      universalName: 'servicenow', name: 'ServiceNow',
      employeeCount: 35296, employeeCountRange: { start: 10001, end: null },
    })?.headcount).toBe(35296);
  });
});
