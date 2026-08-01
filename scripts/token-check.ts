/** One real actor run, to prove a rotated Apify token works beyond /users/me. */
import { existsSync } from 'node:fs';
import { HarvestClient } from '../src/providers/harvest.js';
import { DiskCache } from '../src/providers/cache.js';
import { toCompanyDetails } from '../src/normalize/company.js';
import { requireEnv } from '../src/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const cacheDir = process.argv[2] ?? 'cache';
const client = new HarvestClient({ token: requireEnv('HARVEST_API_KEY'), cache: new DiskCache(cacheDir) });
const pages = await client.companyDetails(['https://www.linkedin.com/company/samaipata-ventures/']);
console.log(JSON.stringify(pages.map(toCompanyDetails), null, 1));
