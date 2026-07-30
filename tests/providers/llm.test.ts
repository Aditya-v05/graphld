import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { LlmClient } from '../../src/providers/llm.js';
import { DiskCache } from '../../src/providers/cache.js';
import { ShapeError } from '../../src/providers/errors.js';

let root: string;
let cache: DiskCache;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'graphld-llm-'));
  cache = new DiskCache(root);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const Out = z.object({ items: z.array(z.object({ fn: z.string() })) });
const SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'object', properties: { fn: { type: 'string' } }, required: ['fn'], additionalProperties: false } } },
  required: ['items'],
  additionalProperties: false,
};

function call(client: LlmClient, user = 'u') {
  return client.structured({
    system: 's', user, schemaName: 'Out', schema: SCHEMA,
    validate: (v) => Out.parse(v),
  });
}

describe('LlmClient.structured', () => {
  it('parses and validates a well-formed response', async () => {
    const c = new LlmClient({ deployment: 'd', cache, chat: async () => '{"items":[{"fn":"sales"}]}' });
    expect(await call(c)).toEqual({ items: [{ fn: 'sales' }] });
  });

  it('caches by input so an identical request does not call the model twice', async () => {
    let n = 0;
    const c = new LlmClient({ deployment: 'd', cache, chat: async () => { n += 1; return '{"items":[]}'; } });
    await call(c);
    await call(c);
    expect(n).toBe(1);
  });

  it('treats a different user message as a different request', async () => {
    let n = 0;
    const c = new LlmClient({ deployment: 'd', cache, chat: async () => { n += 1; return '{"items":[]}'; } });
    await call(c, 'a');
    await call(c, 'b');
    expect(n).toBe(2);
  });

  it('treats a different deployment as a different request', async () => {
    let n = 0;
    const chat = async () => { n += 1; return '{"items":[]}'; };
    await call(new LlmClient({ deployment: 'd1', cache, chat }));
    await call(new LlmClient({ deployment: 'd2', cache, chat }));
    expect(n).toBe(2);
  });

  it('retries once on unparseable content then succeeds', async () => {
    let n = 0;
    const c = new LlmClient({
      deployment: 'd', cache,
      chat: async () => { n += 1; return n === 1 ? 'not json at all' : '{"items":[]}'; },
    });
    expect(await call(c)).toEqual({ items: [] });
    expect(n).toBe(2);
  });

  it('raises ShapeError when the response never validates', async () => {
    const c = new LlmClient({ deployment: 'd', cache, chat: async () => '{"wrong":true}' });
    await expect(call(c)).rejects.toThrow(ShapeError);
  });

  it('does not cache a response that failed validation', async () => {
    let n = 0;
    const bad = new LlmClient({ deployment: 'd', cache, chat: async () => { n += 1; return '{"wrong":true}'; } });
    await expect(call(bad)).rejects.toThrow(ShapeError);
    const good = new LlmClient({ deployment: 'd', cache, chat: async () => { n += 1; return '{"items":[]}'; } });
    expect(await call(good)).toEqual({ items: [] });
  });

  it('strips a markdown code fence before parsing', async () => {
    const c = new LlmClient({ deployment: 'd', cache, chat: async () => '```json\n{"items":[]}\n```' });
    expect(await call(c)).toEqual({ items: [] });
  });
});
