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

/**
 * HTML markup within a single JSON string value. Used only inside per-leaf
 * scanning (see `weakMarkerApplies`), never against the whole body — see the
 * maintainer note above `classifyResponse` for why whole-body co-occurrence
 * was rejected.
 *
 * Carries one token beyond the set that matters for whole-document detection
 * (`!doctype`, `html`, `head`, `body`, `script`): `title`. Inside a single leaf
 * there is no distance limit, so a leaf carrying only a bare
 * `<title>...</title>` fragment — with none of the other five present — would
 * otherwise be missed. Stopped at that one addition rather than a broad
 * generic-tag pattern: a wider token set raises the odds of an unrelated
 * coincidental match inside one field with no concrete case motivating it,
 * which is exactly the kind of unverified widening this function's history
 * warns against.
 */
const HTML_ANYWHERE = /<(!doctype|html|head|body|script|title)\b/i;

/**
 * Markers split by ambiguity, because the discriminator is not whether the body
 * parses as JSON — that was tried and merely moved the failure.
 *
 * Unambiguous tokens are Cloudflare-specific and never appear in profile content,
 * so they are trusted anywhere in any body, including inside a JSON object key
 * (e.g. `{"cf-challenge-token":"benign"}`). This is what catches a block page
 * wrapped in a JSON envelope, which a parseability gate lets through as `ok`.
 */
const CHALLENGE_MARKERS_STRONG = [
  'cf-challenge',
  'cf_chl',
  'enable javascript and cookies',
];

/**
 * Ambiguous phrases really do occur in legitimate profile text — a bio reading
 * "Please wait just a moment" must not abort a healthy run. Whether they count
 * depends on where they appear; see `weakMarkerApplies`.
 */
const CHALLENGE_MARKERS_WEAK = [
  'just a moment',
  'attention required',
];

/**
 * Collects every string leaf in a parsed JSON value, skipping object keys.
 * A weak marker in a key is not a realistic challenge signal — only values
 * carry human-readable or gateway-rendered content — so keys are excluded
 * deliberately, not as an oversight. (Strong markers are unaffected: they are
 * scanned over the raw body text in `classifyResponse`, which covers keys too.)
 */
function collectStringLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectStringLeaves(v, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) collectStringLeaves(v, out);
  }
}

/**
 * Does a weak (ambiguous) marker phrase count as a challenge indicator for this
 * body? Three branches, deliberately kept separate rather than folded into one
 * condition, because each protects against a different failure this function
 * has already shipped once:
 *
 * - Unparseable body: this is the branch that protects every real, raw-HTML
 *   challenge or block page. A real interstitial never parses as JSON, so it
 *   never reaches leaf-walking below — the whole body is scanned
 *   unconditionally, with no markup requirement and no distance limit. This is
 *   what makes leaf-scoping in the third branch safe: it can never make a real
 *   challenge page harder to catch, because real challenge pages don't take
 *   that branch.
 * - Bare scalar or `null`: neither Apollo nor HarvestAPI ever returns a bare
 *   top-level string, number, boolean, or null — that shape alone is
 *   anomalous, so a marker counts regardless of markup. This is what keeps
 *   `'"just a moment"'` (valid JSON, no markup at all) firing; the first
 *   version of this function asked only whether the body parsed, which
 *   excused exactly this case.
 * - Object or array: real provider payloads live here, and a bio or job field
 *   legitimately containing "just a moment" or a stray `<script>` snippet must
 *   not, on its own or in combination with an unrelated field, abort a healthy
 *   run. So a marker only counts when the *same string leaf* that carries it
 *   also carries markup — e.g. a single `"html"` field wrapping an entire
 *   interstitial page. A `<script>` in one person's job field and "attention
 *   required" in a different person's bio, thousands of records away, land in
 *   different leaves and do not conjoin. Landing in the same field is a far
 *   stronger coincidence than landing anywhere in a multi-megabyte document,
 *   which is the residual this leaves — narrower, not gone. Do not widen this
 *   back to whole-body co-occurrence: that reopens the false positive this
 *   branch exists to close. (A character-distance window was tried instead and
 *   rejected — see the maintainer note above `classifyResponse` — because it
 *   reopens a false negative on real pages.)
 */
function weakMarkerApplies(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    const lower = body.toLowerCase();
    return CHALLENGE_MARKERS_WEAK.some((m) => lower.includes(m));
  }

  if (typeof parsed !== 'object' || parsed === null) {
    // Bare scalar/null: anomalous shape, whatever it contains.
    const lower = body.toLowerCase();
    return CHALLENGE_MARKERS_WEAK.some((m) => lower.includes(m));
  }

  const leaves: string[] = [];
  collectStringLeaves(parsed, leaves);
  return leaves.some((leaf) => {
    if (!HTML_ANYWHERE.test(leaf)) return false;
    const lower = leaf.toLowerCase();
    return CHALLENGE_MARKERS_WEAK.some((m) => lower.includes(m));
  });
}

/**
 * This function has had three specified fixes in a row that read as correct
 * and failed under execution: an unconditional marker scan that flagged a bio
 * for containing a common phrase; a parseability gate that excused a bare
 * quoted JSON string equal to a marker phrase; and a character-window
 * proximity rule that would have missed a real challenge phrase sitting a few
 * hundred bytes of ordinary `<head>` boilerplate away from the nearest tag —
 * measured, not assumed, at 571 characters from a dozen entirely ordinary
 * meta/link tags. None of these were wrong on inspection; they were wrong once traced
 * against a concrete adversarial input.
 *
 * Before changing this function or `weakMarkerApplies` above: hand-trace the
 * change against a concrete input, don't just read the new condition and agree
 * it sounds right. At minimum, re-verify these two after any change, because
 * every round so far has satisfied one by breaking the other:
 *   - a JSON-enveloped interstitial (markup and marker in the same field)
 *     must classify `auth`
 *   - a legitimate object with an ambiguous phrase in one field and unrelated
 *     markup in a different field must classify `ok`
 */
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
  // string value or object key. Some gateways return a block page wrapped in a
  // JSON envelope, and gating on parseability alone would pass that through as
  // `ok` — the same failure this function exists to prevent, merely relocated.
  if (CHALLENGE_MARKERS_STRONG.some((m) => lower.includes(m))) return 'auth';

  if (weakMarkerApplies(opts.body)) return 'auth';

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
