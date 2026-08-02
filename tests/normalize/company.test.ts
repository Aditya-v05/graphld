import { describe, it, expect } from 'vitest';
import {
  websiteToDomain, toCompanyDetails, companyEntities, applyApolloCounts, isInvestorFirm,
} from '../../src/normalize/company.js';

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
  it('reports employeeCount unmodified, with no band clamp', () => {
    // A clamp to the declared band was calibrated, committed and reverted: its
    // reference (Apollo's estimate agreeing with the band) turned out to be one
    // stale figure counted twice. Counting HackerRank's roster directly found >=664
    // current employees against a declared band of 201-500, so the clamp was
    // pushing headcounts at least 1.8x too LOW — and undersizing inflates scores.
    expect(toCompanyDetails(HUNTD)?.headcount).toBe(18);
    expect(toCompanyDetails({
      universalName: 'hackerrank', name: 'HackerRank',
      employeeCount: 2182, employeeCountRange: { start: 201, end: 500 },
    })?.headcount).toBe(2182);
  });

  it('reads the fields Apollo could not supply at all', () => {
    expect(toCompanyDetails(SERVICENOW)).toEqual({
      slug: 'servicenow', name: 'ServiceNow', domain: 'servicenow.com', headcount: 35296,
      industries: [],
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

const HACKERRANK_PAGE = {
  universalName: 'hackerrank', name: 'HackerRank',
  website: 'https://www.hackerrank.com/', employeeCount: 2182,
  employeeCountRange: { start: 201, end: 500 },
};

describe('applyApolloCounts', () => {
  it('replaces the associated-member count with Apollo current-employee count', () => {
    // Measured: Apollo 708 against >= 664 employees actually counted from the
    // roster, where LinkedIn's employeeCount said 2182.
    const out = applyApolloCounts(companyEntities([HACKERRANK_PAGE], {}), new Map([['hackerrank.com', 708]]));
    for (const e of out.values()) expect(e.headcountCurrent).toBe(708);
  });

  it('does NOT apply employeeCount as a numeric floor', () => {
    // employeeCount is essentially always the larger of the two, because it counts
    // everyone who ever listed the company. max() would reinstate the 2182 this
    // exists to replace, so the lower Apollo figure must win.
    const out = applyApolloCounts(companyEntities([HACKERRANK_PAGE], {}), new Map([['hackerrank.com', 708]]));
    for (const e of out.values()) expect(e.headcountCurrent).toBeLessThan(2182);
  });

  it('falls back to employeeCount when Apollo has no coverage', () => {
    const out = applyApolloCounts(companyEntities([HACKERRANK_PAGE], {}), new Map());
    for (const e of out.values()) expect(e.headcountCurrent).toBe(2182);
  });

  it('ignores a zero or negative count rather than blanking the size', () => {
    for (const bad of [0, -5]) {
      const out = applyApolloCounts(companyEntities([HACKERRANK_PAGE], {}), new Map([['hackerrank.com', bad]]));
      for (const e of out.values()) expect(e.headcountCurrent).toBe(2182);
    }
  });

  it('matches on domain, so an unrelated domain does not overwrite', () => {
    const out = applyApolloCounts(companyEntities([HACKERRANK_PAGE], {}), new Map([['example.com', 9]]));
    for (const e of out.values()) expect(e.headcountCurrent).toBe(2182);
  });

  it('is a no-op on an empty count map', () => {
    const before = companyEntities([HACKERRANK_PAGE], {});
    expect(applyApolloCounts(before, new Map())).toBe(before);
  });

});

describe('websiteToDomain — subdomains', () => {
  it('reduces a subdomain to the registrable domain', () => {
    // Verified live: Microsoft's LinkedIn page points `website` at their newsroom,
    // which made `news.microsoft.com` Microsoft's entity id and would have made
    // every Apollo lookup for Microsoft miss, since Apollo keys on the registrable
    // domain. Companies routinely point this field at a newsroom or careers site.
    expect(websiteToDomain('https://news.microsoft.com')).toBe('microsoft.com');
    expect(websiteToDomain('https://careers.example.com/jobs')).toBe('example.com');
    expect(websiteToDomain('www.hackerrank.com')).toBe('hackerrank.com');
  });

  it('keeps three labels for a compound public suffix', () => {
    // Taking the last two of "acme.co.uk" would yield "co.uk", which is nobody.
    expect(websiteToDomain('https://www.acme.co.uk')).toBe('acme.co.uk');
    expect(websiteToDomain('https://shop.acme.com.au')).toBe('acme.com.au');
    expect(websiteToDomain('https://huntd.co.in')).toBe('huntd.co.in');
  });

  it('leaves an already-bare domain alone', () => {
    for (const d of ['brex.com', 'gethuntd.com', 'ramco.com', 'uselayerup.com']) {
      expect(websiteToDomain(`https://${d}/`)).toBe(d);
    }
  });
});

describe('isInvestorFirm', () => {
  const page = (industries: string[], employeeCount = 34): unknown => ({
    universalName: 'x', name: 'X', website: 'https://x.com/', employeeCount,
    industries: industries.map((name) => ({ name })),
  });

  it('accepts a fund by its own industry label, including LinkedIn variants', () => {
    // Samaipata's real label is "Venture Capital and Private Equity Principals". An
    // exact-match set missed the trailing word and skipped the one fund that held the
    // bridging board member, regressing the answer from 0.76 to nothing.
    expect(isInvestorFirm(toCompanyDetails(page(['Venture Capital and Private Equity Principals'])))).toBe(true);
    expect(isInvestorFirm(toCompanyDetails(page(['Venture Capital and Private Equity'])))).toBe(true);
    for (const i of ['Private Equity', 'Investment Management', 'Investment Banking', 'Capital Markets', 'Asset Management']) {
      expect(isInvestorFirm(toCompanyDetails(page([i]))), i).toBe(true);
    }
  });

  it('rejects the small non-funds that a size-only gate let through', () => {
    // All four passed the size check and contributed nothing: Amphora is software, Mad
    // Egg a restaurant group, La Salle a student society, Clarbi consulting.
    for (const i of [
      'Software Development', 'Education', 'Business Consulting and Services', 'Restaurants',
      'Hospitality', 'Non-profit Organizations', 'Technology, Information and Internet',
      'Staffing and Recruiting',
    ]) {
      expect(isInvestorFirm(toCompanyDetails(page([i]))), i).toBe(false);
    }
  });

  it('rejects banking and generic financial services', () => {
    // Deliberately narrow: a bank employs thousands and its staff do not share
    // portfolio boards, so admitting these reinstates the noise the gate removes.
    for (const i of ['Financial Services', 'Banking', 'Insurance']) {
      expect(isInvestorFirm(toCompanyDetails(page([i]))), i).toBe(false);
    }
  });

  it('is case-insensitive and handles a missing or empty industry list', () => {
    expect(isInvestorFirm(toCompanyDetails(page(['VENTURE CAPITAL AND PRIVATE EQUITY']))))
      .toBe(true);
    expect(isInvestorFirm(toCompanyDetails(page([])))).toBe(false);
    expect(isInvestorFirm(toCompanyDetails({ universalName: 'x', name: 'X' }))).toBe(false);
    expect(isInvestorFirm(null)).toBe(false);
  });
});

describe('a contested domain goes to the primary page', () => {
  // Several distinct LinkedIn pages can declare the same website, because an acquired
  // sub-brand keeps its own page and inherits the parent's domain. Measured: both
  // `company/salesforce` (88,719 people) and `company/exacttarget` (98, dormant since the
  // 2013 acquisition) list salesforce.com. Both resolved to `company:domain:salesforce.com`
  // and the dead page won on ordering, so Salesforce scored as a 125-person company — an
  // 8.8x inflation that put four fabricated leads into the top 24 of a live run.
  const page = (slug: string, name: string, employeeCount: number): unknown =>
    ({ universalName: slug, name, employeeCount, website: 'https://www.salesforce.com' });

  it('the slug matching the domain wins, whatever the order', () => {
    for (const order of [
      [page('salesforce', 'Salesforce', 88719), page('exacttarget', 'ExactTarget', 98)],
      [page('exacttarget', 'ExactTarget', 98), page('salesforce', 'Salesforce', 88719)],
    ]) {
      const out = companyEntities(order, {});
      expect(out.get('company:domain:salesforce.com')?.headcountCurrent).toBe(88719);
    }
  });

  it('the sub-brand still gets its own name and slug ids', () => {
    // Only the DOMAIN claim is contested. ExactTarget is a real entity and must stay findable.
    const out = companyEntities([
      page('salesforce', 'Salesforce', 88719), page('exacttarget', 'ExactTarget', 98),
    ], {});
    expect(out.get('company:name:exacttarget')?.headcountCurrent).toBe(98);
  });

  it('falls back to the larger headcount when neither slug matches the domain', () => {
    // A part cannot be bigger than its whole, so size is a structural tiebreak here.
    const out = companyEntities([
      { universalName: 'acme-emea', name: 'Acme EMEA', employeeCount: 40, website: 'https://acme.com' },
      { universalName: 'acme-global', name: 'Acme Global', employeeCount: 9000, website: 'https://acme.com' },
    ], {});
    expect(out.get('company:domain:acme.com')?.headcountCurrent).toBe(9000);
  });
});
