import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Stable JSON: object keys sorted recursively so key order cannot change the hash.
 *
 * Two silent-collision hazards are rejected loudly rather than hashed. A `Date`
 * has no own enumerable properties, so `Object.entries` returns `[]` and every
 * date would serialise to `{}` — two different date filters would share one cache
 * entry and the second query would silently receive the first one's response.
 * `NaN` and `±Infinity` all stringify to `null` for the same reason. A crash here
 * is recoverable; a wrong cache hit delivered as correct data is not.
 */
function stableStringify(value: unknown): string {
  if (value === null) return 'null';

  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError(
      `cache key payload contains a non-finite number (${String(value)}); ` +
        `NaN and Infinity all serialise to null and would collide silently`,
    );
  }

  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';

  if (value instanceof Date) {
    // An invalid date would throw RangeError from toISOString, breaking the
    // TypeError contract every other guard here uses.
    if (Number.isNaN(value.getTime())) {
      throw new TypeError('cache key payload contains an invalid Date');
    }
    return `"Date:${value.toISOString()}"`;
  }

  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;

  // Only plain objects are safe to walk with Object.entries. Anything else — Map,
  // Set, RegExp, a class instance — hides its state in internal slots and would
  // serialise to `{}`, collapsing distinct payloads onto one key.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(
      `cache key payload contains a non-plain object (${value.constructor?.name ?? 'unknown'}); ` +
        `its state is not enumerable and distinct values would collide silently`,
    );
  }

  // Object.entries ignores symbol keys, so two payloads differing only in a
  // symbol-keyed property would hash identically — a silent collision of exactly
  // the kind the guards above exist to prevent.
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(
      'cache key payload contains symbol-keyed properties, which are not hashable',
    );
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

/** Keys become filenames, so the charset is constrained. cacheKey output conforms. */
const SAFE_KEY = /^[A-Za-z0-9._-]+$/;

/**
 * The namespace is caller-supplied and may legitimately contain characters that
 * cannot appear in a filename — Apify actor ids look like
 * `harvestapi~linkedin-profile-scraper`, and `~` is outside SAFE_KEY. Sanitising
 * here keeps `cacheKey`'s promise that its output is always a usable key, rather
 * than making every caller remember to pre-clean.
 *
 * Namespaces are code-level literals, not user input, so the theoretical
 * collision between two namespaces differing only in unsafe characters is not
 * reachable in practice.
 */
function safeNamespace(namespace: string): string {
  return namespace.replace(/[^A-Za-z0-9._-]/g, '-');
}

export function cacheKey(namespace: string, payload: unknown): string {
  const hash = createHash('sha1').update(stableStringify(payload)).digest('hex');
  return `${safeNamespace(namespace)}-${hash}`;
}

/**
 * Content-addressed cache of raw provider responses. Entries are permanent:
 * a re-run after a session refresh resumes rather than restarting, and the
 * pure side can replay everything with no credentials.
 */
export class DiskCache {
  private static writeCounter = 0;

  /** Monotonic within a process; combined with the pid to make temp names unique. */
  private static nextWriteId(): number {
    DiskCache.writeCounter += 1;
    return DiskCache.writeCounter;
  }

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  /**
   * Cache keys are filesystem paths, so an unvalidated key escapes the cache root:
   * `set('../escaped', …)` writes a sibling of the root. `cacheKey()` output can
   * never do this, but the public signature accepts a bare string, so the
   * constraint is enforced here rather than assumed of every caller.
   */
  private path(key: string): string {
    if (!SAFE_KEY.test(key)) {
      throw new Error(
        `unsafe cache key '${key}': expected only letters, digits, '.', '_' and '-'`,
      );
    }
    return join(this.root, `${key}.json`);
  }

  has(key: string): boolean {
    return existsSync(this.path(key));
  }

  get(key: string): unknown | undefined {
    const p = this.path(key);
    if (!existsSync(p)) return undefined;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as unknown;
    } catch {
      // Truncated or corrupt entry: treat as a miss and let the caller re-fetch.
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    const p = this.path(key);
    // The temp name must be unique per writer. With a shared `${p}.tmp`, two
    // processes caching the same key race: the first rename succeeds and the
    // second throws ENOENT because its temp file was moved out from under it,
    // crashing the caller with a raw fs error that maps to no error type here.
    const tmp = `${p}.${process.pid}.${DiskCache.nextWriteId()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), 'utf8');
    renameSync(tmp, p); // atomic, so an interrupted write cannot leave a partial entry
  }
}
