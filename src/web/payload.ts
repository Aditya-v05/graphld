import type { Edge, Entity, EntityKind, Person, SizeBasis } from '../types.js';
import { bandFor, type Band, type BandThresholds } from '../score/band.js';

/**
 * The contract between the pipeline and the browser.
 *
 * It lives under `src/` rather than in the `web/` workspace so the eventual server can
 * import it without depending on the frontend, and so both sides of the wire are typed
 * from one declaration. Splitting these types across two repos — or restating them in the
 * frontend — is how an evidence contract drifts, and a drifted contract in this codebase
 * has historically produced a confident wrong answer rather than an error.
 *
 * `buildGraphPayload` at the bottom is pure. It takes already-loaded people, entities and
 * scored leads, so it is testable without a database, and the IO lives in
 * `scripts/export-web-fixtures.ts`.
 */

export type RunStage =
  | 'resolve_company'
  | 'index_roster'
  | 'load_targets'
  | 'scoring'
  | 'complete'
  | 'failed';

/**
 * One thing that happened during a run.
 *
 * The property that matters: a live SSE stream and a replayed `events.jsonl` feed the same
 * reducer. Only the PLAYER differs — the fixture one reads a file on a scaled clock, the
 * production one holds an `EventSource`. So the demo path is the production path, and the
 * reducer is testable without a browser or a network.
 *
 * `t` is milliseconds since the run started.
 */
export type RunEvent =
  | { t: number; type: 'stage'; stage: RunStage }
  | { t: number; type: 'roster_person'; nodeId: string }
  | { t: number; type: 'targets_loaded'; count: number }
  | { t: number; type: 'progress'; scanned: number; total: number }
  | { t: number; type: 'path_found'; leadId: string }
  | { t: number; type: 'cost'; spentUsd: number; estimateUsd: number }
  | { t: number; type: 'error'; message: string; fatal: boolean };

export interface RunMeta {
  id: string;
  orgName: string;
  orgLinkedinUrl: string;
  /** Every row in the customer's target list, reachable or not. */
  targetsTotal: number;
  reachable: number;
  status: RunStage;
  startedAt: string;
  finishedAt: string | null;
}

export type GraphNode =
  | { id: string; type: 'champion'; name: string; url: string | null; role: string | null }
  | { id: string; type: 'bridge'; name: string; url: string | null; role: string | null }
  | {
      id: string;
      type: 'target';
      name: string;
      url: string | null;
      title: string | null;
      company: string | null;
      companyHeadcount: number | null;
    }
  | {
      id: string;
      type: 'entity';
      name: string;
      kind: EntityKind;
      size: number | null;
      sizeBasis: SizeBasis | null;
    };

/**
 * `leadIds` is a list, not a single id.
 *
 * Two leads through the same shared employer share their champion→entity link. A link
 * claiming one owner would be drawn twice, or would vanish the moment the other lead was
 * filtered out.
 */
export interface GraphLink {
  source: string;
  target: string;
  leadIds: string[];
  hop: number;
}

export interface Lead {
  id: string;
  rank: number;
  score: number;
  band: Band;
  hops: number;
  championId: string;
  bridgeId: string | null;
  targetId: string;
  /** The real `Edge` objects, `factors` intact — this is what the pinned ledger renders. */
  edges: Edge[];
  flags: string[];
}

export interface GraphPayload {
  version: 1;
  run: RunMeta;
  bands: BandThresholds;
  displayFloor: number;
  /**
   * The scorer's per-edge ceiling, `[scoring] edge_clamp`.
   *
   * Carried because the evidence card cannot otherwise reconcile its own arithmetic: 8 of
   * the real run's 88 edges have a multiplier chain that products above this and are
   * recorded at the ceiling instead. Without it the card would show a product of 1.48 next
   * to a score of 0.92 and simply look broken.
   */
  edgeClamp: number;
  nodes: GraphNode[];
  links: GraphLink[];
  leads: Lead[];
  /**
   * Targets with no path found. A COUNT, never identities.
   *
   * Dust is unclickable by definition, so shipping 4,330 names, titles and LinkedIn urls
   * to a browser buys nothing and costs two things: a much larger payload, and a pile of
   * third-party personal data sitting in a customer's tab. Randomly positioned particles
   * render identically. Asserted in tests/web/payload.test.ts.
   */
  dustCount: number;
}

/** One scored path, in the shape `predictions` already stores. */
export interface LeadInput {
  championId: string;
  viaId: string | null;
  targetId: string;
  hops: number;
  score: number;
  edges: Edge[];
  flags?: string[];
}

export interface BuildInput {
  run: Omit<RunMeta, 'reachable'>;
  bands: BandThresholds;
  displayFloor: number;
  edgeClamp: number;
  leads: LeadInput[];
  people: Map<string, Person>;
  entities: Map<string, Entity>;
}

/** Node id namespaces, so a person and an entity can never collide on a bare id. */
export const personNodeId = (personId: string): string => `p:${personId}`;
export const entityNodeId = (entityId: string): string => `e:${entityId}`;

