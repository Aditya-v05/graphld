import { describe, it, expect } from 'vitest';
import { PersonIndex } from '../src/person-index.js';

/**
 * One test per identity-join bug that actually shipped. These five are the regression suite
 * for the bug CLASS, not for five unrelated defects — each produced a confident wrong answer
 * at a different call site, and each was found by accident rather than by a failing test.
 */
describe('PersonIndex — the five joins that broke', () => {
  it('1. resolves a percent-encoded slug to the decoded person', () => {
    // `split('/').pop()` left the encoding in place, so 57 targets with non-ASCII names never
    // matched and were silently unscored. Polish, Portuguese, French, Hungarian, Ukrainian.
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'grzegorz-mączka-05a89a2' }, 'Grzegorz');
    expect(ix.find('http://www.linkedin.com/in/grzegorz-m%c4%85czka-05a89a2')).toBe('Grzegorz');
    expect(ix.find('grzegorz-m%c4%85czka-05a89a2')).toBe('Grzegorz');
  });

  it('2. follows a renamed vanity url through an alias', () => {
    // A renamed profile redirects and the scraper returns the CURRENT slug, so a list holding
    // the old url cannot find its own record. 36 targets.
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'gautam-vyavaharkar' }, 'Gautam');
    expect(ix.find('gautam-vyavaharkar-b0505416')).toBeUndefined();
    ix.addAlias('gautam-vyavaharkar-b0505416', 'gautam-vyavaharkar');
    expect(ix.find('http://www.linkedin.com/in/gautam-vyavaharkar-b0505416')).toBe('Gautam');
  });

  it('3. resolves the opaque urn that engagement records carry', () => {
    // Reaction and comment records identify their actor ONLY by urn, and build a url from it:
    // "linkedin.com/in/ACoAAAKMjY8BiC...". Slug matching returned zero hits across 4,369
    // targets and looked like "this audience does not engage".
    const ix = new PersonIndex<string>();
    ix.add({ linkedinId: 'ACoAAAKMjY8BiCUWN1CZogwtwWMejMW4ag9Ifs0', linkedinSlug: 'tyler-williams' }, 'Tyler');
    expect(ix.find('ACoAAAKMjY8BiCUWN1CZogwtwWMejMW4ag9Ifs0')).toBe('Tyler');
    expect(ix.find('https://www.linkedin.com/in/ACoAAAKMjY8BiCUWN1CZogwtwWMejMW4ag9Ifs0')).toBe('Tyler');
    // ...and still by slug, so one index serves both provider shapes.
    expect(ix.find('tyler-williams')).toBe('Tyler');
  });

  it('4. accepts a full url, a bare slug, and mixed case as one identity', () => {
    const ix = new PersonIndex<string>();
    ix.add({ linkedinUrlRaw: 'https://www.linkedin.com/in/Jane-Doe/' }, 'Jane');
    for (const form of [
      'jane-doe', 'Jane-Doe', 'https://www.linkedin.com/in/jane-doe',
      'http://linkedin.com/in/JANE-DOE/', 'www.linkedin.com/in/jane-doe',
    ]) expect(ix.find(form), form).toBe('Jane');
  });

  it('5. never lets a later duplicate steal an existing key', () => {
    // A silent redirect of an established person is worse than a missing record.
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'shared' }, 'first');
    ix.add({ linkedinSlug: 'shared' }, 'second');
    expect(ix.find('shared')).toBe('first');
  });
});

describe('PersonIndex — a miss must not look like an absence', () => {
  // This is the half that made the five bugs survive. Nothing ever said "I looked up 4,426
  // people and resolved 4,312"; the 114 simply vanished into a count nobody questioned.
  it('counts lookups, hits and misses', () => {
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'a' }, 'A');
    ix.find('a'); ix.find('b'); ix.find('c');
    const s = ix.stats();
    expect(s.lookups).toBe(3);
    expect(s.hits).toBe(1);
    expect(s.misses).toBe(2);
  });

  it('warns when the hit rate is implausibly low', () => {
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'a' }, 'A');
    for (const k of ['x', 'y', 'z', 'w']) ix.find(k);
    const out = ix.report('targets').join('\n');
    expect(out).toContain('WARNING');
    expect(out).toContain('key mismatch');
  });

  it('stays quiet when the join is healthy', () => {
    const ix = new PersonIndex<string>();
    ix.add({ linkedinSlug: 'a' }, 'A');
    ix.find('a'); ix.find('a'); ix.find('a');
    expect(ix.report('targets').join('\n')).not.toContain('WARNING');
  });

  it('names the unresolved identifiers, so the cause is diagnosable', () => {
    const ix = new PersonIndex<string>();
    ix.find('some-missing-person');
    expect(ix.report('targets').join('\n')).toContain('some-missing-person');
  });

  it('treats null and empty identifiers as misses rather than throwing', () => {
    const ix = new PersonIndex<string>();
    expect(ix.find(null)).toBeUndefined();
    expect(ix.find('')).toBeUndefined();
    expect(ix.stats().misses).toBe(2);
  });
});
