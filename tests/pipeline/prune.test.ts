import { describe, it, expect } from 'vitest';
import type { Affiliation, Function_, Person, Seniority } from '../../src/types.js';
import { currentEnd, knownAt } from '../../src/types.js';
import { pruneRoster } from '../../src/pipeline/prune.js';

const ENTITY_ID = 'acme';

function affiliation(overrides: Partial<Affiliation> = {}): Affiliation {
  return {
    entityId: ENTITY_ID,
    entityKind: 'company',
    entityNameRaw: 'Acme Corp',
    roleRaw: 'Some Role',
    function: null,
    seniority: null,
    location: null,
    sizeEst: 500,
    sizeBasis: 'provider',
    artifactKind: null,
    interval: { start: knownAt(2020, 1), end: currentEnd },
    ...overrides,
  };
}

function withFunctionAndSeniority(fn: Function_ | null, seniority: Seniority | null, overrides: Partial<Affiliation> = {}): Affiliation {
  return affiliation({
    function: fn === null ? null : { value: fn, confidence: 1 },
    seniority: seniority === null ? null : { value: seniority, confidence: 1 },
    ...overrides,
  });
}

function person(id: string, aff: Affiliation, overrides: Partial<Person> = {}): Person {
  return {
    id,
    linkedinId: null,
    linkedinSlug: `${id}-slug`,
    linkedinUrlRaw: null,
    name: id,
    side: 'external',
    sources: [],
    fetchedAt: '2026-07-01T00:00:00.000Z',
    possibleDuplicate: null,
    affiliations: [aff],
    recommendations: [],
    ...overrides,
  };
}

const TARGET = person('target', withFunctionAndSeniority('sales', 'vp'));

describe('pruneRoster', () => {
  it('always includes the target, even with an empty roster', () => {
    const { shortlist, skipped } = pruneRoster([], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist).toHaveLength(1);
    expect(shortlist[0]!.id).toBe('target');
    expect(skipped).toBe(0);
  });

  it('includes a roster member who meets the seniority floor, regardless of function', () => {
    const director = person('director-eng', withFunctionAndSeniority('engineering', 'director'));
    const { shortlist } = pruneRoster([director], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).toContain('director-eng');
  });

  it('includes a roster member who shares the target function regardless of seniority', () => {
    const salesIc = person('sales-ic', withFunctionAndSeniority('sales', 'ic'));
    const { shortlist } = pruneRoster([salesIc], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).toContain('sales-ic');
  });

  it('excludes a junior in an unrelated function', () => {
    const supportIc = person('support-ic', withFunctionAndSeniority('support', 'ic'));
    const { shortlist, skipped } = pruneRoster([supportIc], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).not.toContain('support-ic');
    expect(skipped).toBe(0);
  });

  it('excludes someone whose affiliation at the entity has ended', () => {
    const left = person(
      'left-vp',
      withFunctionAndSeniority('sales', 'vp', { interval: { start: knownAt(2018), end: knownAt(2023) } }),
    );
    const { shortlist } = pruneRoster([left], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).not.toContain('left-vp');
  });

  it('excludes an otherwise-eligible person with no LinkedIn URL or slug', () => {
    const noUrl = person('no-url', withFunctionAndSeniority('sales', 'director'), {
      linkedinSlug: null,
      linkedinUrlRaw: null,
    });
    const { shortlist } = pruneRoster([noUrl], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).not.toContain('no-url');
  });

  it('accepts a person identified only by a raw LinkedIn URL', () => {
    const rawUrlOnly = person('raw-url', withFunctionAndSeniority('sales', 'director'), {
      linkedinSlug: null,
      linkedinUrlRaw: 'https://linkedin.com/in/raw-url',
    });
    const { shortlist } = pruneRoster([rawUrlOnly], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).toContain('raw-url');
  });

  it('excludes someone affiliated with a different entity', () => {
    const elsewhere = person('elsewhere', withFunctionAndSeniority('sales', 'vp', { entityId: 'globex' }));
    const { shortlist, skipped } = pruneRoster([elsewhere], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist.map((p) => p.id)).not.toContain('elsewhere');
    expect(skipped).toBe(0);
  });

  it('caps the shortlist at maxEnrich, counting the target as one slot', () => {
    const roster = Array.from({ length: 5 }, (_, i) => person(`eng-${i}`, withFunctionAndSeniority('sales', 'ic')));
    const { shortlist } = pruneRoster(roster, TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 3 });
    expect(shortlist).toHaveLength(3);
    expect(shortlist[0]!.id).toBe('target');
  });

  it('reports the number of eligible people who did not fit under the cap', () => {
    const roster = Array.from({ length: 5 }, (_, i) => person(`eng-${i}`, withFunctionAndSeniority('sales', 'ic')));
    const { skipped } = pruneRoster(roster, TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 3 });
    // 5 eligible, 2 slots remain after the target's own slot -> 3 skipped.
    expect(skipped).toBe(3);
  });

  it('keeps the most senior eligible people first under the cap', () => {
    const cxo = person('cxo', withFunctionAndSeniority('sales', 'cxo'));
    const manager = person('manager', withFunctionAndSeniority('sales', 'manager'));
    const ic = person('ic', withFunctionAndSeniority('sales', 'ic'));
    const { shortlist, skipped } = pruneRoster([ic, manager, cxo], TARGET, ENTITY_ID, {
      seniorityFloor: 'director',
      maxEnrich: 2,
    });
    // Only 1 slot remains after the target; the most senior (cxo) wins.
    expect(shortlist.map((p) => p.id)).toEqual(['target', 'cxo']);
    expect(skipped).toBe(2);
  });

  it('never duplicates the target when they also appear in the roster', () => {
    const { shortlist } = pruneRoster([TARGET], TARGET, ENTITY_ID, { seniorityFloor: 'director', maxEnrich: 10 });
    expect(shortlist).toHaveLength(1);
    expect(shortlist.filter((p) => p.id === 'target')).toHaveLength(1);
  });
});
