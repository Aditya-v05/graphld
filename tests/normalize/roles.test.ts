import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ruleInferRole,
  inferRoles,
  ROLE_BATCH,
  drainUnclassifiedTails,
  FOUNDING_TEAM_SIZE_HINT,
  INTERNSHIP_SIZE_HINT,
  CLASS_OF_SIZE_HINT,
  ROTATIONAL_PROGRAM_SIZE_HINT,
  isInvestorRole,
  matchUnit,
} from '../../src/normalize/roles.js';
import { LlmClient } from '../../src/providers/llm.js';
import { DiskCache } from '../../src/providers/cache.js';

// Every test starts from a clean unclassified-tails log so one test's input
// can never leak into another's assertions.
beforeEach(() => { drainUnclassifiedTails(); });

describe('ruleInferRole — seniority', () => {
  it('reads founder titles as founder', () => {
    expect(ruleInferRole('Founder').seniority?.value).toBe('founder');
    expect(ruleInferRole('Co-founder').seniority?.value).toBe('founder');
  });

  it('reads chief titles and c-level acronyms as cxo', () => {
    expect(ruleInferRole('Chief Revenue Officer').seniority?.value).toBe('cxo');
    expect(ruleInferRole('CTO').seniority?.value).toBe('cxo');
    expect(ruleInferRole('Chief of Staff').seniority?.value).toBe('cxo');
  });

  it('reads vp, svp, and head-of titles as vp', () => {
    expect(ruleInferRole('VP Marketing').seniority?.value).toBe('vp');
    expect(ruleInferRole('Vice President, Sales').seniority?.value).toBe('vp');
    expect(ruleInferRole('SVP Engineering').seniority?.value).toBe('vp');
    expect(ruleInferRole('Head of Product').seniority?.value).toBe('vp');
    expect(ruleInferRole('Global Head of Risk').seniority?.value).toBe('vp');
  });

  it('reads director, manager, lead, and senior titles', () => {
    expect(ruleInferRole('Director of Sales').seniority?.value).toBe('director');
    expect(ruleInferRole('Engineering Manager').seniority?.value).toBe('manager');
    expect(ruleInferRole('Tech Lead').seniority?.value).toBe('lead');
    expect(ruleInferRole('Senior Software Engineer').seniority?.value).toBe('senior_ic');
    expect(ruleInferRole('Staff Engineer').seniority?.value).toBe('senior_ic');
  });

  it('"Senior Director" reads as director — director outranks the senior marker', () => {
    expect(ruleInferRole('Senior Director, Marketing').seniority?.value).toBe('director');
  });

  it('defaults to ic when a function is recognised but no seniority marker is present', () => {
    const facts = ruleInferRole('Software Engineer');
    expect(facts.function?.value).toBe('engineering');
    expect(facts.seniority?.value).toBe('ic');
  });

  it('leaves seniority null when neither a marker nor a recognised function is present', () => {
    expect(ruleInferRole('Zonal Coordinator, Special Projects').seniority).toBeNull();
  });
});

describe('ruleInferRole — function', () => {
  it('classifies each of the usual functions', () => {
    expect(ruleInferRole('Account Executive').function?.value).toBe('sales');
    expect(ruleInferRole('VP Marketing').function?.value).toBe('marketing');
    expect(ruleInferRole('Software Engineer').function?.value).toBe('engineering');
    expect(ruleInferRole('Product Manager').function?.value).toBe('product');
    expect(ruleInferRole('Product Designer').function?.value).toBe('design');
    expect(ruleInferRole('Data Scientist').function?.value).toBe('data');
    expect(ruleInferRole('Controller').function?.value).toBe('finance');
    expect(ruleInferRole('General Counsel').function?.value).toBe('legal');
    expect(ruleInferRole('Recruiter').function?.value).toBe('hr');
    expect(ruleInferRole('Operations Manager').function?.value).toBe('operations');
    expect(ruleInferRole('Customer Support Specialist').function?.value).toBe('support');
    expect(ruleInferRole('Chief Executive Officer').function?.value).toBe('exec');
  });

  it('returns null for an unclassifiable role string rather than guessing "other"', () => {
    expect(ruleInferRole('Zonal Coordinator, Special Projects').function).toBeNull();
  });
});

