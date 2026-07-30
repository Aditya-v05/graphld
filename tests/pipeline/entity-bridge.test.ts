import { describe, it, expect } from 'vitest';
import { bridgeEntityAliases } from '../../src/pipeline/entity-bridge.js';
import { resolveEntityId, type AliasMap } from '../../src/entities.js';
import type { Entity } from '../../src/types.js';

function company(id: string, name: string): Entity {
  return {
    id, kind: 'company', name, domain: null,
    headcountCurrent: 310, parentEntityId: null, aliases: [],
  };
}

describe('bridgeEntityAliases', () => {
  it('makes a domainless Harvest position resolve to Apollo domain id', () => {
    // The bug this exists for: Apollo yields company:domain:ourco.com from the
    // account domain, while a scraped Harvest position with no domain yields
    // company:name:ourco. Two entities for one employer, so the entity lookup
    // misses and every affiliation there loses its size estimate.
    const base: AliasMap = {};
    const discovered = [company('company:domain:ourco.com', 'Ourco Inc.')];

    const before = resolveEntityId('company', { name: 'Ourco' }, base);
    expect(before).toBe('company:name:ourco');

    const bridged = bridgeEntityAliases(base, discovered);
    const after = resolveEntityId('company', { name: 'Ourco' }, bridged);
    expect(after).toBe('company:domain:ourco.com');
  });

  it('agrees with the id Apollo itself produces', () => {
    const discovered = [company('company:domain:acme.com', 'Acme Corp')];
    const bridged = bridgeEntityAliases({}, discovered);
    const viaApollo = resolveEntityId('company', { name: 'Acme Corp', domain: 'acme.com' }, bridged);
    const viaHarvest = resolveEntityId('company', { name: 'Acme Corp' }, bridged);
    expect(viaHarvest).toBe(viaApollo);
  });

  it('normalises the name, so legal-suffix variants still bridge', () => {
    const bridged = bridgeEntityAliases({}, [company('company:domain:ourco.com', 'Ourco Inc.')]);
    for (const spelling of ['Ourco', 'Ourco Inc', 'OURCO LLC', '  ourco  ']) {
      expect(resolveEntityId('company', { name: spelling }, bridged), spelling)
        .toBe('company:domain:ourco.com');
    }
  });

  it('never overwrites a curated alias-file entry', () => {
    // A hand-written alias is a human decision and outranks a discovered one.
    const base: AliasMap = { ourco: 'company:curated' };
    const bridged = bridgeEntityAliases(base, [company('company:domain:ourco.com', 'Ourco')]);
    expect(bridged['ourco']).toBe('company:curated');
  });

  it('ignores entities that are not domain-derived companies', () => {
    const bridged = bridgeEntityAliases({}, [
      company('company:name:tiny startup', 'Tiny Startup'),
      { ...company('company:domain:x.com', 'School Of X'), kind: 'school' },
    ]);
    expect(Object.keys(bridged)).toHaveLength(0);
  });

  it('does not mutate the caller map, which is loaded once and reused', () => {
    const base: AliasMap = {};
    bridgeEntityAliases(base, [company('company:domain:ourco.com', 'Ourco')]);
    expect(Object.keys(base)).toHaveLength(0);
  });

  it('accepts an empty discovery list', () => {
    expect(bridgeEntityAliases({ a: 'company:a' }, [])).toEqual({ a: 'company:a' });
  });
});
