#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../config.js';
import { loadScoringConfig } from '../score/config.js';
import { loadAliases } from '../entities.js';
import { DiskCache } from '../providers/cache.js';
import { ApolloClient } from '../providers/apollo.js';
import { HarvestClient } from '../providers/harvest.js';
import { LlmClient } from '../providers/llm.js';
import { openDb } from '../store/db.js';
import { loadPeople } from '../store/people.js';
import { indexCompany, type IndexDeps } from '../pipeline/index-company.js';
import { lookup } from '../pipeline/lookup.js';
import { resolveCompanyFromProfile } from '../pipeline/resolve-company.js';
import { resolveIndexTarget, resolveLookupTarget } from './resolve-targets.js';
import { loadEvalCases, evaluateCase, renderEvalReport } from './eval.js';
import { AuthExpiredError } from '../providers/errors.js';

/**
 * Load `.env` into the process environment, using Node's built-in loader rather
 * than a dependency. Absent is fine — `help` must work with no credentials, and
 * `requireEnv` produces a readable message for anything genuinely missing.
 * Values already set in the real environment win, so CI and one-off overrides
 * are not clobbered by a stale local file.
 */
function loadDotEnv(path = '.env'): void {
  if (!existsSync(path)) return;
  const before = new Set(Object.keys(process.env));
  process.loadEnvFile(path);
  // process.loadEnvFile overwrites; restore anything that was already set.
  for (const key of before) {
    const original = originalEnv.get(key);
    if (original !== undefined) process.env[key] = original;
  }
}

const originalEnv = new Map(Object.entries(process.env) as Array<[string, string]>);

const USAGE = `graphld

  graphld auth:check
  graphld index  --me <your linkedin profile url> [--domain <override>] [--company-url <override>]
  graphld lookup --url <target linkedin profile url> [--domain <override>] [--company-url <override>] [--limit N]
  graphld eval
  graphld help

--db <path> selects the index file (default data/graphld.db). Our own side is stored
unscoped, so one company per file.

Both commands derive the company (name, domain, LinkedIn url) from the given
profile via a HarvestAPI scrape + Apollo company search. --domain and
--company-url are overrides: supply either to skip resolution for that field
and use your own value instead — useful when resolution guesses wrong.
`;

const KNOWN_COMMANDS = new Set(['auth:check', 'index', 'lookup', 'eval']);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function required(name: string): string {
  const v = arg(name);
  if (!v) {
    console.error(`missing --${name}\n\n${USAGE}`);
    process.exit(2);
  }
  return v;
}

function isoNow(): string {
  return new Date().toISOString();
}

