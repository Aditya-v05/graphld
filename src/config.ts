import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { BandThresholds } from './score/band.js';

const AppConfigSchema = z.object({
  azure: z.object({
    endpoint: z.string().url(),
    deployment: z.string().min(1),
    api_version: z.string().min(1),
  }),
  ttl_days: z.number().int().positive(),
  display_floor: z.number().min(0).max(1),
  default_limit: z.number().int().positive(),
  pruning: z.object({
    seniority_floor: z.string().min(1),
    max_enrich: z.number().int().positive(),
    small_company_max: z.number().int().positive(),
  }),
  pacing: z.object({
    min_delay_ms: z.number().int().nonnegative(),
    jitter_ms: z.number().int().nonnegative(),
  }),
  apollo: z.object({
    max_roster_pages: z.number().int().positive(),
  }),
  search: z.object({
    max_hops: z.number().int().positive(),
  }),
  bands: z.object({
    very_strong: z.number().min(0).max(1),
    strong: z.number().min(0).max(1),
    medium: z.number().min(0).max(1),
  }).refine(
    (b) => b.very_strong > b.strong && b.strong > b.medium,
    // A non-descending triple does not error anywhere downstream — `bandFor` simply
    // returns the first matching band and one of them silently becomes unreachable.
    // Caught here, at load, rather than as a band nobody ever sees.
    { message: 'bands must be strictly descending: very_strong > strong > medium' },
  ),
});

export interface AppConfig {
  azure: { endpoint: string; deployment: string; apiVersion: string };
  ttlDays: number;
  displayFloor: number;
  defaultLimit: number;
  pruning: { seniorityFloor: string; maxEnrich: number; smallCompanyMax: number };
  pacing: { minDelayMs: number; jitterMs: number };
  apollo: { maxRosterPages: number };
  search: { maxHops: number };
  bands: BandThresholds;
}

export function loadAppConfig(path = 'config/app.toml'): AppConfig {
  const raw = AppConfigSchema.parse(parse(readFileSync(path, 'utf8')));
  return {
    azure: {
      endpoint: raw.azure.endpoint,
      deployment: raw.azure.deployment,
      apiVersion: raw.azure.api_version,
    },
    ttlDays: raw.ttl_days,
    displayFloor: raw.display_floor,
    defaultLimit: raw.default_limit,
    pruning: {
      seniorityFloor: raw.pruning.seniority_floor,
      maxEnrich: raw.pruning.max_enrich,
      smallCompanyMax: raw.pruning.small_company_max,
    },
    pacing: {
      minDelayMs: raw.pacing.min_delay_ms,
      jitterMs: raw.pacing.jitter_ms,
    },
    apollo: {
      maxRosterPages: raw.apollo.max_roster_pages,
    },
    search: {
      maxHops: raw.search.max_hops,
    },
    bands: {
      veryStrong: raw.bands.very_strong,
      strong: raw.bands.strong,
      medium: raw.bands.medium,
    },
  };
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  }
  return v;
}
