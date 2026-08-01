import { describe, it, expect } from 'vitest';
import type { Affiliation, Entity, Person } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import { demoteFalseInvestorCohorts, scaleCohortSizes } from '../../src/normalize/cohorts.js';

function aff(o: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: 'company:name:x', entityKind: 'company', entityNameRaw: 'X', roleRaw: 'Engineer',
    function: null, seniority: null, location: null, sizeEst: null, sizeBasis: null,
    artifactKind: null, interval: { start: knownAt(2020, 1), end: currentEnd }, ...o,
  };
}
function person(affiliations: Affiliation[]): Person {
  return {
    id: 'p', linkedinId: null, linkedinSlug: 'p', linkedinUrlRaw: null, name: 'P',
    side: 'internal', sources: [], possibleDuplicate: null, affiliations, recommendations: [],
    fetchedAt: '2026-08-01T00:00:00.000Z',
  };
}
function ent(id: string, o: Partial<Entity> = {}): Entity {
  return { id, kind: 'company', name: id, domain: null, headcountCurrent: null, parentEntityId: null, aliases: [], ...o };
}

const cohortAt = (parent: string, role: string) => aff({
  entityId: `company_cohort:company:name:${parent}|investors and board`,
  entityKind: 'company_cohort', entityNameRaw: `${parent} Investors and Board`,
  roleRaw: role, sizeEst: 12, sizeBasis: 'title_cohort',
});

describe('demoteFalseInvestorCohorts', () => {
  it('drops a bare-Partner cohort at a large consultancy', () => {
    // Two Oliver Wyman partners — a consultancy of ~7,000 — scored 0.85 and ranked FIRST on
    // "Both at Oliver Wyman Investors and Board · ~12 people · Partner / Senior Partner".
    const entities = new Map([['company:name:oliverwyman', ent('company:name:oliverwyman', {
      industries: ['management consulting'], headcountCurrent: 7000,
    })]]);
    const out = demoteFalseInvestorCohorts([person([cohortAt('oliverwyman', 'Senior Partner')])], entities);
    expect(out[0]!.affiliations).toHaveLength(0);
  });

  it('keeps a bare-Partner cohort at an actual fund', () => {
    // A fund's staff really are just "Partner at Samaipata" — the case that made investor
    // detection worth building.
    const entities = new Map([['company:name:samaipata', ent('company:name:samaipata', {
      industries: ['venture capital and private equity principals'], headcountCurrent: 34,
    })]]);
    const out = demoteFalseInvestorCohorts([person([cohortAt('samaipata', 'Partner')])], entities);
    expect(out[0]!.affiliations).toHaveLength(1);
  });

  it('never touches an explicit board or investor title, whatever the employer', () => {
    // A board is about ten people whether the company has fifty employees or ninety thousand,
    // so a real board seat at a huge bank must survive.
    const entities = new Map([['company:name:citi', ent('company:name:citi', {
      industries: ['banking'], headcountCurrent: 139754,
    })]]);
    for (const role of ['Board Member', 'Angel Investor', 'Seed Investor', 'Venture Partner']) {
      const out = demoteFalseInvestorCohorts([person([cohortAt('citi', role)])], entities);
      expect(out[0]!.affiliations, role).toHaveLength(1);
    }
  });

  it('keeps the cohort when the employer is unknown', () => {
    // An unresolvable employer is not evidence of anything, and silently deleting real board
    // seats would be the worse error.
    const out = demoteFalseInvestorCohorts([person([cohortAt('mystery', 'Partner')])], new Map());
    expect(out[0]!.affiliations).toHaveLength(1);
  });

  it('falls back to headcount when no industries are recorded', () => {
    const big = new Map([['company:name:big', ent('company:name:big', { headcountCurrent: 50000 })]]);
    expect(demoteFalseInvestorCohorts([person([cohortAt('big', 'Partner')])], big)[0]!.affiliations).toHaveLength(0);
    const small = new Map([['company:name:sm', ent('company:name:sm', { headcountCurrent: 30 })]]);
    expect(demoteFalseInvestorCohorts([person([cohortAt('sm', 'Partner')])], small)[0]!.affiliations).toHaveLength(1);
  });
});

describe('scaleCohortSizes', () => {
  const intern = (parent: string) => aff({
    entityId: `company_cohort:company:name:${parent}|internship`,
    entityKind: 'company_cohort', entityNameRaw: `${parent} Internship`,
    roleRaw: 'Software Engineer Intern', sizeEst: 40, sizeBasis: 'title_cohort',
  });

  it('scales an intern cohort up at a huge employer', () => {
    // Microsoft runs thousands of interns a year. A pair who were interns 39 months apart
    // scored 0.85 off a flat "~40 people".
    const entities = new Map([['company:name:microsoft', ent('company:name:microsoft', { headcountCurrent: 220_000 })]]);
    const out = scaleCohortSizes([person([intern('microsoft')])], entities, 0.02);
    expect(out[0]!.affiliations[0]!.sizeEst).toBe(4400);
  });

  it('leaves a small employer alone — the flat hint is the floor', () => {
    const entities = new Map([['company:name:tiny', ent('company:name:tiny', { headcountCurrent: 50 })]]);
    const out = scaleCohortSizes([person([intern('tiny')])], entities, 0.02);
    expect(out[0]!.affiliations[0]!.sizeEst).toBe(40);
  });

  it('never scales a board cohort — a board does not grow with the company', () => {
    const entities = new Map([['company:name:citi', ent('company:name:citi', { headcountCurrent: 139_754 })]]);
    const out = scaleCohortSizes([person([cohortAt('citi', 'Board Member')])], entities, 0.02);
    expect(out[0]!.affiliations[0]!.sizeEst).toBe(12);
  });

  it('leaves a cohort whose employer has no headcount', () => {
    expect(scaleCohortSizes([person([intern('mystery')])], new Map(), 0.02)[0]!.affiliations[0]!.sizeEst).toBe(40);
  });
});