describe('ruleInferRole — cohorts: founding team', () => {
  it('"Founding Engineer" is a founding-team cohort', () => {
    const { narrower } = ruleInferRole('Founding Engineer');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'Founding Team',
      sizeHint: FOUNDING_TEAM_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });

  it('"Founding Member" is a founding-team cohort', () => {
    expect(ruleInferRole('Founding Member').narrower?.label).toBe('Founding Team');
  });

  it('"Employee #7" is a founding-team cohort', () => {
    const { narrower } = ruleInferRole('Employee #7');
    expect(narrower?.kind).toBe('company_cohort');
    expect(narrower?.label).toBe('Founding Team');
    expect(narrower?.sizeHint).toBe(FOUNDING_TEAM_SIZE_HINT);
  });

  it('"one of the first 10 employees" is a founding-team cohort', () => {
    const { narrower } = ruleInferRole('Engineer — one of the first 10 employees');
    expect(narrower?.label).toBe('Founding Team');
    expect(narrower?.sizeHint).toBe(FOUNDING_TEAM_SIZE_HINT);
  });
});

describe('ruleInferRole — cohorts: internship', () => {
  it('captures the year when present', () => {
    const { narrower } = ruleInferRole('Software Engineering Intern, Summer 2019');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'Internship 2019',
      sizeHint: INTERNSHIP_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });

  it('omits the year when absent', () => {
    const { narrower } = ruleInferRole('Marketing Intern');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'Internship',
      sizeHint: INTERNSHIP_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });

  it('recognises "co-op" and "internship" as the same marker family', () => {
    expect(ruleInferRole('Engineering Co-op').narrower?.label).toBe('Internship');
    expect(ruleInferRole('Product Internship').narrower?.label).toBe('Internship');
  });
});

describe('ruleInferRole — cohorts: class of', () => {
  it('"Class of YYYY" is a dated cohort with the year in its label', () => {
    const { narrower } = ruleInferRole('MBA, Class of 2015');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'Class of 2015',
      sizeHint: CLASS_OF_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });
});

describe('ruleInferRole — cohorts: rotational / graduate programme', () => {
  it('captures the year when present', () => {
    const { narrower } = ruleInferRole('APM 2017');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'APM 2017',
      sizeHint: ROTATIONAL_PROGRAM_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });

  it('omits the year when absent', () => {
    const { narrower } = ruleInferRole('Google APM');
    expect(narrower).toEqual({
      kind: 'company_cohort', label: 'APM',
      sizeHint: ROTATIONAL_PROGRAM_SIZE_HINT, sizeBasis: 'title_cohort',
    });
  });

  it('recognises other named programme forms', () => {
    expect(ruleInferRole('RPM 2021').narrower?.label).toBe('RPM 2021');
    expect(ruleInferRole('Analyst Program').narrower?.label).toBe('Analyst Program');
    expect(ruleInferRole('Graduate Scheme').narrower?.label).toBe('Graduate Scheme');
    expect(ruleInferRole('Management Trainee').narrower?.label).toBe('Management Trainee');
    expect(ruleInferRole('Leadership Development Program').narrower?.label).toBe('Leadership Development Program');
  });
});

describe('ruleInferRole — units', () => {
  it(
    '"Associate, Financial Sponsors Group" is a unit, not a cohort — "Financial Sponsors Group" carries no cohort marker',
    () => {
      const { narrower } = ruleInferRole('Associate, Financial Sponsors Group');
      expect(narrower).toEqual({
        kind: 'company_unit', label: 'Financial Sponsors Group',
        sizeHint: null, sizeBasis: 'kind_prior',
      });
    },
  );

  it('extracts a unit from a parenthetical', () => {
    const { narrower } = ruleInferRole('Senior Engineer (Global Markets Technology)');
    expect(narrower).toEqual({
      kind: 'company_unit', label: 'Global Markets Technology',
      sizeHint: null, sizeBasis: 'kind_prior',
    });
  });

  it('returns null when there is no comma tail or parenthetical', () => {
    expect(ruleInferRole('Software Engineer').narrower).toBeNull();
  });
});

describe('ruleInferRole — location tails are rejected, not read as units', () => {
  it('rejects a bare city', () => {
    expect(ruleInferRole('Analyst, Mumbai').narrower).toBeNull();
  });

  it('rejects a city plus country', () => {
    expect(ruleInferRole('Analyst, London, UK').narrower).toBeNull();
  });

  it('rejects "Remote"', () => {
    expect(ruleInferRole('Engineer, Remote').narrower).toBeNull();
  });
});

