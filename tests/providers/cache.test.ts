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

  it('produces different keys for different Date values', () => {
    const k1 = cacheKey('apollo', { a: new Date('2020-01-01') });
    const k2 = cacheKey('apollo', { a: new Date('2021-01-01') });
    expect(k1).not.toBe(k2);
  });

  it('produces the same key for the same Date value across calls', () => {
    const k1 = cacheKey('apollo', { a: new Date('2020-01-01') });
    const k2 = cacheKey('apollo', { a: new Date('2020-01-01') });
    expect(k1).toBe(k2);
  });

  it('throws rather than silently collapsing NaN to null', () => {
    expect(() => cacheKey('apollo', { a: NaN })).toThrow(TypeError);
  });

  it('throws rather than silently collapsing a Map or class instance to {}', () => {
    expect(() => cacheKey('apollo', { a: new Map([['x', 1]]) })).toThrow(TypeError);
    class Filter { constructor(public x: number) {} }
    expect(() => cacheKey('apollo', { a: new Filter(1) })).toThrow(TypeError);
  });

  it('throws rather than silently ignoring a symbol-keyed property', () => {
    const sym = Symbol('marker');
    const payload: Record<string | symbol, unknown> = { a: 1 };
    payload[sym] = 'distinguishing value';
    expect(() => cacheKey('apollo', payload)).toThrow(TypeError);
  });

  it('throws TypeError, not RangeError, for an invalid Date', () => {
    let caught: unknown;
    try {
      cacheKey('apollo', { a: new Date('garbage') });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(caught).not.toBeInstanceOf(RangeError);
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

  it('rejects a key that would escape the cache root and creates no file outside it', () => {
    const c = new DiskCache(root);
    expect(() => c.set('../escaped', { v: 1 })).toThrow();
    expect(existsSync(join(root, '..', 'escaped.json'))).toBe(false);
  });

  it('lets two sequential set calls to the same key both succeed, second value wins', () => {
    const c = new DiskCache(root);
    c.set('apollo-x', { v: 1 });
    c.set('apollo-x', { v: 2 });
    expect(c.get('apollo-x')).toEqual({ v: 2 });
  });

  it('distinguishes a stored null value from a miss', () => {
    const c = new DiskCache(root);
    c.set('apollo-null', null);
    expect(c.has('apollo-null')).toBe(true);
    expect(c.get('apollo-null')).toBeNull();
    expect(c.get('apollo-null')).not.toBeUndefined();
  });
});
