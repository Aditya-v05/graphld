import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { buildRenderModel, linkKey, visibleElements, visibleLeadIds } from '../../src/web/graph-data.js';
import type { GraphPayload } from '../../src/web/payload.js';

const FIXTURE = 'fixtures/web/graph.json';

/**
 * A payload shaped like the real one, small enough to reason about.
 *
 * `hao` reaches both `anirudh` and `vineela` through `intralinks`, so `p:hao|e:intralinks`
 * carries two leads — the case that makes `leadIds` a list. In the real run 23 of 128 links
 * are like this.
 */
function payload(): GraphPayload {
  return {
    version: 1,
    run: {
      id: 'r', orgName: 'Blitzy', orgLinkedinUrl: '', targetsTotal: 100, reachable: 3,
      status: 'complete', startedAt: '', finishedAt: null,
    },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    dustCount: 97,
    nodes: [
      { id: 'p:hao', type: 'champion', name: 'Hao', url: null, role: null },
      { id: 'p:andy', type: 'bridge', name: 'Andy', url: null, role: null },
      { id: 'e:intralinks', type: 'entity', name: 'Intralinks', kind: 'company', size: 150, sizeBasis: null },
      { id: 'e:draper', type: 'entity', name: 'Draper', kind: 'company', size: 12, sizeBasis: null },
      { id: 'p:anirudh', type: 'target', name: 'Anirudh', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:vineela', type: 'target', name: 'Vineela', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:rajan', type: 'target', name: 'Rajan', url: null, title: null, company: null, companyHeadcount: null },
    ],
    links: [
      { source: 'p:hao', target: 'e:intralinks', leadIds: ['l1', 'l2'], hop: 1 },
      { source: 'e:intralinks', target: 'p:anirudh', leadIds: ['l1'], hop: 1 },
      { source: 'e:intralinks', target: 'p:vineela', leadIds: ['l2'], hop: 1 },
      { source: 'p:hao', target: 'e:draper', leadIds: ['l3'], hop: 1 },
      { source: 'e:draper', target: 'p:andy', leadIds: ['l3'], hop: 1 },
    ],
    leads: [
      { id: 'l1', rank: 1, score: 0.7, band: 'very strong', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:anirudh', edges: [], flags: [] },
      { id: 'l2', rank: 2, score: 0.3, band: 'medium', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:vineela', edges: [], flags: [] },
      { id: 'l3', rank: 3, score: 0.2, band: 'weak', hops: 2, championId: 'p:hao', bridgeId: 'p:andy', targetId: 'p:rajan', edges: [], flags: [] },
    ],
  };
}

describe('buildRenderModel', () => {
  const m = buildRenderModel(payload());

  it('indexes both directions between leads and nodes', () => {
    expect(m.nodesByLead.get('l1')).toContain('e:intralinks');
    expect(m.leadsByNode.get('e:intralinks')).toEqual(new Set(['l1', 'l2']));
  });

  it('counts how many leads pass through each node', () => {
    const byId = new Map(m.nodes.map((n) => [n.id, n.leadCount]));
    expect(byId.get('e:intralinks')).toBe(2);
    expect(byId.get('e:draper')).toBe(1);
    expect(byId.get('p:hao')).toBe(3);
  });

  it("includes a lead's own people even when no link reached them", () => {
    // l3's target has no link in this payload — the bridge hop is incomplete on purpose.
    expect(m.nodesByLead.get('l3')).toContain('p:rajan');
  });

  it('keys links symmetrically with linkKey', () => {
    expect(m.links.map((l) => l.key)).toContain(linkKey('p:hao', 'e:intralinks'));
  });
});

describe('filtering', () => {
  const pay = payload();
  const m = buildRenderModel(pay);

  it('hides weak by default and keeps the rest', () => {
    const v = visibleLeadIds(pay, { hops: new Set([1, 2]), hideWeak: true });
    expect(v).toEqual(new Set(['l1', 'l2']));
  });

  it('filters by hop count', () => {
    const v = visibleLeadIds(pay, { hops: new Set([2]), hideWeak: false });
    expect(v).toEqual(new Set(['l3']));
  });

  /**
   * The case that would silently break paths still on screen: a link carrying two leads
   * must survive while either one is visible.
   */
  it('keeps a shared link while any of its leads is visible', () => {
    const { links } = visibleElements(m, new Set(['l1']));
    expect(links.has(linkKey('p:hao', 'e:intralinks'))).toBe(true);
    expect(links.has(linkKey('e:intralinks', 'p:vineela'))).toBe(false);
  });

  it('drops a link only when every one of its leads is hidden', () => {
    const { links } = visibleElements(m, new Set(['l3']));
    expect(links.has(linkKey('p:hao', 'e:intralinks'))).toBe(false);
  });
});

/**
 * Runs only when fixtures have been generated, so a fresh clone does not fail. When they
 * exist this is the assertion that matters most — the model is exercised against the real
 * 75-lead payload rather than a fixture I designed to pass.
 */
describe.runIf(existsSync(FIXTURE))('against the generated fixture', () => {
  it('indexes the real run without losing a node or a link', () => {
    const real = JSON.parse(readFileSync(FIXTURE, 'utf8')) as GraphPayload;
    const m = buildRenderModel(real);

    expect(m.nodes.length).toBe(real.nodes.length);
    expect(m.links.length).toBe(real.links.length);

    // Every lead resolves to a connected set, and every node belongs to at least one lead.
    for (const lead of real.leads) {
      expect(m.nodesByLead.get(lead.id)?.size ?? 0).toBeGreaterThanOrEqual(2);
    }
    for (const n of m.nodes) expect(n.leadCount).toBeGreaterThan(0);

    // Showing everything must show everything.
    const all = visibleLeadIds(real, { hops: new Set([1, 2]), hideWeak: false });
    expect(all.size).toBe(real.leads.length);
    const { nodes } = visibleElements(m, all);
    expect(nodes.size).toBe(real.nodes.length);
  });
});