describe('drainUnclassifiedTails', () => {
  it('logs a tail that reduces to nothing after trimming, rather than asserting an empty unit', () => {
    const facts = ruleInferRole('Analyst,');
    expect(facts.narrower).toBeNull();
    expect(drainUnclassifiedTails()).toContain('Analyst,');
  });

  it('drains and clears, so a second call returns nothing new', () => {
    ruleInferRole('Analyst,');
    expect(drainUnclassifiedTails().length).toBeGreaterThan(0);
    expect(drainUnclassifiedTails()).toEqual([]);
  });

  it('does not log a confidently-rejected location tail', () => {
    ruleInferRole('Analyst, Mumbai');
    expect(drainUnclassifiedTails()).toEqual([]);
  });

  it('does not log a successfully classified unit or cohort', () => {
    ruleInferRole('Associate, Financial Sponsors Group');
    ruleInferRole('Founding Engineer');
    expect(drainUnclassifiedTails()).toEqual([]);
  });
});

describe('inferRoles', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'graphld-roles-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('sends every batch concurrently rather than one after the next', async () => {
    // A liveness property, and the whole point of batching: a 120-person roster
    // carries hundreds of role strings, so sequential round trips dominate the
    // wall clock. Asserting the count alone would pass against sequential code.
    let inFlight = 0;
    let peak = 0;
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return '{"results":[]}';
      },
    });

    // Unclassifiable by rules, so every one becomes a gap the model must see.
    const items = Array.from({ length: ROLE_BATCH * 3 }, (_, i) => ({
      roleRaw: `Zonal Coordinator ${i}`,
      entityNameRaw: `Acme ${i}`,
    }));
    await inferRoles(items, llm);

    expect(peak).toBe(3);
  });

  it('does not call the model when rules classify everything', async () => {
    let n = 0;
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async () => { n += 1; return '{"results":[]}'; },
    });
    const out = await inferRoles(
      [
        { roleRaw: 'VP Marketing', entityNameRaw: 'Acme' },
        { roleRaw: 'Software Engineer', entityNameRaw: 'Acme' },
      ],
      llm,
    );
    expect(n).toBe(0);
    expect(out[0]!.function?.value).toBe('marketing');
    expect(out[1]!.seniority?.value).toBe('ic');
  });

  it('calls the model only for entries the rules could not classify', async () => {
    const asked: string[] = [];
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async (req) => {
        asked.push(req.user);
        return JSON.stringify({
          results: [{ index: 0, function: 'operations', seniority: 'manager', cohortLabel: null, confidence: 0.7 }],
        });
      },
    });
    const out = await inferRoles(
      [
        { roleRaw: 'VP Marketing', entityNameRaw: 'Acme' },
        { roleRaw: 'Zonal Coordinator, Special Projects', entityNameRaw: 'Acme' },
      ],
      llm,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Zonal Coordinator');
    expect(asked[0]).not.toContain('VP Marketing');
    expect(out[1]!.function?.value).toBe('operations');
    expect(out[1]!.function?.confidence).toBeCloseTo(0.7, 5);
    expect(out[1]!.seniority?.value).toBe('manager');
  });

  it('leaves an entry null when the model declines it rather than inventing a value', async () => {
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async () => JSON.stringify({ results: [] }),
    });
    const out = await inferRoles([{ roleRaw: 'Zonal Coordinator', entityNameRaw: 'Acme' }], llm);
    expect(out[0]!.function).toBeNull();
    expect(out[0]!.seniority).toBeNull();
  });

  it('preserves input order in the output', async () => {
    const llm = new LlmClient({
      deployment: 'd', cache: new DiskCache(root),
      chat: async () => JSON.stringify({
        results: [{ index: 0, function: 'operations', seniority: 'ic', cohortLabel: null, confidence: 0.5 }],
      }),
    });
    const out = await inferRoles(
      [
        { roleRaw: 'Mystery Role', entityNameRaw: 'A' },
        { roleRaw: 'VP Sales', entityNameRaw: 'B' },
      ],
      llm,
    );
    expect(out).toHaveLength(2);
    expect(out[0]!.function?.value).toBe('operations');
    expect(out[1]!.function?.value).toBe('sales');
  });

  it('returns an empty array for empty input without calling the model', async () => {
    let n = 0;
    const llm = new LlmClient({ deployment: 'd', cache: new DiskCache(root), chat: async () => { n += 1; return '{}'; } });
    expect(await inferRoles([], llm)).toEqual([]);
    expect(n).toBe(0);
  });
});

