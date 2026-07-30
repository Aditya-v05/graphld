import { describe, it, expect } from 'vitest';
import { resolveCompanyFromProfile, type ResolveCompanyDeps } from '../../src/pipeline/resolve-company.js';

function deps(opts: {
  profile: unknown;
  organizations: Array<{ name?: string | null; primary_domain?: string | null; linkedin_url?: string | null }>;
}): ResolveCompanyDeps {
  return {
    harvest: {
      async profiles(_urls: string[]) {
        return [opts.profile];
      },
    },
    apollo: {
      async searchCompanies(_name: string) {
        return { organizations: opts.organizations };
      },
    },
  };
}

const PROFILE_URL = 'https://www.linkedin.com/in/jane-doe/';

describe('resolveCompanyFromProfile — matching discipline', () => {
  it('prefers an exact LinkedIn-slug match over a candidate with a closer-looking name', async () => {
    const d = deps({
      profile: {
        currentPosition: [
          { companyName: 'Acme Corp', companyLinkedinUrl: 'https://www.linkedin.com/company/acme-corp-hq' },
        ],
      },
      organizations: [
        // Name matches exactly, but wrong company (different linkedin slug).
        { name: 'Acme Corp', primary_domain: 'acme-imposter.com', linkedin_url: 'https://www.linkedin.com/company/acme-imposter' },
        // Name differs, but this is the real company — same linkedin slug as step 1.
        { name: 'Acme Corporation Holdings', primary_domain: 'acme.com', linkedin_url: 'https://www.linkedin.com/company/acme-corp-hq' },
      ],
    });

    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.domain).toBe('acme.com');
    expect(r.matchedBy).toBe('linkedin_slug');
    expect(r.confidence).toBe('high');
  });

  it('falls back to a normalized-name match when no LinkedIn url is available', async () => {
    const d = deps({
      profile: {
        currentPosition: [{ companyName: 'Acme Corp' }], // no companyLinkedinUrl at all
      },
      organizations: [
        { name: 'Something Else Inc', primary_domain: 'else.com', linkedin_url: 'https://www.linkedin.com/company/else' },
        { name: 'Acme Corp.', primary_domain: 'acme.com', linkedin_url: 'https://www.linkedin.com/company/acme' },
      ],
    });

    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.domain).toBe('acme.com');
    expect(r.matchedBy).toBe('name');
    expect(r.confidence).toBe('high');
  });

  it('reports low confidence when neither the slug nor the name matches any candidate', async () => {
    const d = deps({
      profile: {
        currentPosition: [
          { companyName: 'Totally Unique Co', companyLinkedinUrl: 'https://www.linkedin.com/company/totally-unique' },
        ],
      },
      organizations: [
        { name: 'Unrelated Company', primary_domain: 'unrelated.com', linkedin_url: 'https://www.linkedin.com/company/unrelated' },
      ],
    });

    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.confidence).toBe('low');
    expect(r.matchedBy).toBe('none');
    expect(r.domain).toBe('unrelated.com');
  });

  it('falls back to the first experience entry whose endDate is ongoing when there is no currentPosition', async () => {
    const d = deps({
      profile: {
        experience: [
          { companyName: 'Old Job', companyLinkedinUrl: 'https://www.linkedin.com/company/old-job', endDate: { text: '2019' } },
          { companyName: 'Current Job', companyLinkedinUrl: 'https://www.linkedin.com/company/current-job', endDate: { text: 'Present' } },
        ],
      },
      organizations: [
        { name: 'Current Job', primary_domain: 'currentjob.com', linkedin_url: 'https://www.linkedin.com/company/current-job' },
      ],
    });

    const r = await resolveCompanyFromProfile(d, PROFILE_URL);
    expect(r.companyName).toBe('Current Job');
    expect(r.domain).toBe('currentjob.com');
  });

  it('rejects a profile with no currentPosition and no ongoing experience entry', async () => {
    const d = deps({
      profile: {
        experience: [
          { companyName: 'Old Job', endDate: { text: '2019' } },
        ],
      },
      organizations: [],
    });

    await expect(resolveCompanyFromProfile(d, PROFILE_URL)).rejects.toThrow(/current company/);
  });

  it('rejects when Apollo company search returns no candidates', async () => {
    const d = deps({
      profile: { currentPosition: [{ companyName: 'Nowhere Corp' }] },
      organizations: [],
    });

    await expect(resolveCompanyFromProfile(d, PROFILE_URL)).rejects.toThrow(/no candidates/);
  });
});
