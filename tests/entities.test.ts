import { describe, it, expect, beforeEach } from 'vitest';
import {
  normalizeEntityName,
  resolveEntityId,
  childEntityId,
  parentOf,
  drainUnresolved,
  type AliasMap,
} from '../src/entities.js';

const ALIASES: AliasMap = {
  'google': 'company:google',
  'alphabet': 'company:google',
  'stripe': 'company:stripe',
  'jpmorgan chase': 'company:jpmorgan',
  'mit': 'school:mit',
  'massachusetts institute of technology': 'school:mit',
};

describe('normalizeEntityName', () => {
  it('lowercases and trims', () => {
    expect(normalizeEntityName('  Stripe  ')).toBe('stripe');
  });

  it('strips legal suffixes', () => {
    expect(normalizeEntityName('Google LLC')).toBe('google');
    expect(normalizeEntityName('Acme Inc.')).toBe('acme');
    expect(normalizeEntityName('Foo Corp')).toBe('foo');
    expect(normalizeEntityName('Bar Ltd')).toBe('bar');
    expect(normalizeEntityName('Baz Limited')).toBe('baz');
    expect(normalizeEntityName('Qux GmbH')).toBe('qux');
    expect(normalizeEntityName('Zed Pvt Ltd')).toBe('zed');
    expect(normalizeEntityName('Quux Private Limited')).toBe('quux');
  });

  it('strips punctuation and collapses whitespace', () => {
    expect(normalizeEntityName('J.P. Morgan   Chase & Co.')).toBe('jp morgan chase');
  });

  it('does not strip a suffix word that is part of the name', () => {
    expect(normalizeEntityName('Incorporated Research')).toBe('incorporated research');
  });

  it('leaves a non-company name untouched apart from casing', () => {
    expect(normalizeEntityName('Thiel Fellowship')).toBe('thiel fellowship');
    expect(normalizeEntityName('YC W19')).toBe('yc w19');
  });
});

describe('resolveEntityId — companies', () => {
  beforeEach(() => { drainUnresolved(); });

  it('prefers domain when present', () => {
    expect(resolveEntityId('company', { name: 'Whatever Holdings', domain: 'stripe.com' }, ALIASES))
      .toBe('company:domain:stripe.com');
  });

  it('normalises the domain', () => {
    expect(resolveEntityId('company', { name: 'x', domain: 'WWW.Stripe.com/' }, ALIASES))
      .toBe('company:domain:stripe.com');
  });

  it('falls back to the alias map', () => {
    expect(resolveEntityId('company', { name: 'Google LLC' }, ALIASES)).toBe('company:google');
    expect(resolveEntityId('company', { name: 'Alphabet' }, ALIASES)).toBe('company:google');
  });

  it('collapses variants of the same aliased name', () => {
    expect(resolveEntityId('company', { name: 'Google Inc.' }, ALIASES))
      .toBe(resolveEntityId('company', { name: 'google' }, ALIASES));
  });

  it('falls back to a name-derived id and records the miss', () => {
    const id = resolveEntityId('company', { name: 'Tiny Startup Pvt Ltd' }, ALIASES);
    expect(id).toBe('company:name:tiny startup');
    expect(drainUnresolved()).toContain('tiny startup');
  });

  it('does not collapse distinct companies with similar names', () => {
    const a = resolveEntityId('company', { name: 'Delta Airlines' }, ALIASES);
    const b = resolveEntityId('company', { name: 'Delta Dental' }, ALIASES);
    expect(a).not.toBe(b);
  });

  it('collapses a company name with and without its legal-form suffix', () => {
    // "JPMorgan Chase & Co." is the bank's registered name; profiles use both
    // forms, and splitting them means two real colleagues get no path.
    expect(resolveEntityId('company', { name: 'JPMorgan Chase & Co.' }, ALIASES))
      .toBe(resolveEntityId('company', { name: 'JPMorgan Chase' }, ALIASES));
  });

  it('collapses a bare trailing Co', () => {
    expect(resolveEntityId('company', { name: 'Acme Co' }, ALIASES))
      .toBe(resolveEntityId('company', { name: 'Acme' }, ALIASES));
  });
});