function currentAffiliation(p: Person | undefined) {
  return p?.affiliations.find(
    (a) => a.entityKind === 'company' && a.interval.end.kind === 'current',
  );
}

function personUrl(p: Person | undefined): string | null {
  if (p === undefined) return null;
  if (p.linkedinUrlRaw !== null) return p.linkedinUrlRaw;
  return p.linkedinSlug === null ? null : `https://www.linkedin.com/in/${p.linkedinSlug}`;
}

/**
 * The entity an edge passes through, when it has one.
 *
 * Most edges are co-membership and route champion→entity→target, which is what makes the
 * shared employer visible in the graph rather than buried in a tooltip. A recommendation
 * names no entity — it is a direct statement about the pair — so it stays a person-to-person
 * link and is the one case that renders without a middle node.
 */
function edgeEntityId(e: Edge): string | null {
  const ev = e.evidence;
  if (ev.kind === 'recommendation') return ev.entityId;
  return ev.entityId;
}

function edgeEntityNode(e: Edge, entities: Map<string, Entity>): GraphNode | null {
  const id = edgeEntityId(e);
  if (id === null) return null;
  const ev = e.evidence;
  const stored = entities.get(id);
  const name = ev.kind === 'recommendation' ? (stored?.name ?? id) : ev.entityName;
  const kind: EntityKind =
    ev.kind === 'artifact' ? 'artifact' : ev.kind === 'entity' ? ev.entityKind : (stored?.kind ?? 'company');
  const size =
    ev.kind === 'entity' ? ev.sizeEst : ev.kind === 'colleague' ? ev.headcount : (stored?.headcountCurrent ?? null);
  const basis = ev.kind === 'entity' ? ev.sizeBasis : null;
  return { id: entityNodeId(id), type: 'entity', name, kind, size, sizeBasis: basis };
}

export function buildGraphPayload(input: BuildInput): GraphPayload {
  const { bands, displayFloor, edgeClamp, people, entities } = input;

  const ranked = [...input.leads].sort((a, b) => b.score - a.score);
  const nodes = new Map<string, GraphNode>();
  const links = new Map<string, GraphLink>();
  const leads: Lead[] = [];

  const addNode = (n: GraphNode): void => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };

  const addLink = (source: string, target: string, leadId: string, hop: number): void => {
    const key = `${source}|${target}`;
    const existing = links.get(key);
    if (existing === undefined) links.set(key, { source, target, leadIds: [leadId], hop });
    else if (!existing.leadIds.includes(leadId)) existing.leadIds.push(leadId);
  };

  ranked.forEach((l, i) => {
    const leadId = `l${i + 1}`;

    const champ = people.get(l.championId);
    addNode({
      id: personNodeId(l.championId),
      type: 'champion',
      name: champ?.name ?? l.championId,
      url: personUrl(champ),
      role: (() => {
        const a = currentAffiliation(champ);
        return a === undefined ? null : `${a.roleRaw} @ ${a.entityNameRaw}`;
      })(),
    });

    if (l.viaId !== null) {
      const via = people.get(l.viaId);
      addNode({
        id: personNodeId(l.viaId),
        type: 'bridge',
        name: via?.name ?? l.viaId,
        url: personUrl(via),
        role: (() => {
          const a = currentAffiliation(via);
          return a === undefined ? null : `${a.roleRaw} @ ${a.entityNameRaw}`;
        })(),
      });
    }

    const tgt = people.get(l.targetId);
    const tgtCur = currentAffiliation(tgt);
    addNode({
      id: personNodeId(l.targetId),
      type: 'target',
      name: tgt?.name ?? l.targetId,
      url: personUrl(tgt),
      title: tgtCur?.roleRaw ?? null,
      company: tgtCur?.entityNameRaw ?? null,
      companyHeadcount:
        tgtCur === undefined ? null : (entities.get(tgtCur.entityId)?.headcountCurrent ?? null),
    });

    l.edges.forEach((e, hopIdx) => {
      const from = personNodeId(e.fromPersonId);
      const to = personNodeId(e.toPersonId);
      const mid = edgeEntityNode(e, entities);
      if (mid === null) {
        // A recommendation names no employer: it is a claim about the pair itself.
        addLink(from, to, leadId, hopIdx + 1);
      } else {
        addNode(mid);
        addLink(from, mid.id, leadId, hopIdx + 1);
        addLink(mid.id, to, leadId, hopIdx + 1);
      }
    });

    leads.push({
      id: leadId,
      rank: i + 1,
      score: l.score,
      band: bandFor(l.score, bands),
      hops: l.hops,
      championId: personNodeId(l.championId),
      bridgeId: l.viaId === null ? null : personNodeId(l.viaId),
      targetId: personNodeId(l.targetId),
      edges: l.edges,
      flags: l.flags ?? [],
    });
  });

  const reachable = new Set(leads.map((l) => l.targetId)).size;

  return {
    version: 1,
    run: { ...input.run, reachable },
    bands,
    displayFloor,
    edgeClamp,
    nodes: [...nodes.values()],
    links: [...links.values()],
    leads,
    dustCount: Math.max(0, input.run.targetsTotal - reachable),
  };
}
