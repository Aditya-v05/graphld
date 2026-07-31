import { describe, it, expect } from 'vitest';
import { ruleInferRole } from '../../src/normalize/roles.js';

const unitOf = (role: string): string | null => {
  const n = ruleInferRole(role).narrower;
  return n !== null && n.kind === 'company_unit' ? n.label : null;
};

describe('team extraction — a bare title that names a team', () => {
  it('extracts a discipline title with no comma or parenthetical', () => {
    // Anya Singh's SpaceX title is literally "Automation and Controls". It produced
    // no unit at all, so her team was invisible at a 20,508-person employer — where
    // the team is the only signal that can rescue a whole-company edge.
    expect(unitOf('Automation and Controls')).toBe('Automation and Controls');
    expect(unitOf('Global Markets Technology')).toBe('Global Markets Technology');
    expect(unitOf('Trust & Safety')).toBe('Trust & Safety');
  });

  it('does not turn an ordinary job title into a team', () => {
    // The rank guard. Without it every title becomes an organisational unit.
    for (const r of [
      'Software Engineer', 'Founder', 'Chief Financial Officer', 'Account Executive',
      'Senior Director', 'Product Manager', 'Intern', 'Technical Architect',
      'Sr. Channel Sales Manager', 'Co-Founder',
    ]) {
      expect(unitOf(r), r).toBeNull();
    }
  });

  it('does not turn a bare function word into a team', () => {
    // A unit is capped at NAMED_UNIT_CEILING while a function slice is sized as a
    // share of the company. At a large employer that cap understates the group by an
    // order of magnitude, and undersizing inflates the score — so a bare function
    // must stay a function.
    for (const r of ['Sales', 'Marketing', 'Engineering', 'Operations', 'Finance', 'Legal']) {
      expect(unitOf(r), r).toBeNull();
    }
  });

  it('does not treat a bare location as a team', () => {
    for (const r of ['EMEA', 'Bengaluru', 'Remote', 'APAC']) {
      expect(unitOf(r), r).toBeNull();
    }
  });
});

describe('team extraction — a tail that is really a job title', () => {
  it('rejects a comma tail naming a rank', () => {
    // Nick Voll's Oracle title yielded the tail "Strategic Partnerships Lead", which
    // became a company_unit: an organisational unit that does not exist, invented
    // from a continuation of his job title.
    expect(unitOf('Alliances, Strategic Partnerships Lead')).toBeNull();
    expect(unitOf('Sales (Regional Director)')).toBeNull();
    expect(unitOf('Engineering, Staff Engineer')).toBeNull();
  });

  it('still keeps a comma tail naming a real team', () => {
    expect(unitOf('Engineering Manager, Payments')).toBe('Payments');
    expect(unitOf('Account Executive (Strategic Accounts)')).toBe('Strategic Accounts');
    expect(unitOf('Director, Trust & Safety')).toBe('Trust & Safety');
  });

  it('still strips a location from a mixed tail', () => {
    expect(unitOf('Engineering Manager, Payments, Bengaluru')).toBe('Payments');
    expect(unitOf('VP Sales, EMEA')).toBeNull();
  });
});
