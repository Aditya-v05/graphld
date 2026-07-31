import { describe, it, expect } from 'vitest';
import { resolveIndexTarget, resolveLookupTarget } from '../../src/cli/resolve-targets.js';
import type { ResolvedCompany } from '../../src/pipeline/resolve-company.js';

const FAKE_RESOLVED: ResolvedCompany = {
  companyName: 'Resolved Co',
  domain: 'resolved.com',
  companyUrl: 'https://www.linkedin.com/company/resolved-co',
  confidence: 'high',
  matchedBy: 'linkedin_page',
  headcount: 640,
};

describe('resolveIndexTarget', () => {
  it('bypasses resolution entirely when both --domain and --company-url are given', async () => {
    let resolveCalls = 0;
    const target = await resolveIndexTarget(
      { me: undefined, domain: 'override.com', companyUrl: 'https://www.linkedin.com/company/override' },
      async () => { resolveCalls += 1; return FAKE_RESOLVED; },
    );
    expect(resolveCalls).toBe(0);
    expect(target.domain).toBe('override.com');
    expect(target.companyUrl).toBe('https://www.linkedin.com/company/override');
    expect(target.resolved).toBeNull();
  });

  it('resolves from --me when no override is given', async () => {
    const target = await resolveIndexTarget(
      { me: 'https://www.linkedin.com/in/jane/', domain: undefined, companyUrl: undefined },
      async () => FAKE_RESOLVED,
    );
    expect(target.domain).toBe('resolved.com');
    expect(target.companyUrl).toBe(FAKE_RESOLVED.companyUrl);
    expect(target.resolved).toEqual(FAKE_RESOLVED);
  });

  it('lets a single override win for its own field while the other is resolved', async () => {
    const target = await resolveIndexTarget(
      { me: 'https://www.linkedin.com/in/jane/', domain: 'override.com', companyUrl: undefined },
      async () => FAKE_RESOLVED,
    );
    expect(target.domain).toBe('override.com');
    expect(target.companyUrl).toBe(FAKE_RESOLVED.companyUrl);
  });

  it('rejects when neither --me nor both overrides are given', async () => {
    await expect(
      resolveIndexTarget({ me: undefined, domain: undefined, companyUrl: undefined }, async () => FAKE_RESOLVED),
    ).rejects.toThrow(/--me/);
  });
});

describe('resolveLookupTarget', () => {
  it('bypasses resolution when --domain is given', async () => {
    let resolveCalls = 0;
    const target = await resolveLookupTarget(
      'https://www.linkedin.com/in/target/',
      'override.com',
      async () => { resolveCalls += 1; return FAKE_RESOLVED; },
    );
    expect(resolveCalls).toBe(0);
    expect(target.domain).toBe('override.com');
    expect(target.resolved).toBeNull();
  });

  it('resolves the target profile when --domain is not given', async () => {
    const target = await resolveLookupTarget(
      'https://www.linkedin.com/in/target/',
      undefined,
      async () => FAKE_RESOLVED,
    );
    expect(target.domain).toBe('resolved.com');
    expect(target.resolved).toEqual(FAKE_RESOLVED);
  });
});
