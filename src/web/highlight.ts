import type { RenderModel } from './graph-data.js';

/**
 * What the graph should emphasise right now.
 *
 * Pure, because "which nodes light up when you hover this one" is a decision and decisions
 * belong somewhere testable. The renderer's job is to apply the answer, not to work it out.
 *
 * Hover resolves through LEADS rather than through adjacency. Hovering a shared employer
 * should light every path that runs through it — in the real run 23 links carry more than
 * one lead, and Cognizant carries two targets off one champion — whereas a naive
 * "neighbours of this node" rule would light half of each path and none of the rest.
 */

export interface HighlightInput {
  /** The node under the cursor, if any. */
  hoveredNodeId: string | null;
  /**
   * The list row under the cursor, if any.
   *
   * Separate from `hoveredNodeId` because the two sides of the bidirectional highlight
   * point at different things: the graph knows a node, the list knows a lead. Collapsing
   * them would mean the list picking an arbitrary node to stand for its row.
   */
  hoveredLeadId?: string | null;
  /** The lead whose card is pinned, if any. A pin outranks any hover. */
  pinnedLeadId: string | null;
  /** Leads surviving the current filters. */
  visibleLeads: ReadonlySet<string>;
}

export interface Emphasis {
  /** Nothing is hovered or pinned: everything visible renders at full strength. */
  idle: boolean;
  leads: Set<string>;
  nodes: Set<string>;
  links: Set<string>;
}

const EMPTY: ReadonlySet<string> = new Set();

export function emphasisFor(model: RenderModel, input: HighlightInput): Emphasis {
  const { hoveredNodeId, pinnedLeadId, visibleLeads } = input;
  const hoveredLeadId = input.hoveredLeadId ?? null;

  /**
   * A pin outranks a hover so the card you are reading cannot be stolen by the pointer
   * drifting over the canvas on its way to a button.
   */
  let leads: Set<string>;
  if (pinnedLeadId !== null && visibleLeads.has(pinnedLeadId)) {
    leads = new Set([pinnedLeadId]);
  } else if (hoveredLeadId !== null && visibleLeads.has(hoveredLeadId)) {
    leads = new Set([hoveredLeadId]);
  } else if (hoveredNodeId !== null) {
    leads = new Set(
      [...(model.leadsByNode.get(hoveredNodeId) ?? EMPTY)].filter((id) => visibleLeads.has(id)),
    );
  } else {
    leads = new Set();
  }

  if (leads.size === 0) {
    return { idle: true, leads: new Set(), nodes: new Set(), links: new Set() };
  }

  const nodes = new Set<string>();
  const links = new Set<string>();
  for (const leadId of leads) {
    for (const n of model.nodesByLead.get(leadId) ?? EMPTY) nodes.add(n);
    for (const l of model.linksByLead.get(leadId) ?? EMPTY) links.add(l);
  }
  return { idle: false, leads, nodes, links };
}

/**
 * Which lead the list should show as current.
 *
 * Combines both directions of the highlight: a pin wins, then the row being hovered
 * directly, then whichever lead the hovered NODE best stands for.
 */
export function activeLeadFor(
  model: RenderModel,
  rankByLead: ReadonlyMap<string, number>,
  input: HighlightInput,
): string | null {
  if (input.pinnedLeadId !== null && input.visibleLeads.has(input.pinnedLeadId)) {
    return input.pinnedLeadId;
  }
  const hoveredLeadId = input.hoveredLeadId ?? null;
  if (hoveredLeadId !== null && input.visibleLeads.has(hoveredLeadId)) return hoveredLeadId;
  return primaryLeadFor(model, rankByLead, input.hoveredNodeId, input.visibleLeads);
}

/**
 * Which row the list should scroll to and highlight, given what the pointer is over.
 *
 * A node can belong to many leads — a champion with eight of them — and the list can only
 * show one as current. The best-ranked wins, which is both the most useful answer and a
 * stable one.
 */
export function primaryLeadFor(
  model: RenderModel,
  rankByLead: ReadonlyMap<string, number>,
  nodeId: string | null,
  visibleLeads: ReadonlySet<string>,
): string | null {
  if (nodeId === null) return null;
  let best: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const id of model.leadsByNode.get(nodeId) ?? EMPTY) {
    if (!visibleLeads.has(id)) continue;
    const r = rankByLead.get(id) ?? Number.POSITIVE_INFINITY;
    if (r < bestRank) {
      bestRank = r;
      best = id;
    }
  }
  return best;
}
