/**
 * Fatal. The provider session is no longer valid, or a response could not be
 * trusted to represent real data. Never caught and converted into an empty
 * result — that is the exact failure this class exists to prevent.
 */
export class AuthExpiredError extends Error {
  override readonly name = 'AuthExpiredError';
  constructor(message: string) {
    super(`${message}\n\nRefresh credentials in .env, then run: graphld auth:check`);
  }
}

/** Retryable transport failure: rate limit, 5xx, network error. */
export class ProviderError extends Error {
  override readonly name = 'ProviderError';
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Response was valid JSON but did not match the expected schema. */
export class ShapeError extends Error {
  override readonly name = 'ShapeError';
  constructor(message: string) {
    super(message);
  }
}

const HTML_START = /^\s*(<!doctype|<html)/i;
const CHALLENGE_MARKERS = [
  'just a moment',
  'cf-challenge',
  'cf_chl',
  'enable javascript and cookies',
  'attention required',
];

export function classifyResponse(opts: {
  status: number;
  contentType: string | null;
  body: string;
}): 'ok' | 'auth' | 'transport' {
  const lower = opts.body.slice(0, 2000).toLowerCase();

  if (CHALLENGE_MARKERS.some((m) => lower.includes(m))) return 'auth';
  if (opts.status === 401 || opts.status === 403) return 'auth';
  // HTML where JSON was expected means a login redirect or an interstitial.
  if (HTML_START.test(opts.body)) return 'auth';
  if ((opts.contentType ?? '').includes('text/html')) return 'auth';

  if (opts.status === 429 || opts.status >= 500) return 'transport';
  if (opts.status < 200 || opts.status >= 300) return 'transport';
  return 'ok';
}

/**
 * Guard for the suspicious-empty case. Callers pass a context string naming
 * what they were fetching; a zero count where results were expected is treated
 * as an auth failure, not as data.
 */
export function assertNotEmpty(count: number, ctx: string): void {
  if (count > 0) return;
  throw new AuthExpiredError(
    `Expected results for ${ctx} but received zero. ` +
      `An empty response is never treated as data — this is most likely an expired session.`,
  );
}