describe('resolveEntityId — other kinds', () => {
  beforeEach(() => { drainUnresolved(); });

  it('collapses a school abbreviation and its full name', () => {
    expect(resolveEntityId('school', { name: 'MIT' }, ALIASES))
      .toBe(resolveEntityId('school', { name: 'Massachusetts Institute of Technology' }, ALIASES));
  });

  it('prefixes a name-derived id with the kind', () => {
    expect(resolveEntityId('school', { name: 'Local Polytechnic' }, ALIASES))
      .toBe('school:name:local polytechnic');
    expect(resolveEntityId('fellowship', { name: 'Thiel Fellowship' }, ALIASES))
      .toBe('fellowship:name:thiel fellowship');
    expect(resolveEntityId('accelerator_batch', { name: 'YC W19' }, ALIASES))
      .toBe('accelerator_batch:name:yc w19');
    expect(resolveEntityId('military_unit', { name: '3 Para' }, ALIASES))
      .toBe('military_unit:name:3 para');
    expect(resolveEntityId('organization', { name: 'Red Cross' }, ALIASES))
      .toBe('organization:name:red cross');
  });

  it('never collides a company and a school sharing a name', () => {
    const co = resolveEntityId('company', { name: 'Ashoka' }, ALIASES);
    const sc = resolveEntityId('school', { name: 'Ashoka' }, ALIASES);
    expect(co).not.toBe(sc);
  });

  it('ignores an alias belonging to a different kind', () => {
    // 'stripe' aliases to company:stripe. Asking for a school of that name must
    // not return the company — one alias file serves every kind and is keyed by
    // name alone, so an unguarded lookup would merge unrelated entities.
    expect(resolveEntityId('school', { name: 'Stripe' }, ALIASES))
      .toBe('school:name:stripe');
  });

  it('records a cross-kind alias miss so it can be reviewed', () => {
    drainUnresolved();
    resolveEntityId('school', { name: 'Stripe' }, ALIASES);
    expect(drainUnresolved()).toContain('stripe');
  });

  it('ignores a domain for non-company kinds', () => {
    expect(resolveEntityId('school', { name: 'MIT', domain: 'mit.edu' }, ALIASES))
      .toBe('school:mit');
  });
});

describe('childEntityId and parentOf', () => {
  const parent = 'company:domain:hsbc.com';

  it('composes a child id from parent, kind, and label', () => {
    expect(childEntityId(parent, 'company_unit', 'Global Markets Technology'))
      .toBe('company_unit:company:domain:hsbc.com|global markets technology');
  });

  it('normalises the label', () => {
    expect(childEntityId(parent, 'company_unit', '  Global  Markets Technology!  '))
      .toBe(childEntityId(parent, 'company_unit', 'Global Markets Technology'));
  });

  it('distinguishes a unit from a cohort with the same label', () => {
    expect(childEntityId(parent, 'company_unit', 'APM 2017'))
      .not.toBe(childEntityId(parent, 'company_cohort', 'APM 2017'));
  });

  it('distinguishes the same label under different parents', () => {
    expect(childEntityId('company:google', 'company_cohort', 'APM 2017'))
      .not.toBe(childEntityId('company:stripe', 'company_cohort', 'APM 2017'));
  });

  it('is not equal to its own parent', () => {
    expect(childEntityId(parent, 'company_unit', 'Payments')).not.toBe(parent);
  });

  it('recovers the parent id', () => {
    const child = childEntityId(parent, 'company_unit', 'Payments');
    expect(parentOf(child)).toBe(parent);
  });

  it('recovers a parent whose own id contains colons', () => {
    const child = childEntityId('company:domain:hsbc.com', 'company_cohort', 'Grad Scheme 2016');
    expect(parentOf(child)).toBe('company:domain:hsbc.com');
  });

  it('returns null for a top-level entity id', () => {
    expect(parentOf('company:domain:stripe.com')).toBeNull();
    expect(parentOf('school:mit')).toBeNull();
  });

  it('builds a programme id under a school', () => {
    const id = childEntityId('school:mit', 'program', 'MBA 2016');
    expect(id).toBe('program:school:mit|mba 2016');
    expect(parentOf(id)).toBe('school:mit');
  });

  it('refuses to nest a child under another child', () => {
    const unit = childEntityId('company:domain:hsbc.com', 'company_unit', 'Global Markets');
    expect(() => childEntityId(unit, 'company_cohort', 'APM 2017')).toThrow(/already a child/);
  });
});
