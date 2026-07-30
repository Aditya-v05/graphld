import { AzureOpenAI } from 'openai';
import { DiskCache, cacheKey } from './cache.js';
import { ShapeError } from './errors.js';

export interface ChatRequest {
  system: string;
  user: string;
  schemaName: string;
  schema: object;
}

export type ChatFn = (req: ChatRequest) => Promise<string>;

export function makeAzureChat(opts: {
  apiKey: string;
  endpoint: string;
  deployment: string;
  apiVersion: string;
}): ChatFn {
  const client = new AzureOpenAI({
    apiKey: opts.apiKey,
    endpoint: opts.endpoint,
    deployment: opts.deployment,
    apiVersion: opts.apiVersion,
  });

  return async (req) => {
    const res = await client.chat.completions.create({
      model: opts.deployment,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: req.schemaName, schema: req.schema as Record<string, unknown>, strict: true },
      },
      max_completion_tokens: 16384,
    });
    return res.choices[0]?.message?.content ?? '';
  };
}

function stripFence(s: string): string {
  const t = s.trim();
  if (!t.startsWith('```')) return t;
  return t.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
}

/**
 * The codebase's only LLM entry point. Responses are cached by a hash of
 * (deployment, system, user, schema), so after the first pass `normalize` is
 * deterministic and needs no credentials — which is what lets the pure side
 * replay everything from fixtures.
 */
export class LlmClient {
  private readonly deployment: string;
  private readonly cache: DiskCache;
  private readonly chat: ChatFn;

  constructor(opts: {
    deployment: string;
    cache: DiskCache;
    chat?: ChatFn;
    apiKey?: string;
    endpoint?: string;
    apiVersion?: string;
  }) {
    this.deployment = opts.deployment;
    this.cache = opts.cache;
    if (opts.chat) {
      this.chat = opts.chat;
    } else {
      if (!opts.apiKey || !opts.endpoint || !opts.apiVersion) {
        throw new Error('LlmClient needs either an injected chat function or apiKey, endpoint, and apiVersion');
      }
      this.chat = makeAzureChat({
        apiKey: opts.apiKey,
        endpoint: opts.endpoint,
        deployment: opts.deployment,
        apiVersion: opts.apiVersion,
      });
    }
  }

  async structured<T>(opts: {
    system: string;
    user: string;
    schemaName: string;
    schema: object;
    validate: (v: unknown) => T;
  }): Promise<T> {
    const key = cacheKey('llm', {
      deployment: this.deployment,
      system: opts.system,
      user: opts.user,
      schema: opts.schema,
    });

    const hit = this.cache.get(key);
    if (hit !== undefined) {
      try {
        return opts.validate(hit);
      } catch {
        // A cached value that no longer validates means the caller's schema
        // changed. Fall through and re-request rather than failing.
      }
    }

    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const raw = await this.chat({
        system: opts.system,
        user: opts.user,
        schemaName: opts.schemaName,
        schema: opts.schema,
      });
      try {
        const parsed: unknown = JSON.parse(stripFence(raw));
        const value = opts.validate(parsed);
        this.cache.set(key, parsed);
        return value;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new ShapeError(
      `LLM response did not match ${opts.schemaName} after 2 attempts: ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`,
    );
  }
}
