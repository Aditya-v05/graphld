import { describe, it, expect } from 'vitest';
import { EntityIndex, companyUrlSegment } from '../src/entity-index.js';

describe('companyUrlSegment', () => {
  it('reads a slug and a numeric id alike', () => {
    expect(companyUrlSegment('https://www.linkedin.com/company/flybridge-capital/')).toBe('flybridge-capital');
    expect(companyUrlSegment('https://www.linkedin.com/company/601679/')).toBe('601679');
  });

  it('returns null when there is no company path', () => {
    expect(companyUrlSegment('https://www.linkedin.com/in/someone')).toBeNull();
    expect(companyUrlSegment(null)).toBeNull();
  });
});

describe('EntityIndex — the two entity joins that broke', () => {
  it('resolves a numeric company url to its page', () => {
    // Pages were matched by testing whether the candidate url CONTAINED the page's slug.
    // `/company/601679/` does not contain "northzone", so Northzone and Vestigo Ventures were
    // both rejected as "not resolvable as a fund" — the wrong answer from the right rule.
    const ix = new EntityIndex<string>();
    ix.add({ name: 'Northzone', linkedinUrl: 'https://www.linkedin.com/company/northzone/' }, 'page');
    expect(ix.find({ url: 'https://www.linkedin.com/company/601679/', name: 'Northzone' })).toBe('page');
  });

  it('resolves a display name against a slug spelling', () => {
    // Company stubs were registered under the display name while affiliations resolved from
    // the url slug, so `flybridge capital partners` never met `flybridge capital`. That hid
    // Flybridge Capital, Link Ventures and PSG — the three most valuable funds on the list.
    const ix = new EntityIndex<string>();
    ix.add({ name: 'Flybridge Capital Partners', linkedinUrl: 'https://www.linkedin.com/company/flybridge-capital/' }, 'flybridge');
    expect(ix.find({ name: 'Flybridge Capital' })).toBe('flybridge');
    expect(ix.find({ url: 'https://www.linkedin.com/company/flybridge-capital/' })).toBe('flybridge');
    expect(ix.find({ name: 'Flybridge Capital Partners' })).toBe('flybridge');
  });

  it('resolves by entity id and by domain', () => {
    const ix = new EntityIndex<string>();
    ix.add({ id: 'company:name:acme', name: 'Acme Corp', domain: 'acme.com' }, 'acme');
    expect(ix.find({ id: 'company:name:acme' })).toBe('acme');
    expect(ix.find({ domain: 'acme.com' })).toBe('acme');
    expect(ix.find({ name: 'ACME CORP' })).toBe('acme');
  });

  it('does not let a later entity steal an existing key', () => {
    const ix = new EntityIndex<string>();
    ix.add({ name: 'Acme' }, 'first');
    ix.add({ name: 'Acme' }, 'second');
    expect(ix.find({ name: 'Acme' })).toBe('first');
  });

  it('counts misses and warns on a thin join', () => {
    const ix = new EntityIndex<string>();
    ix.add({ name: 'Acme' }, 'acme');
    for (const n of ['One', 'Two', 'Three', 'Four']) ix.find({ name: n });
    const out = ix.report('company join').join('\n');
    expect(out).toContain('WARNING');
    expect(ix.stats().misses).toBe(4);
  });

  it('reports an empty query as a miss rather than throwing', () => {
    const ix = new EntityIndex<string>();
    expect(ix.find({})).toBeUndefined();
    expect(ix.stats().misses).toBe(1);
  });
});
