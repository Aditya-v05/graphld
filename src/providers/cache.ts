import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Stable JSON: object keys sorted recursively so key order cannot change the hash. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

export function cacheKey(namespace: string, payload: unknown): string {
  const hash = createHash('sha1').update(stableStringify(payload)).digest('hex');
  return `${namespace}-${hash}`;
}

/**
 * Content-addressed cache of raw provider responses. Entries are permanent:
 * a re-run after a session refresh resumes rather than restarting, and the
 * pure side can replay everything with no credentials.
 */
export class DiskCache {
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  private path(key: string): string {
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
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), 'utf8');
    renameSync(tmp, p); // atomic, so an interrupted write cannot leave a partial entry
  }
}
