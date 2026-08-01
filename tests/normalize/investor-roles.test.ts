import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isInvestorRole, ruleInferRole, inferRoles, INVESTOR_GROUP_SIZE_HINT } from '../../src/normalize/roles.js';
import { LlmClient } from '../../src/providers/llm.js';
import { DiskCache } from '../../src/providers/cache.js';

/**
 * Real role strings from real rosters. Sean Dalton sits on Layerup's ten-person
 * roster and lists investor positions at twelve separate companies; Brex's
 * 120-person roster carries 136 investment or governance positions.
 */
const INVESTOR_ROLES = [
  'Investor', 'Seed Investor', 'Angel Investor', 'Board Member', 'Board Observer',
  'Advisory Board Member', 'Advisor', 'Limited Partner', 'Venture Partner',
  'General Partner', 'Managing Partner', 'Board of Directors',
];

const EMPLOYMENT_ROLES = [
  'Software Engineer', 'VP Marketing', 'Chief Financial Officer', 'Founding Engineer',
  'Account Executive', 'Director of Engineering', 'Product Manager', 'SDE 1',
];

describe('isInvestorRole', () => {
  it.each(INVESTOR_ROLES)('recognises %s', (role) => {
    expect(isInvestorRole(role)).toBe(true);
  });

  it.each(EMPLOYMENT_ROLES)('does not claim %s', (role) => {
    expect(isInvestorRole(role)).toBe(false);
  });

  it('does not fire on words that merely contain a keyword', () => {
    // "Advisory" alone is not a board seat, and "partnership" is not a partner.
    for (const r of ['Partnerships Manager', 'Investment Operations Analyst', 'Onboarding Specialist']) {
      expect(isInvestorRole(r), r).toBe(false);
    }
  });
});

describe('ruleInferRole — investment and governance roles', () => {
  it('groups them into a small named cohort, not the whole company', () => {
    // "Investor at Circle" scored against Circle's headcount is a weak diffuse
    // edge. It actually means the person knows Circle's founders: a cap table is
    // order-ten people whatever the company's size.
    const f = ruleInferRole('Seed Investor');
    expect(f.narrower?.kind).toBe('company_cohort');
    expect(f.narrower?.label).toBe('Investors and Board');
    expect(f.narrower?.sizeHint).toBe(INVESTOR_GROUP_SIZE_HINT);
    expect(INVESTOR_GROUP_SIZE_HINT).toBeLessThan(30);
  });

  it('leaves seniority unknown rather than calling an investor junior', () => {
    // The harmful default. An investor has no employment rank, and labelling one
    // an IC made the seniority-distance factor discount every edge from them to a
    // founder or executive — exactly the relationship an investor has.
    expect(ruleInferRole('Investor').seniority).toBeNull();
    expect(ruleInferRole('Seed Investor').seniority).toBeNull();
    expect(ruleInferRole('Advisor').seniority).toBeNull();
  });

  it('still respects an explicit rank when the title carries one', () => {
    // "Board Member" is governance, but a title naming a real tier keeps it.
    expect(ruleInferRole('VP & Board Member').seniority?.value).toBe('vp');
    expect(ruleInferRole('Managing Partner').seniority).toBeNull();
  });

  it('takes precedence over the founding-team rule', () => {
    // "Founding Investor" is an investment relationship, not the founding team.
    expect(ruleInferRole('Founding Advisor').narrower?.label).toBe('Investors and Board');
  });

  it('leaves ordinary employment untouched', () => {
    const f = ruleInferRole('Software Engineer');
    expect(f.seniority?.value).toBe('ic');
    expect(f.narrower).toBeNull();
  });
});

describe('inferRoles — the LLM must not reinstate a rank the rules withheld', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'graphld-inv-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  /** A model that always answers "ic", which is what the real one did here. */
  function eagerLlm(): LlmClient {
    return new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async (req) => {
        const n = req.user.split('\n').length;
        return JSON.stringify({
          results: Array.from({ length: n }, (_, i) => ({
            index: i, function: 'finance', seniority: 'ic', cohortLabel: null, confidence: 0.8,
          })),
        });
      },
    });
  }

  it('leaves an investor with no seniority even when the model supplies one', async () => {
    // Found live: 39 investor cohorts on one profile all came back seniority=ic
    // despite ruleInferRole correctly returning null. The rules leave it null, that
    // null counts as a gap, the model is asked, and it answers "ic" — undoing the
    // fix. Tested through inferRoles rather than ruleInferRole because that is the
    // only level where the override is observable.
    const out = await inferRoles(
      [{ roleRaw: 'Seed Investor', entityNameRaw: 'Layerup' }, { roleRaw: 'Investor', entityNameRaw: 'Circle' }],
      eagerLlm(),
    );
    for (const f of out) expect(f.seniority).toBeNull();
  });

  it('still lets the model classify a role that genuinely has a rank', async () => {
    const out = await inferRoles([{ roleRaw: 'Zonal Coordinator', entityNameRaw: 'Acme' }], eagerLlm());
    expect(out[0]!.seniority?.value).toBe('ic');
  });
});

describe('fund titles the first version missed', () => {
  it('recognises the abbreviations and fund-manager forms', () => {
    // Conor Sheridan is "GP" at FAT Capital and "Fund Manager" at Davy. Both were
    // unrecognised, so a fund principal looked like an ordinary employee.
    for (const r of [
      'GP', 'LP', 'Fund Manager', 'Fund Partner', 'Investment Director',
      'Investment Manager', 'Investment Principal', 'Venture Partner', 'Venture Capital',
      'Partner', 'Founding Partner', 'Operating Partner', 'Pre-Seed Investor',
      'Series A Investor', 'Growth Investor', 'Board Observer',
    ]) {
      expect(isInvestorRole(r), r).toBe(true);
    }
  });

  it('does not call a go-to-market partnerships job an investment role', () => {
    // Admitting bare "partner" was necessary — a fund's staff are "Partner at
    // Samaipata", not "General Partner" — but it collides with a whole family of
    // sales titles, and calling a Channel Partner Manager an investor is worse than
    // missing a real investor.
    for (const r of [
      'Partner Manager', 'Partnerships Lead', 'Partnership Marketing Manager',
      'Channel Partner Manager', 'Strategic Partner Manager', 'Alliances Partner',
      'Technology Partner Manager', 'Reseller Partner Lead', 'Ecosystem Partner Director',
      'Partner Success Manager', 'Oracle Strategic Partnerships Lead',
    ]) {
      expect(isInvestorRole(r), r).toBe(false);
    }
  });
});
