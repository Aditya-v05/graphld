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
 * Document-level markup: an actual opening tag — `<html>`, `<html lang="en">`,
 * `<!doctype html>`, `<head>`, `<body class="x">` — never a bare token
 * embedded in an ordinary business-data fragment. No legitimate provider
 * field contains a real `<!doctype html>` or `<html>`/`<head>`/`<body>` tag;
 * those mean an entire page was embedded, which only a gateway does. If any
 * JSON leaf in the body carries a real tag like this, treat the whole payload
 * as page-carrying and trust a weak marker anywhere in the raw body — see
 * `weakMarkerApplies` for why this must not be scoped to a single leaf.
 *
 * Requires `[\s>]` after the token rather than a bare `\b` word boundary:
 * `\b` also matches before `-` and `.`, so it fired on non-tag substrings like
 * a filename fragment `<html-bg.png)` in a CSS `url(...)` value — and because
 * a document-tier hit now opens whole-body scanning, that false match had a
 * whole-payload blast radius, not just a single leaf. A real tag is always
 * followed by whitespace or `>`; nothing else is.
 */
const DOCUMENT_MARKUP = /<(!doctype|html|head|body)[\s>]/i;

/**
 * Fragment-level markup: an actual opening tag for a token that can also
 * plausibly occur inside ordinary prose (a job posting mentioning `<script>`,
 * a bio quoting a page's `<title>`), so on its own it is not evidence that a
 * whole page is embedded. These only count as a challenge signal when they
 * co-occur with a weak marker in the *same* JSON leaf — see
 * `weakMarkerApplies`.
 *
 * Same `[\s>]` tag-boundary requirement as `DOCUMENT_MARKUP`, for the same
 * reason: a bare `\b` matches before `-` and `.` too, so `<script-loader>` or
 * `<title.old>` would otherwise count as markup when they are just text. The
 * blast radius is smaller here (same-leaf only), but there is no reason for
 * the two tiers to disagree on what counts as a tag.
 */
const FRAGMENT_MARKUP = /<(script|title)[\s>]/i;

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
 *
 * Iterative with an explicit work-list, not recursive. A recursive walker
 * crashes with an uncaught `RangeError: Maximum call stack size exceeded`
 * around 9,000 levels of object nesting — after `JSON.parse` has already
 * succeeded (`JSON.parse` itself survives well past 20,000 levels), so no
 * existing try/catch shields it, and it would propagate straight out of
 * `classifyResponse`, whose contract is to always return one of three
 * classifications. An explicit stack has no depth to guess at and cannot
 * overflow, which is why it was chosen over a recursion-depth cap.
 */
function collectStringLeaves(root: unknown): string[] {
  const leaves: string[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === 'string') {
      leaves.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) stack.push(v);
    } else if (value !== null && typeof value === 'object') {
      for (const v of Object.values(value)) stack.push(v);
    }
  }
  return leaves;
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
 *   unconditionally, with no markup requirement and no distance limit.
 * - Bare scalar or `null`: neither Apollo nor HarvestAPI ever returns a bare
 *   top-level string, number, boolean, or null — that shape alone is
 *   anomalous, so a marker counts regardless of markup. This is what keeps
 *   `'"just a moment"'` (valid JSON, no markup at all) firing; the first
 *   version of this function asked only whether the body parsed, which
 *   excused exactly this case.
 * - Object or array: real provider payloads live here, and this is where the
 *   two markup tiers matter (see `DOCUMENT_MARKUP` / `FRAGMENT_MARKUP` above).
 *   A prior version of this branch required markup and marker to co-occur in
 *   the *same* leaf, unconditionally. That fixed a legitimate roster false
 *   positive (a `<script>` in one job field and "attention required" in a
 *   different bio field must not conjoin) but broke on a real shape: a
 *   gateway splitting a machine-readable error object from a sibling `"html"`
 *   field holding the actual interstitial —
 *   `{"error":{"title":"Attention Required"},"body":{"html":"<html>...</html>"}}`
 *   — landed the marker and the markup in sibling leaves and classified `ok`.
 *   That split is not coincidental; it is how a WAF or edge gateway
 *   deliberately separates a machine-readable envelope from an embedded page.
 *   So same-leaf scoping is now conditional on markup *tier*: if any leaf
 *   anywhere in the payload carries document-level markup, a whole page is
 *   embedded somewhere in this response, and a weak marker counts anywhere in
 *   the raw body — recovering the split-envelope case. Only when no leaf
 *   carries document-level markup does fragment-level markup fall back to
 *   same-leaf scoping, which is what still protects the roster case (a
 *   `<script>` fragment alone does not open whole-body scanning).
 *
 *   The residual this leaves: a legitimate field that itself contains real
 *   document-level markup (an `<html>` fragment genuinely stored as data, not
 *   as a challenge page) reopens whole-body scanning for every weak marker
 *   elsewhere in the same response, exactly as round 2 did. This is accepted
 *   as narrower than round 2's residual, not as absent: it requires an actual
 *   `<!doctype>`/`<html>`/`<head>`/`<body>` token in a legitimate field, which
 *   is a much rarer coincidence than a stray `<script>` snippet, but it is a
 *   real, structural trade-off, not a hoped-for one.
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

  const leaves = collectStringLeaves(parsed);

  if (leaves.some((leaf) => DOCUMENT_MARKUP.test(leaf))) {
    // A whole page is embedded somewhere in this payload. Trust a weak marker
    // anywhere in the raw body, the same as the unparseable branch — the
    // marker need not live in the same leaf as the page it belongs to.
    const lower = body.toLowerCase();
    return CHALLENGE_MARKERS_WEAK.some((m) => lower.includes(m));
  }

  // No document-level markup anywhere: fall back to same-leaf co-location for
  // fragment-level markup, which really does occur in ordinary prose.
  return leaves.some((leaf) => {
    if (!FRAGMENT_MARKUP.test(leaf)) return false;
    const lower = leaf.toLowerCase();
    return CHALLENGE_MARKERS_WEAK.some((m) => lower.includes(m));
  });
}

