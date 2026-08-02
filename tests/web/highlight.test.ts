import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { buildRenderModel, linkKey, visibleLeadIds } from '../../src/web/graph-data.js';
import { activeLeadFor, emphasisFor, primaryLeadFor } from '../../src/web/highlight.js';
import type { GraphPayload } from '../../src/web/payload.js';

const FIXTURE = 'fixtures/web/graph.json';

/** hao reaches t1 and t2 through e:a; jon reaches t3 through e:b. */
function payload(): GraphPayload {
  return {
    version: 1,
    run: { id: 'r', orgName: 'B', orgLinkedinUrl: '', targetsTotal: 50, reachable: 3, status: 'complete', startedAt: '', finishedAt: null },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    dustCount: 47,
    nodes: [
      { id: 'p:hao', type: 'champion', name: 'Hao', url: null, role: null },
      { id: 'p:jon', type: 'champion', name: 'Jon', url: null, role: null },
      { id: 'e:a', type: 'entity', name: 'A', kind: 'company', size: 150, sizeBasis: null },
      { id: 'e:b', type: 'entity', name: 'B', kind: 'company', size: 900, sizeBasis: null },
      { id: 'p:t1', type: 'target', name: 'T1', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:t2', type: 'target', name: 'T2', url: null, title: null, company: null, companyHeadcount: null },
      { id: 'p:t3', type: 'target', name: 'T3', url: null, title: null, company: null, companyHeadcount: null },
    ],
    links: [
      { source: 'p:hao', target: 'e:a', leadIds: ['l1', 'l2'], hop: 1 },
      { source: 'e:a', target: 'p:t1', leadIds: ['l1'], hop: 1 },
      { source: 'e:a', target: 'p:t2', leadIds: ['l2'], hop: 1 },
      { source: 'p:jon', target: 'e:b', leadIds: ['l3'], hop: 1 },
      { source: 'e:b', target: 'p:t3', leadIds: ['l3'], hop: 1 },
    ],
    leads: [
      { id: 'l1', rank: 1, score: 0.7, band: 'very strong', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:t1', edges: [], flags: [] },
      { id: 'l2', rank: 2, score: 0.5, band: 'strong', hops: 1, championId: 'p:hao', bridgeId: null, targetId: 'p:t2', edges: [], flags: [] },
      { id: 'l3', rank: 3, score: 0.2, band: 'weak', hops: 1, championId: 'p:jon', bridgeId: null, targetId: 'p:t3', edges: [], flags: [] },
    ],
  };
}

const pay = payload();
const model = buildRenderModel(pay);
const ALL = new Set(['l1', 'l2', 'l3']);

describe('emphasisFor', () => {
  it('is idle when nothing is hovered or pinned', () => {
    const e = emphasisFor(model, { hoveredNodeId: null, pinnedLeadId: null, visibleLeads: ALL });
    expect(e.idle).toBe(true);
    expect(e.nodes.size).toBe(0);
  });

  /**
   * The reason hover resolves through leads rather than adjacency: hovering the shared
   * employer must light BOTH whole paths, not the two links that happen to touch it.
   */
  it('lights every complete path through a shared entity', () => {
    const e = emphasisFor(model, { hoveredNodeId: 'e:a', pinnedLeadId: null, visibleLeads: ALL });
    expect(e.leads).toEqual(new Set(['l1', 'l2']));
    expect(e.nodes).toEqual(new Set(['p:hao', 'e:a', 'p:t1', 'p:t2']));
    expect(e.links.has(linkKey('p:hao', 'e:a'))).toBe(true);
    expect(e.links.has(linkKey('e:a', 'p:t1'))).toBe(true);
    expect(e.links.has(linkKey('e:a', 'p:t2'))).toBe(true);
    expect(e.links.has(linkKey('p:jon', 'e:b'))).toBe(false);
  });

  it('lights one path when hovering a target', () => {
    const e = emphasisFor(model, { hoveredNodeId: 'p:t1', pinnedLeadId: null, visibleLeads: ALL });
    expect(e.leads).toEqual(new Set(['l1']));
    expect(e.nodes.has('p:t2')).toBe(false);
  });

  it('lets a pin outrank a hover', () => {
    const e = emphasisFor(model, { hoveredNodeId: 'e:b', pinnedLeadId: 'l1', visibleLeads: ALL });
    expect(e.leads).toEqual(new Set(['l1']));
  });

  it('ignores a hover on a node whose leads are all filtered out', () => {
    const visible = visibleLeadIds(pay, { hops: new Set([1, 2]), hideWeak: true }); // drops l3
    const e = emphasisFor(model, { hoveredNodeId: 'p:t3', pinnedLeadId: null, visibleLeads: visible });
    expect(e.idle).toBe(true);
  });

  it('falls back to idle when the pinned lead is filtered away', () => {
    const visible = visibleLeadIds(pay, { hops: new Set([1, 2]), hideWeak: true });
    const e = emphasisFor(model, { hoveredNodeId: null, pinnedLeadId: 'l3', visibleLeads: visible });
    expect(e.idle).toBe(true);
  });
});

describe('primaryLeadFor', () => {
  const rank = new Map(pay.leads.map((l) => [l.id, l.rank]));

  it('picks the best-ranked lead a node belongs to', () => {
    expect(primaryLeadFor(model, rank, 'p:hao', ALL)).toBe('l1');
  });

  it('skips filtered leads when choosing', () => {
    expect(primaryLeadFor(model, rank, 'p:hao', new Set(['l2']))).toBe('l2');
  });

  it('is null for no node', () => {
    expect(primaryLeadFor(model, rank, null, ALL)).toBeNull();
  });
});

describe.runIf(existsSync(FIXTURE))('against the generated fixture', () => {
  const real = JSON.parse(readFileSync(FIXTURE, 'utf8')) as GraphPayload;
  const m = buildRenderModel(real);
  const all = visibleLeadIds(real, { hops: new Set([1, 2]), hideWeak: false });

  it('lights a complete, connected path for every lead', () => {
    for (const lead of real.leads) {
      const e = emphasisFor(m, { hoveredNodeId: null, pinnedLeadId: lead.id, visibleLeads: all });
      expect(e.idle, lead.id).toBe(false);
      // champion and target are always on their own path
      expect(e.nodes.has(lead.championId), lead.id).toBe(true);
      expect(e.nodes.has(lead.targetId), lead.id).toBe(true);
      if (lead.bridgeId !== null) expect(e.nodes.has(lead.bridgeId), lead.id).toBe(true);
      // a one-hop path is champion→entity→target, so at least two links
      expect(e.links.size, lead.id).toBeGreaterThanOrEqual(2);
    }
  });

  it('lights more than one lead from a genuinely shared node', () => {
    const shared = real.links.find((l) => l.leadIds.length > 1);
    expect(shared).toBeDefined();
    const e = emphasisFor(m, { hoveredNodeId: shared!.source, pinnedLeadId: null, visibleLeads: all });
    expect(e.leads.size).toBeGreaterThan(1);
  });
});

describe('bidirectional highlight', () => {
  const rank = new Map(pay.leads.map((l) => [l.id, l.rank]));

  it('emphasises the hovered ROW even when it is not the best lead on that node', () => {
    const e = emphasisFor(model, {
      hoveredNodeId: null, hoveredLeadId: 'l2', pinnedLeadId: null, visibleLeads: ALL,
    });
    expect(e.leads).toEqual(new Set(['l2']));
  });

  it('lets a row hover beat a node hover, and a pin beat both', () => {
    const both = { hoveredNodeId: 'e:b', hoveredLeadId: 'l2', visibleLeads: ALL };
    expect(emphasisFor(model, { ...both, pinnedLeadId: null }).leads).toEqual(new Set(['l2']));
    expect(emphasisFor(model, { ...both, pinnedLeadId: 'l1' }).leads).toEqual(new Set(['l1']));
  });

  it('resolves the current row from either direction', () => {
    expect(activeLeadFor(model, rank, {
      hoveredNodeId: 'e:a', hoveredLeadId: null, pinnedLeadId: null, visibleLeads: ALL,
    })).toBe('l1');
    expect(activeLeadFor(model, rank, {
      hoveredNodeId: 'e:a', hoveredLeadId: 'l2', pinnedLeadId: null, visibleLeads: ALL,
    })).toBe('l2');
    expect(activeLeadFor(model, rank, {
      hoveredNodeId: null, hoveredLeadId: null, pinnedLeadId: null, visibleLeads: ALL,
    })).toBeNull();
  });
});
