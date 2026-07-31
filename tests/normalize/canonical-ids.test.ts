import { describe, it, expect } from 'vitest';
import { companyCanonicalIds, canonicalizeCompanyIds } from '../../src/normalize/company.js';
import { currentEnd, knownAt, type Person } from '../../src/types.js';
import { normalizeEntityName } from '../../src/entities.js';

/**
 * Two real LinkedIn pages for one company, which is what creates the split:
 * identity comes from the slug, and a large company has several pages. Measured
 * live in one run — Intel appeared as both `Intel` (sized 5,907) and
 * `Intel Corporation` (41,796), and never matched itself.
 */
const INTEL_MAIN = {
  universalName: 'intel-corporation', name: 'Intel Corporation',
  website: 'https://www.intel.com/', employeeCount: 111179,
};

function person(entityIds: string[]): Person {
  return {
    id: 'p', linkedinId: null, linkedinSlug: null, linkedinUrlRaw: null, name: 'P',
    side: 'internal', sources: [], fetchedAt: '2026-07-31T00:00:00.000Z',
    possibleDuplicate: null, recommendations: [],
    affiliations: entityIds.map((entityId) => ({
      entityId,
      entityKind: entityId.startsWith('company_function:') ? 'company_function' as const : 'company' as const,
      entityNameRaw: 'Intel', roleRaw: 'Engineer',
      function: { value: 'engineering' as const, confidence: 0.9 }, seniority: null,
      location: null, sizeEst: null, sizeBasis: null, artifactKind: null,
      interval: { start: knownAt(2020, 1), end: currentEnd },
    })),
  };
}

describe('companyCanonicalIds', () => {
  it('maps every spelling onto the domain-derived id', () => {
    const m = companyCanonicalIds([INTEL_MAIN], {});
    expect(m.get('company:domain:intel.com')).toBe('company:domain:intel.com');
    // "Intel Corporation" and the slug "intel-corporation" both normalize to
    // "intel", because `corporation` is stripped as a legal suffix — so the split
    // I originally blamed for this never existed. What canonicalisation actually
    // fixes is the Apollo/Harvest divide: Apollo discovers a company by domain and
    // yields company:domain:intel.com, while a HarvestAPI position carries no
    // domain and yields company:name:intel.
    expect(m.get('company:name:intel')).toBe('company:domain:intel.com');
  });

  it('prefers the domain, which identifies a company more stably than a page slug', () => {
    for (const v of companyCanonicalIds([INTEL_MAIN], {}).values()) {
      expect(v).toBe('company:domain:intel.com');
    }
  });

  it('does not let a second company steal a spelling the first claimed', () => {
    // Two companies sharing a spelling is a collision to leave alone, not to merge.
    const other = { universalName: 'intel-security', name: 'Intel', website: 'https://mcafee.com/', employeeCount: 5 };
    const m = companyCanonicalIds([INTEL_MAIN, other], {});
    expect(m.get('company:name:intel')).toBe('company:domain:intel.com');
  });
});

describe('canonicalizeCompanyIds', () => {
  const map = companyCanonicalIds([INTEL_MAIN], {});

  it('collapses the Apollo domain id and the Harvest name id onto one entity', () => {
    const a = canonicalizeCompanyIds([person(['company:name:intel'])], map)[0]!;
    const b = canonicalizeCompanyIds([person(['company:domain:intel.com'])], map)[0]!;
    expect(a.affiliations[0]!.entityId).toBe(b.affiliations[0]!.entityId);
    expect(a.affiliations[0]!.entityId).toBe('company:domain:intel.com');
  });

  it('rewrites a child id through its parent', () => {
    // The slice is usually the highest-scoring edge. Canonicalising the company
    // while leaving its slices split would be worse than doing neither.
    const out = canonicalizeCompanyIds([person(['company_function:company:name:intel|engineering'])], map)[0]!;
    expect(out.affiliations[0]!.entityId).toBe('company_function:company:domain:intel.com|engineering');
  });

  it('leaves an unknown company untouched', () => {
    const out = canonicalizeCompanyIds([person(['company:name:someone else'])], map)[0]!;
    expect(out.affiliations[0]!.entityId).toBe('company:name:someone else');
  });

  it('is a no-op with an empty map, returning the same array', () => {
    const input = [person(['company:name:intel'])];
    expect(canonicalizeCompanyIds(input, new Map())).toBe(input);
  });

  it('does not mutate its input', () => {
    const input = [person(['company:name:intel'])];
    const before = input[0]!.affiliations[0]!.entityId;
    canonicalizeCompanyIds(input, map);
    expect(input[0]!.affiliations[0]!.entityId).toBe(before);
  });
});

describe('a company name written as its domain', () => {
  it('normalizes to the same entity as the plain name', () => {
    // Verified live: Deepak Uppal's profile writes Salesforce as "salesforce.com",
    // which normalized to "salesforcecom" and split him from every colleague who
    // wrote "Salesforce". Six UiPath people matched Salesforce in the same run.
    expect(normalizeEntityName('salesforce.com')).toBe(normalizeEntityName('Salesforce'));
    expect(normalizeEntityName('Booking.com')).toBe('booking');
    expect(normalizeEntityName('Match.com')).toBe('match');
  });

  it('only strips a TLD from a single-token name', () => {
    // A multi-word name keeps its structure so the legal-suffix rules still apply.
    expect(normalizeEntityName('Acme.com Holdings Ltd')).toBe('acmecom');
    expect(normalizeEntityName('Dotcom Ventures')).toBe('dotcom ventures');
  });

  it('does not eat a name that merely ends in those letters', () => {
    expect(normalizeEntityName('Telco')).toBe('telco');
    expect(normalizeEntityName('Sanofi')).toBe('sanofi');
  });
});
