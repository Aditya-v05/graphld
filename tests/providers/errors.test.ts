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
