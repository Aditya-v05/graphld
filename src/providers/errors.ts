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

function parsesAsJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

export function classifyResponse(opts: {
  status: number;
  contentType: string | null;
  body: string;
}): 'ok' | 'auth' | 'transport' {
  if (opts.status === 401 || opts.status === 403) return 'auth';

  // A redirect from a session-authenticated JSON endpoint is a login redirect,
  // whatever the body looks like. Classifying it as transport would retry an
  // expired session as though it were a transient network blip, exhausting
  // retries and surfacing a generic ProviderError instead of the diagnosable
  // AuthExpiredError that tells the operator to refresh credentials.
  if (opts.status >= 300 && opts.status < 400) return 'auth';

  // HTML where JSON was expected means a login page or an interstitial.
  if (HTML_START.test(opts.body)) return 'auth';
  if ((opts.contentType ?? '').includes('text/html')) return 'auth';

  // Challenge markers are only meaningful in a body that is NOT valid JSON. A
  // Cloudflare interstitial is never valid JSON, but a person's bio legitimately
  // might contain "just a moment" — and scanning a parseable JSON body for those
  // phrases aborts a healthy run and sends the operator chasing a credential
  // refresh that fixes nothing.
  if (!parsesAsJson(opts.body)) {
    const lower = opts.body.slice(0, 2000).toLowerCase();
    if (CHALLENGE_MARKERS.some((m) => lower.includes(m))) return 'auth';
  }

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
  // This primitive cannot tell an expired session from a filter that genuinely
  // matches nobody, so it must not claim to. Name both possibilities and the
  // command that discriminates between them.
  throw new AuthExpiredError(
    `Expected results for ${ctx} but received zero. An empty response is never ` +
      `treated as data. Either the session has expired, or this query genuinely ` +
      `matches nobody — run \`graphld auth:check\` to tell which.`,
  );
}
