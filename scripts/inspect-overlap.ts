import { existsSync } from 'node:fs';
import { loadAppConfig, requireEnv } from '../src/config.js';
import { loadAliases } from '../src/entities.js';
import { DiskCache } from '../src/providers/cache.js';
import { HarvestClient } from '../src/providers/harvest.js';
import { LlmClient } from '../src/providers/llm.js';
import { normalizeHarvestProfiles } from '../src/normalize/harvest.js';
import { overlapMonths } from '../src/interval.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const app = loadAppConfig();
const cache = new DiskCache('cache');
const harvest = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache });
const llm = new LlmClient({
  deployment: app.azure.deployment, cache,
  apiKey: requireEnv('AZURE_OPENAI_API_KEY'),
  endpoint: app.azure.endpoint, apiVersion: app.azure.apiVersion,
});
const aliases = { ...loadAliases('data/org-aliases.json'), ...loadAliases('data/school-aliases.json') };
const fetchedAt = new Date().toISOString();

const [ourRaw, tgtRaw] = await Promise.all([
  harvest.companyEmployees('https://www.linkedin.com/company/huntd', 50),
  harvest.companyEmployees('https://www.linkedin.com/company/layerupai', 50),
]);

// Raw provider dates, before any of our parsing, for both Layerup stints.
console.log('=== RAW provider dates for the two Layerup positions ===');
for (const rec of [...ourRaw, ...tgtRaw] as Array<Record<string, unknown>>) {
  const exp = rec['experience'];
  if (!Array.isArray(exp)) continue;
  const who = `${String(rec['firstName'])} ${String(rec['lastName'])}`;
  for (const e of exp as Array<Record<string, unknown>>) {
    const cn = String(e['companyName'] ?? '');
    if (!/layerup/i.test(cn)) continue;
    console.log(`\n${who} @ ${cn} — "${String(e['position'])}"`);
    console.log(`  startDate: ${JSON.stringify(e['startDate'])}`);
    console.log(`  endDate:   ${JSON.stringify(e['endDate'])}`);
  }
}

const [ourN, tgtN] = await Promise.all([
  normalizeHarvestProfiles(ourRaw, { side: 'internal', aliases, llm, fetchedAt }),
  normalizeHarvestProfiles(tgtRaw, { side: 'external', aliases, llm, fetchedAt }),
]);

const mohan = ourN.people.find((p) => p.name.includes('Mohan'))!;
const arnav = tgtN.people.find((p) => p.linkedinSlug === 'arnav-bathla-6b49ab194')!;

console.log('\n=== PARSED intervals ===');
const ml = mohan.affiliations.find((a) => a.entityId === 'company:name:layerupai' && a.entityKind === 'company')!;
const al = arnav.affiliations.filter((a) => a.entityKind === 'company' && /layerup/i.test(a.entityNameRaw));
console.log('Mohan:', JSON.stringify(ml.interval));
for (const a of al) console.log(`Arnav "${a.roleRaw}":`, JSON.stringify(a.interval));

console.log('\n=== overlapMonths ===');
for (const a of al) {
  console.log(`Mohan x Arnav("${a.roleRaw}"):`, JSON.stringify(overlapMonths(ml.interval, a.interval)));
}

console.log('\n=== Arnav full affiliation list ===');
for (const a of arnav.affiliations) {
  const s = a.interval.start.kind === 'known' ? `${a.interval.start.at.year}-${String(a.interval.start.at.month ?? '??')}` : a.interval.start.kind;
  const e = a.interval.end.kind === 'known' ? `${a.interval.end.at.year}-${String(a.interval.end.at.month ?? '??')}` : a.interval.end.kind;
  console.log(`  ${a.entityKind.padEnd(15)} ${a.entityId.padEnd(55)} "${a.roleRaw}" (${s} -> ${e})`);
}