function yearMonthNow(): { year: number; month: number } {
  const d = new Date();
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** One alias map merged from both files — `resolveEntityId` takes a single map keyed by name. */
function loadMergedAliases(): Record<string, string> {
  return {
    ...loadAliases('data/org-aliases.json'),
    ...loadAliases('data/school-aliases.json'),
  };
}

async function main(): Promise<void> {
  loadDotEnv();
  const command = process.argv[2];

  // `help` needs no credentials and no config file at all — it must work
  // even before .env exists.
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }

  if (!KNOWN_COMMANDS.has(command)) {
    console.error(`unknown command ${command}\n\n${USAGE}`);
    process.exit(2);
    return;
  }

  const app = loadAppConfig();
  const cache = new DiskCache('cache');

  const apollo = new ApolloClient({
    cookie: requireEnv('APOLLO_COOKIE'),
    csrfToken: requireEnv('APOLLO_CSRF_TOKEN'),
    cache,
    minDelayMs: app.pacing.minDelayMs,
    jitterMs: app.pacing.jitterMs,
  });

  if (command === 'auth:check') {
    const r = await apollo.authCheck();
    if (r.ok) {
      console.log('Apollo session is alive.');
      return;
    }
    console.error(r.reason);
    process.exit(1);
    return;
  }

  // Every remaining command touches many profiles, so session liveness is
  // asserted up front: a dead session fails at profile one, not four hundred.
  const check = await apollo.authCheck();
  if (!check.ok) {
    console.error(check.reason);
    process.exit(1);
    return;
  }

  const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache });
  const llm = new LlmClient({
    deployment: app.azure.deployment,
    cache,
    apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
    endpoint: app.azure.endpoint,
    apiVersion: app.azure.apiVersion,
  });

  // Loaded once: `index` needs the function shares for sizing, and `lookup`
  // and `eval` need the whole thing.
  const cfg = loadScoringConfig();

  const deps: IndexDeps = {
    apollo,
    harvest,
    llm,
    // `loadPeople(db, 'internal')` is unscoped, so indexing a second company into one
    // file makes both companies "our side". --db keeps a separate index per company,
    // and is how a lookup can be verified against a company other than the indexed one.
    db: openDb(arg('db') ?? 'data/graphld.db'),
    aliases: loadMergedAliases(),
    now: yearMonthNow(),
    fetchedAt: isoNow(),
    maxRosterPages: app.apollo.maxRosterPages,
    functionShares: cfg.entity.functionShare,
  };

  if (command === 'index') {
    let target;
    try {
      target = await resolveIndexTarget(
        { me: arg('me'), domain: arg('domain'), companyUrl: arg('company-url') },
        (profileUrl) => resolveCompanyFromProfile(deps, profileUrl),
      );
    } catch (err) {
      console.error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
      process.exit(2);
      return;
    }
    if (target.resolved) {
      console.log(
        `resolved company: ${target.resolved.companyName} (${target.resolved.domain}) ` +
          `[confidence: ${target.resolved.confidence}, matched by: ${target.resolved.matchedBy}]`,
      );
    }

    const r = await indexCompany(deps, { domain: target.domain, companyUrl: target.companyUrl, side: 'internal' });

    console.log(`indexed ${r.indexed} people\n`);
    console.log('coverage:');
    console.log(`  apollo:  ${r.coverage.apolloPeople} people, ${r.coverage.apolloWithUrl} with usable url`);
    console.log(`  harvest: ${r.coverage.harvestPeople} people, ${r.coverage.harvestWithUrl} with usable url`);
    console.log(`  union:   ${r.coverage.unionUrls}`);
    console.log(
      `  apollo adds ${r.coverage.apolloOnlyUrls} (${r.coverage.apolloIncrementalPct.toFixed(1)}% of union)`,
    );
    if (r.coverage.apolloIncrementalPct < 5) {
      console.log('  -> under 5%: consider dropping Apollo from our-side indexing.');
    }
    console.log(
      `  apollo roster: ${r.coverage.apolloRosterPages} page(s) fetched` +
        (r.coverage.apolloRosterTotalPages !== null ? ` of ${r.coverage.apolloRosterTotalPages} reported` : ''),
    );
    if (r.coverage.apolloRosterTruncated) {
      console.log(
        '  -> truncated at apollo.max_roster_pages: this company has more people than were indexed. ' +
          'Raise the limit in config/app.toml to cover it fully.',
      );
    }
    if (r.unresolvedEntities.length > 0) {
      console.log(
        `\n${r.unresolvedEntities.length} unresolved entity names ` +
          `(add high-frequency ones to data/org-aliases.json or data/school-aliases.json):`,
      );
      for (const name of r.unresolvedEntities.slice(0, 25)) console.log(`  ${name}`);
    }
    return;
  }

  if (command === 'lookup') {
    const limitRaw = arg('limit');
    const targetUrl = required('url');

    const target = await resolveLookupTarget(
      targetUrl,
      arg('domain'),
      (profileUrl) => resolveCompanyFromProfile(deps, profileUrl),
      arg('company-url'),
    );
    if (target.resolved) {
      console.log(
        `resolved target company: ${target.resolved.companyName} (${target.resolved.domain}) ` +
          `[confidence: ${target.resolved.confidence}, matched by: ${target.resolved.matchedBy}]`,
      );
    }

    const r = await lookup(
      { ...deps, cfg, app },
      {
        targetUrl,
        targetDomain: target.domain,
        targetCompanyUrl: target.companyUrl,
        limit: limitRaw !== undefined ? Number(limitRaw) : app.defaultLimit,
      },
    );
    console.log(r.rendered);

    // A truncated list must never read as the whole picture.
    if (r.result.championCount > r.result.shown.length) {
      console.log(
        `\n(showing ${r.result.shown.length} of ${r.result.championCount} champions above the floor — ` +
          `raise with --limit N.)`,
      );
    }

    // When nothing clears the floor, say what was considered and what came
    // closest. "No strong path" alone is indistinguishable from a broken
    // pipeline, which is exactly how a real bug went unnoticed here.
    if (r.result.shown.length === 0) {
      console.log(
        `\n${r.result.totalConsidered} candidate path(s) were built and none reached the ` +
          `display floor of ${app.displayFloor}.`,
      );
      for (const g of r.result.collapsed.slice(0, 8)) {
        console.log(`  ${g.count} via ${g.entityName} (best ${g.topScore.toFixed(4)})`);
      }
      if (r.result.totalConsidered === 0) {
        console.log('  no shared history was found between the indexed side and this target at all.');
      }
    }
    // What expansion did, and what it refused. Reported because a refusal is a
    // decision the operator may disagree with — "size unknown" in particular means a
    // company page would not resolve, not that the company is large.
    if (r.expansion.fetched.length > 0 || r.expansion.skipped.length > 0) {
      console.log(
        `\n(graph expansion: fetched ${r.expansion.fetched.length} extra roster(s), ` +
          `+${r.expansion.added} people; answer from ${r.search === 'multi_hop' ? 'multi-hop search' : 'the direct two-hop build'}.)`,
      );
      for (const c of r.expansion.fetched) console.log(`  expanded [${c.rule}] ${c.why}`);
      for (const d of r.expansion.skipped.slice(0, 8)) {
        console.log(`  skipped (${d.reason}) ${d.candidate.why}`);
      }
    }
    if (r.enrichment === 'whole_roster') {
      console.log('\n(small company: took every employee with full history in one fetch.)');
    }
    if (r.skipped > 0) {
      console.log(
        `\n(${r.skipped} eligible roster members were not enriched — raise pruning.max_enrich to widen.)`,
      );
    }
    if (r.rosterTruncated) {
      console.log(
        '\n(the target-company roster fetch hit apollo.max_roster_pages before finishing — ' +
          'results may be based on an incomplete roster.)',
      );
    }
    return;
  }

  if (command === 'eval') {
    const cases = loadEvalCases();

    // Our-side slugs are needed to grade every case, so resolve them once.
    const slugById = new Map<string, string | null>(
      loadPeople(deps.db, 'internal').map((p) => [p.id, p.linkedinSlug]),
    );
    const slugOf = (id: string): string | null => slugById.get(id) ?? null;

    const outcomes = [];
    for (const c of cases) {
      const r = await lookup(
        { ...deps, cfg, app },
        { targetUrl: c.targetUrl, targetDomain: c.targetDomain },
      );
      outcomes.push(evaluateCase(c, r.result, slugOf));
    }
    console.log(renderEvalReport(cases, outcomes));
    return;
  }
}

try {
  await main();
} catch (err) {
  if (err instanceof AuthExpiredError) {
    console.error(err.message);
    process.exit(1);
  } else {
    throw err;
  }
}
