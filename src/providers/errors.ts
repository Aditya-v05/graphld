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

/** HTML markup anywhere in the body, including inside a JSON string value. */
const HTML_ANYWHERE = /<(!doctype|html|head|body|script)\b/i;

/**
 * Markers split by ambiguity, because the discriminator is not whether the body
 * parses as JSON — that was tried and merely moved the failure.
 *
 * Unambiguous tokens are Cloudflare-specific and never appear in profile content,
 * so they are trusted anywhere in any body. This is what catches a block page
 * wrapped in a JSON envelope, which a parseability gate lets through as `ok`.
 */
const CHALLENGE_MARKERS_STRONG = [
  'cf-challenge',
  'cf_chl',
  'enable javascript and cookies',
];

/**
 * Ambiguous phrases really do occur in legitimate profile text — a bio reading
 * "Please wait just a moment" must not abort a healthy run. They only count when
 * the body is not JSON, or carries HTML markup, i.e. when it looks like a page
 * rather than data.
 */
const CHALLENGE_MARKERS_WEAK = [
  'just a moment',
  'attention required',
];

/**
 * Is this body plausibly a legitimate API data response?
 *
 * A real Apollo or HarvestAPI response is a structured object or array carrying no
 * markup. Everything else — unparseable, markup-bearing, or a bare top-level scalar
 * — is not data, so an ambiguous English phrase found inside it should be trusted
 * as a challenge indicator rather than excused as profile content.
 *
 * Stating it as one question matters: the first attempt at this asked only whether
 * the body parsed, which excused `"just a moment"` as a bare quoted JSON string
 * because a top-level scalar is valid JSON. Shape, not parseability, is the signal.
 */
function looksLikeDataResponse(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (HTML_ANYWHERE.test(body)) return false;
  // A bare scalar is an anomalous shape for these providers, whatever it contains.
  return typeof parsed === 'object' && parsed !== null;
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
  //
  // 304 is excluded: it is not a redirect and a cache-fresh response is
  // legitimate. This client sends no conditional requests today, so the case is
  // inert, but a blanket 3xx rule would misclassify one the day it does.
  if (opts.status >= 300 && opts.status < 400 && opts.status !== 304) return 'auth';

  // HTML where JSON was expected means a login page or an interstitial.
  if (HTML_START.test(opts.body)) return 'auth';
  if ((opts.contentType ?? '').includes('text/html')) return 'auth';

  const lower = opts.body.toLowerCase();

  // Cloudflare-specific tokens are trusted anywhere, including inside a JSON
  // string value. Some gateways return a block page wrapped in a JSON envelope,
  // and gating on parseability alone would pass that through as `ok` — the same
  // failure this function exists to prevent, merely relocated.
  if (CHALLENGE_MARKERS_STRONG.some((m) => lower.includes(m))) return 'auth';

  // Ambiguous phrases count only when the body is not a legitimate data response.
  if (!looksLikeDataResponse(opts.body)) {
    if (CHALLENGE_MARKERS_WEAK.some((m) => lower.slice(0, 4000).includes(m))) return 'auth';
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
