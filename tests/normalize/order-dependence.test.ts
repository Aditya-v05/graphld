import { describe, it, expect } from 'vitest';
import { companyCanonicalIds } from '../../src/normalize/company.js';

/**
 * The pipeline's answer must not depend on the order its inputs arrive in.
 *
 * This is the blocker that stopped incremental scoring, and it took a long time to find
 * because every earlier check pointed elsewhere. The store round-trips real profiles
 * strictly deep-equal (tests/store/round-trip.test.ts) and every CSV url resolves to the
 * right person — storage and identity are both sound. What differs when stored profiles are
 * reused instead of refetched is only the ORDER of the people list, and that turned out to
 * be enough to move the result from 75 leads to 58.
 *
 * `companyCanonicalIds` reads like a candidate — it is first-writer-wins, so whichever page
 * is seen first claims a contested spelling. It turns out NOT to be order-dependent, because
 * `winsDomain` already decides the contest on the data rather than on arrival: the slug that
 * matches the domain label takes it whichever way round the pages come. That was added for
 * the Salesforce/ExactTarget collision and it happens to buy determinism too.
 *
 * These tests exist to keep it that way. The one confirmed order-dependence is elsewhere —
 * `fillHistoricalSizes` assigns `ratios.set(entityId, …)` once per affiliation, last writer
 * wins, and a company has many affiliations each with its own aged figure. Reordering the
 * people moved Nuance Communications from 5,109 to 5,127.
 *
 * See docs/incremental-scoring-attempt.md.
 */

const salesforce = { name: 'Salesforce', universalName: 'salesforce', websiteUrl: 'salesforce.com' };
const exactTarget = { name: 'ExactTarget', universalName: 'exacttarget', websiteUrl: 'salesforce.com' };

describe('companyCanonicalIds', () => {
  /**
   * The contested case: ExactTarget's dormant page claims salesforce.com. `winsDomain`
   * settles it on the data — the slug matching the domain label takes the id — so the answer
   * does not depend on which page arrives first.
   */
  it('resolves a contested domain the same way whichever page arrives first', () => {
    const forwards = companyCanonicalIds([salesforce, exactTarget], {});
    const backwards = companyCanonicalIds([exactTarget, salesforce], {});
    expect(forwards.size).toBeGreaterThan(0);
    expect([...forwards.entries()].sort()).toEqual([...backwards.entries()].sort());
  });

  it('stays stable across a larger shuffle', () => {
    const pages = [
      salesforce, exactTarget,
      { name: 'Intralinks', universalName: 'intralinks', websiteUrl: 'intralinks.com' },
      { name: 'Nuance Communications', universalName: 'nuance', websiteUrl: 'nuance.com' },
      { name: 'Cognizant', universalName: 'cognizant', websiteUrl: 'cognizant.com' },
    ];
    const base = [...companyCanonicalIds(pages, {}).entries()].sort();
    // Deterministic rotations rather than a random shuffle, so a failure is reproducible.
    for (let i = 1; i < pages.length; i += 1) {
      const rotated = [...pages.slice(i), ...pages.slice(0, i)];
      expect([...companyCanonicalIds(rotated, {}).entries()].sort(), `rotation ${i}`).toEqual(base);
    }
  });

  it('is stable when nothing is contested', () => {
    const a = { name: 'Intralinks', universalName: 'intralinks', websiteUrl: 'intralinks.com' };
    const b = { name: 'Nuance Communications', universalName: 'nuance', websiteUrl: 'nuance.com' };
    expect([...companyCanonicalIds([a, b], {}).entries()].sort())
      .toEqual([...companyCanonicalIds([b, a], {}).entries()].sort());
  });
});