/**
 * This function has had four specified fixes in a row that read as correct
 * and failed under execution:
 *   1. An unconditional marker scan that flagged a bio for containing a
 *      common phrase.
 *   2. A parseability gate that excused a bare quoted JSON string equal to a
 *      marker phrase.
 *   3. A character-window proximity rule that would have missed a real
 *      challenge phrase sitting a few hundred bytes of ordinary `<head>`
 *      boilerplate away from the nearest tag — measured, not assumed, at 571
 *      characters from a dozen entirely ordinary meta/link tags.
 *   4. An unconditional same-leaf rule that fixed the roster false positive
 *      but classified a split JSON envelope — a machine-readable error object
 *      and an embedded HTML fragment in sibling fields, e.g.
 *      `{"error":{"title":"Attention Required"},"body":{"html":"<html>...</html>"}}`
 *      — as `ok`. A gateway splitting an envelope like that is deliberate, not
 *      coincidental, so "same leaf" was too narrow a scope. This is also why
 *      the walk over JSON leaves is iterative rather than recursive: a
 *      recursive walker crashed the classifier outright — an uncaught
 *      `RangeError` at ~9,000 levels of nesting, well past what `JSON.parse`
 *      itself tolerates — turning a shape question into an unhandled
 *      exception instead of any of this function's three return values.
 *   5. `DOCUMENT_MARKUP`/`FRAGMENT_MARKUP` used a bare `\b` word boundary,
 *      which also matches before `-` and `.`, so a filename fragment like
 *      `<html-bg.png)` in a CSS `url(...)` value counted as a real tag. Once
 *      #4 made a document-tier hit open whole-body scanning, that imprecision
 *      stopped being a same-leaf curiosity and became a whole-payload false
 *      positive: one coincidental `<html-` anywhere in a multi-megabyte roster
 *      could abort a healthy run. Fixed by requiring `[\s>]` after the token —
 *      a real tag is always followed by whitespace or `>`.
 * None of these were wrong on inspection; they were wrong once traced against
 * a concrete adversarial input, or (for #4's crash) an adversarial shape rather
 * than an adversarial value.
 *
 * Before changing this function, `weakMarkerApplies`, or `collectStringLeaves`
 * above: hand-trace the change against a concrete input, don't just read the
 * new condition and agree it sounds right. At minimum, re-verify these after
 * any change, because every round so far has satisfied some by breaking
 * another:
 *   - a JSON-enveloped interstitial, markup and marker in the same field,
 *     must classify `auth`
 *   - a split envelope, markup and marker in sibling fields, must classify
 *     `auth` — "different field" is not the same question as "different part
 *     of an unrelated record"
 *   - a legitimate roster with an unrelated fragment tag (`<script>`, `<title>`)
 *     in one field and an ambiguous phrase in a different, unrelated field
 *     must classify `ok`
 *   - a payload nested tens of thousands of levels deep must return a
 *     classification, never throw
 *   - a non-tag substring that merely starts with a document- or fragment-tier
 *     token (a filename, an attribute value) must never count as markup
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
