import { describe, it, expect } from 'vitest';
import { requestedSlugMap } from '../../src/normalize/harvest.js';

describe('requestedSlugMap — recovering a renamed LinkedIn profile', () => {
  // A vanity url can be changed and the old one redirects. The scraper follows the redirect
  // and returns the CURRENT slug, so a caller holding the old url cannot tie the record back
  // to the row it came from. Measured on a 4,426-row list: `gautam-vyavaharkar-b0505416` came
  // back as `gautam-vyavaharkar`. Those targets were paid for, scraped, normalised and then
  // silently dropped from every count.
  it('maps the requested slug to the one that came back', () => {
    const m = requestedSlugMap([{
      originalQuery: { query: 'http://www.linkedin.com/in/gautam-vyavaharkar-b0505416' },
      publicIdentifier: 'gautam-vyavaharkar',
      linkedinUrl: 'https://www.linkedin.com/in/gautam-vyavaharkar',
    }]);
    expect(m.get('gautam-vyavaharkar-b0505416')).toBe('gautam-vyavaharkar');
  });

  it('records nothing when the url did not change', () => {
    // Only renames are interesting; an unchanged slug would just be noise in the map.
    const m = requestedSlugMap([{
      originalQuery: { query: 'https://www.linkedin.com/in/kenilpaul' },
      publicIdentifier: 'kenilpaul',
      linkedinUrl: 'https://www.linkedin.com/in/kenilpaul',
    }]);
    expect(m.size).toBe(0);
  });

  it('falls back to publicIdentifier when no linkedinUrl is returned', () => {
    const m = requestedSlugMap([{
      originalQuery: { query: 'https://www.linkedin.com/in/old-name-123' },
      publicIdentifier: 'new-name',
    }]);
    expect(m.get('old-name-123')).toBe('new-name');
  });

  it('ignores a failure record, which carries a query but no profile', () => {
    // "Profile not found" is a genuine dead end, not a rename.
    const m = requestedSlugMap([{
      query: 'http://www.linkedin.com/in/sandra-wolf-05072021',
      error: 'Profile not found',
      originalQuery: { query: 'http://www.linkedin.com/in/sandra-wolf-05072021' },
    }]);
    expect(m.size).toBe(0);
  });

  it('handles junk without throwing', () => {
    expect(requestedSlugMap([null, 42, 'nope', {}, { originalQuery: {} }]).size).toBe(0);
  });
});
