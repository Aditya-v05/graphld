import { describe, it, expect } from 'vitest';
import { loadAliases, normalizeEntityName, resolveEntityId } from '../../src/entities.js';

const aliases = loadAliases('data/org-aliases.json');
const idFor = (name: string): string => {
  // Mirrors resolveCompanyId's no-slug, no-domain branch: alias first, then name.
  const hit = aliases[normalizeEntityName(name)];
  return hit !== undefined && hit.startsWith('company:') ? hit : resolveEntityId('company', { name }, aliases);
};

/**
 * Company-name variants observed on a real 900-profile HackerRank roster, with
 * the LinkedIn company slug each one carried.
 *
 * The concern raised was that noise variants collapse INTO the real company and
 * manufacture false colleague edges. Measured, they do not: every community
 * variant has its own LinkedIn page and therefore its own entity. The real defect
 * was the opposite — a false SPLIT, where a genuine employee who typed the name
 * with a space was separated from everyone else. That is what the alias entries
 * fix, and it affected 3 people in 1,161 mentions.
 */
const SAME_EMPLOYER = ['HackerRank', 'Hackerrank', 'hackerrank', 'Hacker Rank', 'Hacker rank', 'HackerRank India Pvt. Ltd.'];

const DIFFERENT_ORGS = [
  'HackerRank Campus Crew MITS Gwalior-DU', // own page: hrcc-mits
  'HackerRank Campus Crew – DKTE',          // own page: hackerrank-campus-crew-dkte
  'HackerRank UIT',                          // own page: hackerrank-uit
  'Infinity Hacks | HackerRank',             // own page: infinity-hacks-hackerrank
  'HackerRank Campus Club, AUFS',
  'HackerRank Student Chapter',
  'HackerRank Orchestrate Hackathon',
  'Team HackerRank',
  'Pro Hacker Rank',
];

describe('company name variants', () => {
  it('resolves spelling variants of one employer to one entity', () => {
    const ids = new Set(SAME_EMPLOYER.map(idFor));
    expect([...ids]).toEqual(['company:name:hackerrank']);
  });

  it('keeps community and event organisations separate from the employer', () => {
    // The load-bearing assertion. A campus crew is not an employer, and merging one
    // would produce a warm-intro path to a stranger. Each of these has its own
    // LinkedIn page, so nothing here should ever be aliased to the company.
    for (const name of DIFFERENT_ORGS) {
      expect(idFor(name), `${name} must not resolve to the employer`).not.toBe('company:name:hackerrank');
    }
  });

  it('gives every different organisation a distinct id', () => {
    const ids = DIFFERENT_ORGS.map(idFor);
    expect(new Set(ids).size).toBe(DIFFERENT_ORGS.length);
  });

  it('does not merely substring-match the company name', () => {
    // Guards the fix against being "improved" into a contains check later, which
    // would swallow every variant above.
    expect(idFor('HackerRank Campus Crew – DKTE')).not.toBe(idFor('HackerRank'));
    expect(idFor('Rankings by HackerRank')).not.toBe(idFor('HackerRank'));
  });
});
