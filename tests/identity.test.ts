import { describe, it, expect } from 'vitest';
import { canonicalSlug, personId, matchTier, type IdentityKey } from '../src/identity.js';

describe('canonicalSlug', () => {
  it('extracts the slug from a bare url', () => {
    expect(canonicalSlug('linkedin.com/in/jane-doe-8a1')).toBe('jane-doe-8a1');
  });

  it('handles scheme, www, and a trailing slash', () => {
    expect(canonicalSlug('https://www.linkedin.com/in/jane-doe-8a1/')).toBe('jane-doe-8a1');
  });

  it('handles a locale subdomain', () => {
    expect(canonicalSlug('https://in.linkedin.com/in/jane-doe-8a1')).toBe('jane-doe-8a1');
    expect(canonicalSlug('https://uk.linkedin.com/in/jane-doe-8a1/')).toBe('jane-doe-8a1');
  });

  it('strips query params and fragments', () => {
    expect(canonicalSlug('https://www.linkedin.com/in/jane-doe-8a1?originalSubdomain=in')).toBe('jane-doe-8a1');
    expect(canonicalSlug('https://www.linkedin.com/in/jane-doe-8a1/#experience')).toBe('jane-doe-8a1');
  });

  it('lowercases', () => {
    expect(canonicalSlug('https://www.linkedin.com/in/Jane-Doe-8A1')).toBe('jane-doe-8a1');
  });

  it('handles percent-encoded slugs', () => {
    expect(canonicalSlug('https://www.linkedin.com/in/jos%C3%A9-garcia')).toBe('josé-garcia');
  });

  it('handles a scheme with no www subdomain', () => {
    expect(canonicalSlug('https://linkedin.com/in/jane-doe-8a1')).toBe('jane-doe-8a1');
    expect(canonicalSlug('http://linkedin.com/in/jane-doe-8a1')).toBe('jane-doe-8a1');
  });

  it('collapses the www and no-www forms to the same slug', () => {
    // Two sources holding the same person must dedup on slug; if one form nulls
    // out, the pair falls to name+org, which must not merge, and one person
    // becomes two ranked records.
    expect(canonicalSlug('https://linkedin.com/in/janedoe87'))
      .toBe(canonicalSlug('https://www.linkedin.com/in/janedoe87'));
  });

  it('strips legacy matrix parameters from the slug', () => {
    expect(canonicalSlug('https://www.linkedin.com/in/jsmith;jsessionid=ABC123')).toBe('jsmith');
  });

  it('rejects lookalike hosts', () => {
    expect(canonicalSlug('https://mylinkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://notlinkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://linkedin.com.evil.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://evil.com/redirect?to=linkedin.com/in/jane')).toBeNull();
  });

  it('rejects linkedin.com appearing as a path segment under another host', () => {
    // A substring match accepts these; only real host parsing rejects them.
    expect(canonicalSlug('https://example.com/linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://evil.com//linkedin.com/in/jane')).toBeNull();
  });

  it('rejects a profile url embedded in a query parameter', () => {
    expect(canonicalSlug('https://example.com/track?redirect=https://linkedin.com/in/jane'))
      .toBeNull();
  });

  it('accepts a userinfo prefix on the real host', () => {
    expect(canonicalSlug('https://user@linkedin.com/in/jane')).toBe('jane');
  });

  it('accepts a protocol-relative url', () => {
    expect(canonicalSlug('//linkedin.com/in/jane')).toBe('jane');
  });

  it('accepts an uppercase /IN/ path segment', () => {
    // Hand-entered data really does contain this; the previous regex matched it
    // case-insensitively and a refactor silently dropped that.
    expect(canonicalSlug('https://linkedin.com/IN/jane')).toBe('jane');
    expect(canonicalSlug('https://linkedin.com/In/jane')).toBe('jane');
  });

  it('fails closed on embedded control characters', () => {
    expect(canonicalSlug('https://linkedin.com/in/jane\nhttps://evil.com')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja\tne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja\rne')).toBeNull();
  });

  it('rejects non-web schemes even on the real host', () => {
    expect(canonicalSlug('ftp://linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('file://linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('ws://linkedin.com/in/jane')).toBeNull();
  });

  it('accepts a root-qualified host', () => {
    expect(canonicalSlug('https://linkedin.com./in/jane')).toBe('jane');
  });

  it('returns null for a company url', () => {
    expect(canonicalSlug('https://www.linkedin.com/company/acme')).toBeNull();
  });

  it('returns null for null, empty, and non-linkedin input', () => {
    expect(canonicalSlug(null)).toBeNull();
    expect(canonicalSlug('')).toBeNull();
    expect(canonicalSlug('https://example.com/in/jane')).toBeNull();
  });
});

describe('personId', () => {
  it('prefers the stable linkedin id', () => {
    expect(personId({ linkedinId: 'ACoAAA123', linkedinSlug: 'jane-doe', name: 'Jane', primaryOrgId: 'company:x' }))
      .toBe('li:ACoAAA123');
  });

  it('falls back to the slug', () => {
    expect(personId({ linkedinId: null, linkedinSlug: 'jane-doe', name: 'Jane', primaryOrgId: 'company:x' }))
      .toBe('slug:jane-doe');
  });

  it('falls back to name plus org', () => {
    expect(personId({ linkedinId: null, linkedinSlug: null, name: 'Jane Doe', primaryOrgId: 'company:x' }))
      .toBe('nameorg:jane doe|company:x');
  });

  it('is stable for the same slug regardless of name', () => {
    const a = personId({ linkedinId: null, linkedinSlug: 'jane-doe', name: 'Jane Doe', primaryOrgId: 'company:x' });
    const b = personId({ linkedinId: null, linkedinSlug: 'jane-doe', name: 'J. Doe', primaryOrgId: 'company:y' });
    expect(a).toBe(b);
  });

  it('throws when there is nothing identifying at all', () => {
    expect(() => personId({ linkedinId: null, linkedinSlug: null, name: '', primaryOrgId: null })).toThrow();
  });
});

describe('matchTier', () => {
  const base: IdentityKey = { linkedinId: null, linkedinSlug: null, name: 'Jane Doe', primaryOrgId: 'company:acme' };

  it('matches on linkedin id even when slugs differ', () => {
    const a = { ...base, linkedinId: 'ACoAAA1', linkedinSlug: 'jane-doe-8a1' };
    const b = { ...base, linkedinId: 'ACoAAA1', linkedinSlug: 'janedoe' };
    expect(matchTier(a, b)).toBe('linkedin_id');
  });

  it('does not match when linkedin ids differ, even if slugs agree', () => {
    const a = { ...base, linkedinId: 'ACoAAA1', linkedinSlug: 'jane-doe' };
    const b = { ...base, linkedinId: 'ACoAAA2', linkedinSlug: 'jane-doe' };
    expect(matchTier(a, b)).toBe('none');
  });

  it('matches on slug when no ids are present', () => {
    const a = { ...base, linkedinSlug: 'jane-doe' };
    const b = { ...base, linkedinSlug: 'jane-doe' };
    expect(matchTier(a, b)).toBe('slug');
  });

  it('matches on name plus org as the last resort', () => {
    expect(matchTier(base, { ...base })).toBe('name_org');
  });

  it('does not match on name alone across different orgs', () => {
    expect(matchTier(base, { ...base, primaryOrgId: 'company:other' })).toBe('none');
  });

  it('does not match different names at the same org', () => {
    expect(matchTier(base, { ...base, name: 'John Smith' })).toBe('none');
  });

  it('normalises name whitespace and case before comparing', () => {
    expect(matchTier(base, { ...base, name: '  jane   DOE ' })).toBe('name_org');
  });
});
