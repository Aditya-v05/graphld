import type { GraphLink, GraphNode, GraphPayload } from './payload.js';

/**
 * The payload, reshaped into what the renderer and the highlight logic need.
 *
 * Pure, and deliberately here rather than in `web/` so it can be tested in the root suite
 * under plain node. What is left in `Constellation.ts` is an imperative three.js shell with
 * no decisions in it — which is the point of the split, because a WebGL context is not
 * something the test environment has.
 *
 * The two indexes are the whole reason this exists. Hovering a lead has to brighten exactly
 * the nodes and links on that path and dim everything else, and hovering a NODE has to find
 * the leads it belongs to. Computing either by scanning 128 links on every pointer move is
 * the kind of thing that quietly costs the frame budget, and hover fires continuously.
 */

export interface RenderNode {
  id: string;
  node: GraphNode;
  /** How many leads pass through this node. Entities shared by many leads render larger. */
  leadCount: number;
}

export interface RenderLink {
  key: string;
  source: string;
  target: string;
  leadIds: string[];
  hop: number;
}

export interface RenderModel {
  nodes: RenderNode[];
  links: RenderLink[];
  /** Every node on a lead's path, including the entities it routes through. */
  nodesByLead: Map<string, Set<string>>;
  /** Every link on a lead's path, by `linkKey`. */
  linksByLead: Map<string, Set<string>>;
  /** Which leads a node participates in — the reverse lookup, for node hover. */
  leadsByNode: Map<string, Set<string>>;
}

export const linkKey = (source: string, target: string): string => `${source}|${target}`;

function push<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (s === undefined) m.set(k, new Set([v]));
  else s.add(v);
}

export function buildRenderModel(payload: GraphPayload): RenderModel {
  const nodesByLead = new Map<string, Set<string>>();
  const linksByLead = new Map<string, Set<string>>();
  const leadsByNode = new Map<string, Set<string>>();

  const links: RenderLink[] = payload.links.map((l: GraphLink) => ({
    key: linkKey(l.source, l.target),
    source: l.source,
    target: l.target,
    leadIds: l.leadIds,
    hop: l.hop,
  }));

  for (const l of links) {
    for (const leadId of l.leadIds) {
      push(linksByLead, leadId, l.key);
      push(nodesByLead, leadId, l.source);
      push(nodesByLead, leadId, l.target);
      push(leadsByNode, l.source, leadId);
      push(leadsByNode, l.target, leadId);
    }
  }

  // A lead's own three people, in case a hop rendered without a middle node (a
  // recommendation names no employer) or an endpoint otherwise escaped the link walk.
  for (const lead of payload.leads) {
    for (const id of [lead.championId, lead.bridgeId, lead.targetId]) {
      if (id === null) continue;
      push(nodesByLead, lead.id, id);
      push(leadsByNode, id, lead.id);
    }
  }

  const nodes: RenderNode[] = payload.nodes.map((n) => ({
    id: n.id,
    node: n,
    leadCount: leadsByNode.get(n.id)?.size ?? 0,
  }));

  return { nodes, links, nodesByLead, linksByLead, leadsByNode };
}

/**
 * Which leads survive the current filters.
 *
 * `hideWeak` defaults on in the UI because 56 of the real run's 75 leads are weak, and the
 * honest default is the 19 worth acting on with the tail one click away.
 */
export interface Filters {
  hops: ReadonlySet<number>;
  hideWeak: boolean;
}

export function visibleLeadIds(payload: GraphPayload, f: Filters): Set<string> {
  const out = new Set<string>();
  for (const l of payload.leads) {
    if (!f.hops.has(l.hops)) continue;
    if (f.hideWeak && l.band === 'weak') continue;
    out.add(l.id);
  }
  return out;
}

/**
 * Nodes and links to draw for a set of leads.
 *
 * A link stays visible while ANY of its leads is visible — 23 of the real run's 128 links
 * carry more than one lead, so dropping a link because one of its owners was filtered would
 * silently break paths that are still on screen.
 */
export function visibleElements(
  model: RenderModel,
  visibleLeads: ReadonlySet<string>,
): { nodes: Set<string>; links: Set<string> } {
  const nodes = new Set<string>();
  const links = new Set<string>();
  for (const l of model.links) {
    if (!l.leadIds.some((id) => visibleLeads.has(id))) continue;
    links.add(l.key);
    nodes.add(l.source);
    nodes.add(l.target);
  }
  for (const leadId of visibleLeads) {
    for (const n of model.nodesByLead.get(leadId) ?? []) nodes.add(n);
  }
  return { nodes, links };
}
