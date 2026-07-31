import { describe, it, expect } from 'vitest';
import { resolveCompanyFromProfile, type ResolveCompanyDeps } from '../../src/pipeline/resolve-company.js';

function deps(opts: { profile: unknown; page?: unknown; pageThrows?: boolean }): {
  d: ResolveCompanyDeps;
  pageCalls: string[][];
} {
  const pageCalls: string[][] = [];
  return {
    pageCalls,
    d: {
      harvest: {
        async profiles(_urls: string[]) {
          return [opts.profile];
        },
        async companyDetails(urls: string[]) {
          pageCalls.push(urls);
          if (opts.pageThrows === true) throw new Error('actor failed');
          return opts.page === undefined ? [] : [opts.page];
        },
      },
    },
  };
}

const PROFILE_URL = 'https://www.linkedin.com/in/jane-doe/';
const ACME_PAGE = {
  universalName: 'acme-corp-hq', name: 'Acme Corporation',
  website: 'https://acme.com/', employeeCount: 640, employeeCountRange: { start: 501, end: 1000 },
};

describe('resolveCompanyFromProfile', () => {
  it("follows the profile's own link to the company page", async () => {
    const { d, pageCalls } = deps({
      profile: {
        currentPosition: [
          { companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq' },
        ],
      },
      page: ACME_PAGE,
    });
    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(pageCalls).toEqual([['https://www.linkedin.com/company/acme-corp-hq']]);
    expect(r.domain).toBe('acme.com');
    expect(r.headcount).toBe(640);
    expect(r.matchedBy).toBe('linkedin_page');
    expect(r.confidence).toBe('high');
  });

  it('takes the page name over the name written on the profile', async () => {
    // The profile says "Acme Corp"; the page says "Acme Corporation". The page is
    // the company's own record of itself.
    const { d } = deps({
      profile: { currentPosition: [{ companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq' }] },
      page: ACME_PAGE,
    });
    expect((await resolveCompanyFromProfile(d, PROFILE_URL)).companyName).toBe('Acme Corporation');
  });

  it('reports low confidence rather than guessing when the profile has no company link', async () => {
    // A name alone cannot establish a domain, and guessing one is exactly how the
    // wrong company gets indexed: Apollo's search for "Huntd" returns "Huntd
    // Recruit", an unrelated Australian recruiting firm.
    const { d, pageCalls } = deps({ profile: { currentPosition: [{ companyName: 'Acme Corp' }] } });
    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(pageCalls).toEqual([]);
    expect(r.confidence).toBe('low');
    expect(r.matchedBy).toBe('none');
    expect(r.domain).toBe('');
    expect(r.companyName).toBe('Acme Corp');
  });

  it('reports low confidence when the page does not resolve', async () => {
    const { d } = deps({
      profile: { currentPosition: [{ companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq' }] },
    });
    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.confidence).toBe('low');
    expect(r.headcount).toBeNull();
  });

  it('reports low confidence when the page has no usable website', async () => {
    const { d } = deps({
      profile: { currentPosition: [{ companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq' }] },
      page: { universalName: 'acme-corp-hq', name: 'Acme Corporation', employeeCount: 640 },
    });
    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.confidence).toBe('low');
    expect(r.domain).toBe('');
    // The headcount is still worth returning even without a domain.
    expect(r.headcount).toBe(640);
  });

  it('falls back to the first ongoing experience entry when currentPosition is absent', async () => {
    const { d } = deps({
      profile: {
        experience: [
          { companyName: 'Old Co', companyLinkedinUrl: 'https://www.linkedin.com/company/oldco', endDate: { text: 'Mar 2020' } },
          { companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq', endDate: { text: 'Present' } },
        ],
      },
      page: ACME_PAGE,
    });
    expect((await resolveCompanyFromProfile(d, PROFILE_URL)).domain).toBe('acme.com');
  });

  it('throws when no current employer can be determined at all', async () => {
    const { d } = deps({ profile: { experience: [{ companyName: 'Old Co', endDate: { text: 'Mar 2020' } }] } });
    await expect(resolveCompanyFromProfile(d, PROFILE_URL)).rejects.toThrow(/could not determine a current company/);
  });
});
