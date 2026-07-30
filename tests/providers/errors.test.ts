import { describe, it, expect } from 'vitest';
import {
  AuthExpiredError,
  ProviderError,
  classifyResponse,
  assertNotEmpty,
} from '../../src/providers/errors.js';

describe('classifyResponse', () => {
  it('accepts a 200 with json content type', () => {
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: '{"people":[]}' })).toBe('ok');
  });

  it('classifies 401 and 403 as auth', () => {
    expect(classifyResponse({ status: 401, contentType: 'application/json', body: '{}' })).toBe('auth');
    expect(classifyResponse({ status: 403, contentType: 'application/json', body: '{}' })).toBe('auth');
  });

  it('classifies an html body on a 200 as auth', () => {
    expect(classifyResponse({ status: 200, contentType: 'text/html', body: '<!DOCTYPE html><html>' })).toBe('auth');
  });

  it('classifies a cloudflare challenge as auth regardless of status', () => {
    const body = '<html><head><title>Just a moment...</title></head><body>cf-challenge</body></html>';
    expect(classifyResponse({ status: 200, contentType: 'text/html', body })).toBe('auth');
    expect(classifyResponse({ status: 503, contentType: 'text/html', body })).toBe('auth');
  });

  it('classifies a json body that is actually html as auth', () => {
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: '<!DOCTYPE html>' })).toBe('auth');
  });

  it('classifies 429 and 5xx as transport', () => {
    expect(classifyResponse({ status: 429, contentType: 'application/json', body: '{}' })).toBe('transport');
    expect(classifyResponse({ status: 500, contentType: 'application/json', body: '{}' })).toBe('transport');
    expect(classifyResponse({ status: 502, contentType: 'application/json', body: '{}' })).toBe('transport');
  });

  it('does not flag a valid JSON body merely because it contains a challenge phrase', () => {
    const body = '{"people":[{"bio":"Please wait just a moment while I check."}]}';
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('ok');
  });

  it('still classifies a real HTML interstitial containing the phrase as auth', () => {
    const body = '<html><head><title>Just a moment...</title></head><body>please wait</body></html>';
    expect(classifyResponse({ status: 200, contentType: 'text/html', body })).toBe('auth');
  });

  it('classifies 301 and 302 as auth even with an empty body', () => {
    expect(classifyResponse({ status: 301, contentType: null, body: '' })).toBe('auth');
    expect(classifyResponse({ status: 302, contentType: null, body: '' })).toBe('auth');
  });

  it('classifies a JSON-enveloped HTML interstitial containing a strong marker as auth', () => {
    const body = '{"html":"<html>...Just a moment...cf-challenge...</html>"}';
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('classifies a properly quoted bare JSON string equal to a weak marker as auth', () => {
    // '"just a moment"' parses as valid JSON (a top-level scalar), but a bare
    // scalar is an anomalous shape for these providers, so the weak-marker gate
    // must still open here. This is the case the parseability-only gate got wrong.
    const body = JSON.stringify('just a moment');
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('classifies an unquoted, syntactically invalid weak-marker body as auth', () => {
    // Not valid JSON at all. Redundant with the unparseable arm today, but pins
    // that arm so a future refactor of weakMarkerApplies cannot drop it.
    const body = 'just a moment';
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('does not classify 304 as auth', () => {
    expect(classifyResponse({ status: 304, contentType: 'application/json', body: '{}' })).not.toBe('auth');
  });

  it('classifies a literal null body with no marker as ok', () => {
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: 'null' })).toBe('ok');
  });

  it('classifies a bare numeric body with no marker as ok', () => {
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: '123' })).toBe('ok');
  });

  it('classifies a JSON-enveloped interstitial with only a weak marker as auth', () => {
    // No strong marker present. Markup and phrase are both inside the same
    // "html" field, so the leaf-scoped check must fire on its own — this is
    // the case that proves the leaf path works, distinct from the earlier
    // test which also carries a strong marker and would pass regardless.
    const body = '{"html":"<html><head><title>Just a moment...</title></head><body>please wait</body></html>"}';
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('does not conjoin markup and a weak marker landing in different fields', () => {
    // The reviewer's false positive: a legitimate roster where one record's
    // job field contains markup and an unrelated record's bio field contains
    // an ambiguous phrase. Neither field carries both, so this must stay ok.
    const body = JSON.stringify({
      people: [
        { id: 1, job: 'Frontend engineer, wrote <script>console.log(1)</script> as a demo snippet.' },
        { id: 2, bio: 'On leave; attention required for urgent handoff before departure.' },
      ],
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('ok');
  });

  it('catches a weak marker past the old 4000-character slice boundary in an unparseable body', () => {
    // Pins the removal of the slice(0, 4000) cap: the body is not valid JSON,
    // so it takes the unconditional whole-body branch, and the marker sits
    // well beyond the old cutoff.
    const body = '<div>' + 'x'.repeat(4500) + 'attention required</div>';
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('regression: classifies a split JSON envelope (marker and markup in sibling fields) as auth', () => {
    // The exact reproduction that broke same-leaf-only scoping: a gateway
    // splitting a machine-readable error object (carrying the human-readable
    // phrase) from a sibling field holding the embedded interstitial markup.
    // Same-leaf scoping alone missed this because the marker and the markup
    // never share one leaf — the split is deliberate gateway behavior, not
    // the coincidental unrelated-record case this round must not re-break.
    const body = JSON.stringify({
      error: { title: 'Attention Required' },
      body: { html: '<html>...challenge...</html>' },
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('classifies document-level markup in one leaf with the marker in a different leaf as auth', () => {
    // Minimal shape: no strong marker, no shared leaf. A bare <html> tag in
    // one field is enough to mark the whole payload as page-carrying, so the
    // marker in a wholly separate field still counts.
    const body = JSON.stringify({
      a: '<html></html>',
      b: 'just a moment',
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('does not classify fragment-level markup in one leaf with the marker in a different leaf as auth', () => {
    // Minimal shape pinning the roster fix: <script> alone is fragment-level,
    // so it never opens whole-body scanning. This must stay ok even though
    // the previous test (document-level markup) with an identical layout
    // classifies auth — the tier of the tag, not the shape of the payload,
    // is what decides it.
    const body = JSON.stringify({
      a: '<script>1</script>',
      b: 'just a moment',
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('ok');
  });

  it('classifies a payload nested tens of thousands of levels deep without throwing', () => {
    // Defect 2's reproduction: a recursive leaf-walker overflows the call
    // stack well before this depth, after JSON.parse (which tolerates it)
    // has already succeeded — turning a shape question into an uncaught
    // RangeError instead of one of classifyResponse's three return values.
    const depth = 20_000;
    let json = JSON.stringify('ordinary content');
    for (let i = 0; i < depth; i++) {
      json = `{"a":${json}}`;
    }
    let result: 'ok' | 'auth' | 'transport' | undefined;
    expect(() => {
      result = classifyResponse({ status: 200, contentType: 'application/json', body: json });
    }).not.toThrow();
    expect(result).toBe('ok');
  });

  it('does not classify a filename fragment starting with "html-" as document-level markup', () => {
    // The reviewer's reproduction: a bare \b word boundary matches before '-'
    // and '.', so "<html-bg.png" inside a CSS url(...) value used to satisfy
    // DOCUMENT_MARKUP and — since a document-tier hit opens whole-body
    // scanning — dragged in an unrelated weak marker elsewhere in the body.
    const body = JSON.stringify({
      snippet: 'style="background:url(<html-bg.png)"',
      note: 'attention required for next steps',
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('ok');
  });

  it('still classifies a real <html> tag with attributes as document-level markup', () => {
    // Pins that the [\s>] tightening still recognizes an ordinary, realistic
    // tag so the fix cannot later be over-applied into missing real markup.
    const body = JSON.stringify({
      a: '<html lang="en"><head></head></html>',
      b: 'just a moment',
    });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body })).toBe('auth');
  });

  it('does not classify a "<script-" or "<title." prefix as fragment-level markup', () => {
    // The same \b-vs-tag-boundary bug, applied to FRAGMENT_MARKUP for
    // consistency between the two tiers even though its blast radius is
    // smaller (same-leaf only). Neither string here is a real tag.
    const bodyScript = JSON.stringify({ a: '<script-loader>x', b: 'just a moment' });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: bodyScript })).toBe('ok');

    const bodyTitle = JSON.stringify({ a: 'see <title.old> for reference and just a moment please' });
    expect(classifyResponse({ status: 200, contentType: 'application/json', body: bodyTitle })).toBe('ok');
  });
});

describe('assertNotEmpty', () => {
  it('passes when there are results', () => {
    expect(() => assertNotEmpty(5, 'acme.com roster')).not.toThrow();
  });

  it('throws AuthExpiredError on zero when results were expected', () => {
    expect(() => assertNotEmpty(0, 'acme.com roster')).toThrow(AuthExpiredError);
  });

  it('names the context in the message so the failure is diagnosable', () => {
    expect(() => assertNotEmpty(0, 'acme.com roster')).toThrow(/acme\.com roster/);
  });
});

describe('error identity', () => {
  it('keeps AuthExpiredError distinguishable from ProviderError', () => {
    expect(new AuthExpiredError('x')).toBeInstanceOf(AuthExpiredError);
    expect(new AuthExpiredError('x')).not.toBeInstanceOf(ProviderError);
    expect(new AuthExpiredError('x').name).toBe('AuthExpiredError');
  });
});