describe('ruleInferRole — IC-track manager titles', () => {
  it('reads Product Manager as an individual contributor, not a rank', () => {
    // "manager" names the job here. Letting the generic rule claim it overstates
    // the tier and skews the seniority-distance factor in scoring.
    expect(ruleInferRole('Product Manager').seniority?.value).toBe('ic');
    expect(ruleInferRole('Program Manager').seniority?.value).toBe('ic');
    expect(ruleInferRole('Account Manager').seniority?.value).toBe('ic');
  });

  it('still lifts a senior IC-track manager', () => {
    expect(ruleInferRole('Senior Product Manager').seniority?.value).toBe('senior_ic');
    expect(ruleInferRole('Staff Product Manager').seniority?.value).toBe('senior_ic');
  });

  it('leaves a genuine people-manager title alone', () => {
    expect(ruleInferRole('Engineering Manager').seniority?.value).toBe('manager');
    expect(ruleInferRole('Sales Manager').seniority?.value).toBe('manager');
  });

  it('does not let the exception outrank a real seniority marker', () => {
    expect(ruleInferRole('Director of Product Management').seniority?.value).toBe('director');
    expect(ruleInferRole('VP, Product Manager').seniority?.value).toBe('vp');
  });
});

describe('ruleInferRole — country and region tails are never units', () => {
  it('rejects countries and regions as unit names', () => {
    // A country tail becoming a unit would cap thousands of people at ~120 and
    // inflate an edge between strangers.
    for (const tail of ['India', 'Poland', 'EMEA', 'LATAM', 'Asia Pacific', 'Nordics', 'Global']) {
      expect(ruleInferRole(`Analyst, ${tail}`).narrower, tail).toBeNull();
    }
  });

  it('still treats an unrecognised city tail as a unit, which is same-office signal', () => {
    const r = ruleInferRole('Analyst, Kraków');
    expect(r.narrower?.kind).toBe('company_unit');
  });
})

describe('professional-services partners and advisors are not investors', () => {
  // A real 4,426-row list of bank and consultancy staff had 286 rows (6.5%) trip the
  // investor test, essentially all wrongly. The damage was not a missing signal but a
  // manufactured one: an investor role becomes an "Investors and Board" cohort of 12
  // people, so two people wrongly tagged at one employer share a fake 12-person group.
  // A Merrill Lynch seasonal intern and a Financial Solutions Advisor scored 0.92 that
  // way and ranked first in the run.
  it.each([
    'Financial Solutions Advisor',
    'Financial Advisor',
    'Wealth Advisor',
    'Client Advisor',
    'Technical Advisor',
    'Tax Partner',
    'Audit Partner',
    'Advisory Partner',
    'Partner, Technology Consulting',
    'Partner - Technology Risk',
    'Partner | Technology Consulting',
  ])('%s is not an investor role', (title) => {
    expect(isInvestorRole(title)).toBe(false);
  });

  it.each([
    'Partner',
    'Venture Partner',
    'Board Member',
    'Angel Investor',
    'Seed Investor',
    'Investment Director',
    'Advisory Board Member',
  ])('%s is still an investor role', (title) => {
    expect(isInvestorRole(title)).toBe(true);
  });

  it('keeps bare "Partner", because the title alone cannot settle it', () => {
    // A fund's staff really are just "Partner at Samaipata" — the case that made investor
    // detection worth building — and "Partner" is equally the standard title at EY.
    // Disambiguating needs the employer's industry, which matchUnit does not have;
    // isInvestorFirm is applied by the expansion gate instead.
    expect(isInvestorRole('Partner')).toBe(true);
  });

  it('does not file a professional-services title into an Investors and Board cohort', () => {
    // The fake 12-person cohort is the specific harm. A consultancy partner must not land
    // in it. Landing in a real named unit instead is correct and useful: two EY people both
    // in "Technology Consulting" genuinely do share a unit.
    const consulting = matchUnit('Partner, Technology Consulting');
    expect(consulting?.label).not.toBe('Investors and Board');
    expect(consulting).toMatchObject({ kind: 'company_unit', label: 'Technology Consulting' });

    // A retail-finance advisor yields no narrower unit at all, which is right — the title
    // says nothing about which part of the bank they sit in.
    expect(matchUnit('Financial Advisor')).toBeNull();
  });
});
;
