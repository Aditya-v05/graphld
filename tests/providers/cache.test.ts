import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskCache, cacheKey } from '../../src/providers/cache.js';

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'graphld-cache-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('cacheKey', () => {
  it('is stable for equal payloads', () => {
    expect(cacheKey('apollo', { a: 1, b: 2 })).toBe(cacheKey('apollo', { a: 1, b: 2 }));
  });

  it('ignores key order in the payload', () => {
    expect(cacheKey('apollo', { a: 1, b: 2 })).toBe(cacheKey('apollo', { b: 2, a: 1 }));
  });

  it('differs across namespaces', () => {
    expect(cacheKey('apollo', { a: 1 })).not.toBe(cacheKey('harvest', { a: 1 }));
  });

  it('differs for different payloads', () => {
    expect(cacheKey('apollo', { a: 1 })).not.toBe(cacheKey('apollo', { a: 2 }));
  });

  it('is filesystem safe', () => {
    expect(cacheKey('apollo', { a: 1 })).toMatch(/^apollo-[0-9a-f]{40}$/);
  });
});

describe('DiskCache', () => {
  it('reports a miss for an absent key', () => {
    const c = new DiskCache(root);
    expect(c.has('apollo-x')).toBe(false);
    expect(c.get('apollo-x')).toBeUndefined();
  });

  it('round-trips a stored value', () => {
    const c = new DiskCache(root);
    c.set('apollo-x', { people: [{ id: 1 }] });
    expect(c.has('apollo-x')).toBe(true);
    expect(c.get('apollo-x')).toEqual({ people: [{ id: 1 }] });
  });

  it('persists across instances', () => {
    new DiskCache(root).set('apollo-x', { v: 1 });
    expect(new DiskCache(root).get('apollo-x')).toEqual({ v: 1 });
  });

  it('writes one file per key', () => {
    const c = new DiskCache(root);
    c.set('apollo-x', { v: 1 });
    expect(existsSync(join(root, 'apollo-x.json'))).toBe(true);
  });

  it('treats a corrupt entry as a miss rather than throwing', () => {
    const c = new DiskCache(root);
    c.set('apollo-x', { v: 1 });
    // Simulate truncation from an interrupted write.
    writeFileSync(join(root, 'apollo-x.json'), '{"v":');
    expect(c.get('apollo-x')).toBeUndefined();
  });
});
