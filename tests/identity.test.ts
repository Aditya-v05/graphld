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

  it('rejects a real host smuggled into userinfo', () => {
    // The authority here is evil.com; linkedin.com is only the username.
    expect(canonicalSlug('https://linkedin.com@evil.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://linkedin.com%2Fin%2Fjane@evil.com/')).toBeNull();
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
    // The URL parser strips these anywhere in the input, concatenating what
    // follows into the path and yielding a garbage slug.
    expect(canonicalSlug('https://linkedin.com/in/jane\nhttps://evil.com')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja\tne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja\rne')).toBeNull();
  });

  it('fails closed on the unicode line separators', () => {
    // These survive URL parsing rather than being stripped, and the slug capture
    // then swallows them, producing `jane<sep>https:` from the payload below.
    expect(canonicalSlug('https://linkedin.com/in/jane\u2028https://evil.com')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/jane\u2029https://evil.com')).toBeNull();
  });

  it('fails closed on interior nbsp and bom', () => {
    expect(canonicalSlug('https://linkedin.com/in/ja\u00a0ne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja\ufeffne')).toBeNull();
  });

  it('accepts surrounding whitespace, a trailing crlf, and a leading bom', () => {
    // A CSV cell carries these routinely. Rejecting them drops a real person.
    expect(canonicalSlug('https://linkedin.com/in/jane\r\n')).toBe('jane');
    expect(canonicalSlug('  https://linkedin.com/in/jane  ')).toBe('jane');
    expect(canonicalSlug('\ufeffhttps://linkedin.com/in/jane')).toBe('jane');
    expect(canonicalSlug('\thttps://linkedin.com/in/jane\n')).toBe('jane');
  });

  it('rejects a percent-encoded control character in the slug', () => {
    // The parser leaves these intact in pathname, so they reach the slug through
    // percent-decoding even though the raw input held no literal control byte.
    expect(canonicalSlug('https://linkedin.com/in/ja%00ne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja%01ne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja%7Fne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/ja%09ne')).toBeNull();
  });

  it('never yields a slug containing a path separator', () => {
    expect(canonicalSlug('https://linkedin.com/in/ja%2Fne')).toBeNull();
    expect(canonicalSlug('https://linkedin.com/in/%2E%2E%2Fcompany')).toBeNull();
  });

  it('keeps the raw slug when a percent escape is malformed', () => {
    // Dropping the person is worse than keeping an imperfect key.
    expect(canonicalSlug('https://www.linkedin.com/in/jane-%zz-doe')).toBe('jane-%zz-doe');
  });

  it('rejects non-web schemes even on the real host', () => {
    expect(canonicalSlug('ftp://linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('file://linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('ws://linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('javascript:alert(1)//linkedin.com/in/jane')).toBeNull();
  });

  it('accepts a root-qualified host', () => {
    expect(canonicalSlug('https://linkedin.com./in/jane')).toBe('jane');
  });

  it('accepts a port on the real host', () => {
    expect(canonicalSlug('https://linkedin.com:8080/in/jane')).toBe('jane');
  });

  it('rejects a host with an empty label', () => {
    // None of these is a DNS name. A length test rejects only the first.
    expect(canonicalSlug('.linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://.linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://..linkedin.com/in/jane')).toBeNull();
    expect(canonicalSlug('https://www..linkedin.com/in/jane')).toBeNull();
  });

  it('treats a :// inside a query as data, not as a scheme', () => {
    // Deciding "already has a scheme" by searching for `://` anywhere leaves this
    // schemeless input unprefixed and therefore unparseable.
    expect(canonicalSlug('linkedin.com/in/jane?url=http://evil.com')).toBe('jane');
    expect(canonicalSlug('www.linkedin.com/in/jane?next=https://evil.com/x')).toBe('jane');
  });

  it('accepts the mobile-web /mwlite/in/ form', () => {
    // LinkedIn's own mobile URL, routinely pasted into a CRM. It carries the vanity
    // slug verbatim, so it must dedup against the /in/ form; nulling it out splits
    // one person into two separately ranked records.
    expect(canonicalSlug('https://www.linkedin.com/mwlite/in/jane-doe-8a1')).toBe('jane-doe-8a1');
    expect(canonicalSlug('https://www.linkedin.com/mwlite/in/jane-doe-8a1'))
      .toBe(canonicalSlug('https://www.linkedin.com/in/jane-doe-8a1'));
    expect(canonicalSlug('linkedin.com/mwlite/in/jane')).toBe('jane');
    expect(canonicalSlug('https://linkedin.com/MWLITE/IN/Jane')).toBe('jane');
  });

  it('returns null for the legacy forms that carry no vanity slug', () => {
    // /pub/ and /profile/view do not hold a slug at all, so emitting one would be
    // fabricating an identity rather than recovering one.
    expect(canonicalSlug('https://www.linkedin.com/pub/jane-doe/1/2/3')).toBeNull();
    expect(canonicalSlug('https://www.linkedin.com/profile/view?id=12345')).toBeNull();
    expect(canonicalSlug('https://www.linkedin.com/mwlite/profile/view?id=12345')).toBeNull();
  });

  it('returns null for a company url', () => {
    expect(canonicalSlug('https://www.linkedin.com/company/acme')).toBeNull();
    expect(canonicalSlug('https://www.linkedin.com/mwlite/company/acme')).toBeNull();
  });

  it('returns null for null, empty, and non-linkedin input', () => {
    expect(canonicalSlug(null)).toBeNull();
    expect(canonicalSlug('')).toBeNull();
    expect(canonicalSlug('https://example.com/in/jane')).toBeNull();
  });

  it('returns null rather than throwing for a non-string value', () => {
    // Provider payloads are JSON; a numeric or object field must not crash the run.
    expect(canonicalSlug(42 as unknown as string)).toBeNull();
    expect(canonicalSlug({} as unknown as string)).toBeNull();
  });
});

/**
 * Case tests encode the failures somebody already imagined. Three successive fix
 * rounds of them missed three defects, each introduced by the fix before it. These
 * generate the cross product of URL fragments instead and assert properties that
 * must hold for every input in it, not for a list.
 */
describe('canonicalSlug invariants over generated input', () => {
  const schemes = ['https://', 'http://', 'ftp://', '//', '', 'javascript:'];
  const hosts = [
    'linkedin.com',
    'www.linkedin.com',
    '.linkedin.com',
    '..linkedin.com', // empty labels: a length test admits this one
    'www..linkedin.com',
    'mylinkedin.com',
    'linkedin.com.evil.com',
    'evil.com',
    'linkedin.com.',
  ];
  const prefixes = ['/in/', '/IN/', '/mwlite/in/', '/company/', '/linkedin.com/in/'];
  const slugs = ['jane-doe-8a1', 'Jane%2FDoe', 'jos%C3%A9-garcia'];
  const junk = [
    '\u0020', // space
    '\u0009', // tab
    '\u000a', // LF
    '\u000d', // CR
    '\u2028', // line separator
    '\u2029', // paragraph separator
    '\u00a0', // nbsp
    '\ufeff', // bom
    '\u200b', // zero width space
    '%2F',
    '%zz', // malformed escape
    ';jsessionid=x',
    // Percent-encoded junk: the parser keeps these intact in pathname, so they
    // reach the slug through decoding even when the raw input looks clean.
    '%00',
    '%09',
    '%7F',
    '%2e%2e',
  ];

  const inputs: string[] = [];
  for (const scheme of schemes) {
    for (const host of hosts) {
      for (const prefix of prefixes) {
        for (const slug of slugs) {
          const base = `${scheme}${host}${prefix}${slug}`;
          inputs.push(base);
          const mid = Math.floor(base.length / 2);
          for (const j of junk) {
            inputs.push(`${j}${base}`); // leading
            inputs.push(`${base}${j}`); // trailing
            inputs.push(`${base.slice(0, mid)}${j}${base.slice(mid)}`); // interior
            inputs.push(`${base.slice(0, -2)}${j}${base.slice(-2)}`); // inside the slug
          }
        }
      }
    }
  }

  // Compute once; every invariant below reads the same pass.
  const results = new Map<string, string | null>();
  const threw: string[] = [];
  for (const input of inputs) {
    try {
      results.set(input, canonicalSlug(input));
    } catch {
      threw.push(input);
    }
  }
  const accepted = [...results].filter((e): e is [string, string] => e[1] !== null);

  /**
   * The authority a browser would contact, re-derived from the specification rather
   * than read out of the implementation, so a regression back to substring matching
   * cannot satisfy the authority invariant vacuously.
   */
  function authorityOf(input: string): URL | null {
    const raw = input.trim();
    if (raw === '') return null;
    const withScheme = raw.startsWith('//')
      ? `https:${raw}`
      : /^[a-z][a-z0-9+.-]*:/i.test(raw)
        ? raw
        : `https://${raw}`;
    try {
      return new URL(withScheme);
    } catch {
      return null;
    }
  }

  it('generates a large, non-degenerate corpus', () => {
    // A corpus that is rejected wholesale would satisfy every invariant below
    // without testing anything.
    expect(inputs.length).toBeGreaterThan(20000);
    expect(accepted.length).toBeGreaterThan(200);
  });

  it('never throws', () => {
    expect(threw.map((s) => JSON.stringify(s))).toEqual([]);
  });

  it('only ever returns a slug whose real authority is linkedin.com', () => {
    // The invariant that catches a host check done by substring: if a slug comes
    // back, the parsed authority must genuinely be linkedin.com or a subdomain of
    // it, over a web protocol, from a profile path.
    //
    // Every label must be non-empty, not merely the leftmost one. A leftmost-only
    // oracle rates `www..linkedin.com` and `uk..linkedin.com` legitimate, so a
    // regression that admitted interior-empty-label hosts would satisfy all five
    // invariants and be caught only by a case test. Deliberately reimplemented here
    // rather than importing isLinkedInHost: an oracle that calls the implementation
    // cannot detect the implementation being wrong.
    const violations: string[] = [];
    for (const [input, slug] of accepted) {
      const parsed = authorityOf(input);
      if (parsed === null) {
        violations.push(`${JSON.stringify(input)} -> ${slug} (unparseable authority)`);
        continue;
      }
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
      const labels = host.split('.');
      const isLinkedIn =
        (host === 'linkedin.com' || host.endsWith('.linkedin.com')) &&
        labels.every((label) => label !== '');
      if (!isLinkedIn) {
        violations.push(`${JSON.stringify(input)} -> ${slug} (authority ${host})`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        violations.push(`${JSON.stringify(input)} -> ${slug} (protocol ${parsed.protocol})`);
      }
      if (!/^\/(?:mwlite\/)?in\//i.test(parsed.pathname)) {
        violations.push(`${JSON.stringify(input)} -> ${slug} (path ${parsed.pathname})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('never returns a slug containing a separator, whitespace, or a control character', () => {
    // Spelled out with explicit ranges rather than reusing the implementation's
    // character class, so a widened class in src cannot widen this check with it.
    const bad = /[/\s\u0000-\u001f\u007f-\u009f]/;
    const violations: string[] = [];
    for (const [input, slug] of accepted) {
      if (bad.test(slug)) violations.push(`${JSON.stringify(input)} -> ${JSON.stringify(slug)}`);
      if (slug === '') violations.push(`${JSON.stringify(input)} -> empty string`);
    }
    expect(violations).toEqual([]);
  });

  it('is deterministic', () => {
    // Re-run in reverse order: a stateful regex (a stray /g flag) would show up as
    // a different answer for the same input on the second pass.
    const violations: string[] = [];
    for (const input of [...inputs].reverse()) {
      if (canonicalSlug(input) !== results.get(input)) {
        violations.push(JSON.stringify(input));
      }
    }
    expect(violations).toEqual([]);
  });

  it('never withholds a slug from a real profile url wrapped in trimmable whitespace', () => {
    // The four invariants above are all "no false accept"; none of them can catch a
    // slug wrongly withheld, which is how round 3 regressed (its control-character
    // reject ran before trim, so an ordinary CSV trailing CRLF returned null and
    // split one person into two records). This is the other direction: every real
    // spelling, surrounded by anything trim removes, must still resolve.
    const goodSchemes = ['https://', 'http://', '//', ''];
    const goodHosts = ['linkedin.com', 'www.linkedin.com', 'in.linkedin.com', 'linkedin.com.'];
    const goodPrefixes = ['/in/', '/IN/', '/mwlite/in/', '/mwlite/IN/'];
    const goodSlugs: Array<[string, string]> = [
      ['jane-doe-8a1', 'jane-doe-8a1'],
      ['jos%C3%A9-garcia', 'josé-garcia'],
    ];
    const trimmable = [
      '\u0020', '\u0009', '\u000a', '\u000d', '\u000d\u000a',
      '\u00a0', '\ufeff', '\u2028', '\u2029', '\u3000',
    ];
    const violations: string[] = [];
    let checked = 0;
    for (const scheme of goodSchemes) {
      for (const host of goodHosts) {
        for (const prefix of goodPrefixes) {
          for (const [slug, expected] of goodSlugs) {
            const base = `${scheme}${host}${prefix}${slug}`;
            const wrapped = [base];
            for (const w of trimmable) wrapped.push(`${w}${base}`, `${base}${w}`, `${w}${base}${w}`);
            for (const input of wrapped) {
              checked += 1;
              const got = canonicalSlug(input);
              if (got !== expected) {
                violations.push(`${JSON.stringify(input)} -> ${JSON.stringify(got)}, want ${expected}`);
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
    expect(violations).toEqual([]);
  });

  it('agrees across the equivalent spellings of one profile', () => {
    // The dedup guarantee the graph depends on: every real spelling of one profile
    // reduces to one key, so the union of two sources collapses to one person.
    const forms = [
      'linkedin.com/in/jane-doe-8a1',
      'www.linkedin.com/in/jane-doe-8a1',
      '//linkedin.com/in/jane-doe-8a1',
      'http://linkedin.com/in/jane-doe-8a1',
      'https://linkedin.com/in/jane-doe-8a1',
      'https://www.linkedin.com/in/jane-doe-8a1/',
      'https://uk.linkedin.com/IN/Jane-Doe-8A1',
      'https://linkedin.com./in/jane-doe-8a1?trk=x#exp',
      '  https://www.linkedin.com/in/jane-doe-8a1\r\n',
      'https://www.linkedin.com/in/jane-doe-8a1;jsessionid=ABC',
    ];
    expect(new Set(forms.map((f) => canonicalSlug(f)))).toEqual(new Set(['jane-doe-8a1']));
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

  it('throws when handed a raw url in the slug field', () => {
    // Silent alternative: the id becomes `slug:https://www.linkedin.com/in/jane`,
    // matchTier compares url spellings at the slug tier, and one person turns into
    // two separately ranked records. A loud throw at the boundary beats that.
    const raw = (linkedinSlug: string): IdentityKey => ({
      linkedinId: null,
      linkedinSlug,
      name: 'Jane Doe',
      primaryOrgId: 'company:x',
    });
    expect(() => personId(raw('https://www.linkedin.com/in/jane'))).toThrow(/canonicalSlug/);
    expect(() => personId(raw('linkedin.com/in/jane'))).toThrow(/canonicalSlug/);
    expect(() => personId(raw('mailto:jane@example.com'))).toThrow(/canonicalSlug/);
    // A canonical slug, including one that kept a malformed escape, is still fine.
    expect(personId(raw('jane-doe-8a1'))).toBe('slug:jane-doe-8a1');
    expect(personId(raw('jane-%zz-doe'))).toBe('slug:jane-%zz-doe');
    expect(personId(raw('josé-garcia'))).toBe('slug:josé-garcia');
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
