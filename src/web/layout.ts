import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force-3d';
import type { GraphPayload } from './payload.js';
import type { RenderModel } from './graph-data.js';

/**
 * Where every node sits, computed once and then frozen forever.
 *
 * A live force simulation is the obvious thing and it is wrong here for two reasons. During
 * a run, nodes arrive one at a time over two hours — a simulation would jiggle the entire
 * constellation every time one landed, which is unwatchable and makes the graph
 * unrecognisable minute to minute. And the ignition animation needs to fly a target to a
 * destination, which is impossible if the destination is still moving.
 *
 * So the layout is a pure function. It runs `d3-force-3d` SYNCHRONOUSLY — `stop()` then a
 * fixed number of `tick()` calls — over seeded starting positions. That makes it
 * deterministic, testable under plain node, and identical on every reload. A constellation
 * that reshuffles between visits is not a map of anything.
 *
 * Two layers:
 *
 *   STRUCTURAL nodes (champions, bridges, entities) get the simulation. They are fully known
 *   the moment the roster finishes indexing and the set never grows, which is exactly the
 *   condition that makes freezing safe.
 *
 *   TARGETS are placed analytically on a shell around their own entity. They are the nodes
 *   that arrive during the run, and giving them a formula rather than a simulation means a
 *   target's position is known before it is found.
 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface LayoutOptions {
  /** Simulation ticks. Fixed rather than run-to-convergence, so the result is reproducible. */
  ticks: number;
  /** Radius of the sphere targets sit on around their entity. */
  shellRadius: number;
  /** Starting radius for the seeded structural sphere. */
  seedRadius: number;
  linkDistance: number;
  chargeStrength: number;
}

export const DEFAULT_LAYOUT: LayoutOptions = {
  ticks: 320,
  shellRadius: 26,
  seedRadius: 130,
  linkDistance: 48,
  chargeStrength: -190,
};

const STRUCTURAL = new Set(['champion', 'bridge', 'entity']);

/**
 * Fibonacci sphere. Deterministic, evenly spread, and no random seeding anywhere.
 *
 * This is where the reproducibility guarantee actually comes from — `d3-force-3d` assigns
 * its own initial positions from a deterministic spiral too, but only for nodes whose
 * coordinates are undefined, and relying on a library's internal seeding for a property we
 * promise is asking to have it changed underneath us.
 */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function spherePoint(i: number, n: number, radius: number): Vec3 {
  const y = n <= 1 ? 0 : 1 - (i / (n - 1)) * 2;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const theta = GOLDEN_ANGLE * i;
  return { x: Math.cos(theta) * r * radius, y: y * radius, z: Math.sin(theta) * r * radius };
}

interface SimNode {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
}

/**
 * The entity a target hangs off, chosen deterministically.
 *
 * A target can be reached through more than one entity — it may appear in several leads —
 * and it can only sit in one place. Sorting and taking the first makes the choice stable
 * across runs rather than dependent on link order.
 */
function anchorFor(model: RenderModel, targetId: string): string | null {
  const anchors: string[] = [];
  for (const l of model.links) {
    if (l.target === targetId) anchors.push(l.source);
    else if (l.source === targetId) anchors.push(l.target);
  }
  if (anchors.length === 0) return null;
  return [...new Set(anchors)].sort()[0] ?? null;
}

export function computeLayout(
  payload: GraphPayload,
  model: RenderModel,
  opts: LayoutOptions = DEFAULT_LAYOUT,
): Map<string, Vec3> {
  const byId = new Map(payload.nodes.map((n) => [n.id, n]));

  // Sorted, so seeding depends on identity rather than on payload order.
  const structuralIds = payload.nodes
    .filter((n) => STRUCTURAL.has(n.type))
    .map((n) => n.id)
    .sort();

  const simNodes: SimNode[] = structuralIds.map((id, i) => {
    const seed = spherePoint(i, structuralIds.length, opts.seedRadius);
    const n = byId.get(id);
    return {
      id,
      x: seed.x,
      y: seed.y,
      z: seed.z,
      // Entities shared by many leads get more elbow room, so a hub employer does not end
      // up buried under the champions hanging off it.
      radius: n?.type === 'entity' ? 10 + Math.min(20, (model.leadsByNode.get(id)?.size ?? 1) * 1.4) : 8,
    };
  });

  const structural = new Set(structuralIds);
  const simLinks = model.links
    .filter((l) => structural.has(l.source) && structural.has(l.target))
    .map((l) => ({ source: l.source, target: l.target }))
    .sort((a, b) => (a.source + a.target).localeCompare(b.source + b.target));

  const sim = forceSimulation<SimNode>(simNodes, 3)
    .force('link', forceLink<SimNode, { source: string; target: string }>(simLinks)
      .id((n) => n.id)
      .distance(opts.linkDistance)
      .strength(0.6))
    .force('charge', forceManyBody().strength(opts.chargeStrength).distanceMax(520))
    .force('center', forceCenter(0, 0, 0))
    .force('collide', forceCollide().radius((n) => (n as SimNode).radius).strength(0.8))
    .stop();

  // Fixed tick count, never `alpha`-driven convergence: two runs must do identical work.
  sim.tick(opts.ticks);

  const out = new Map<string, Vec3>();
  for (const n of simNodes) {
    out.set(n.id, { x: finite(n.x), y: finite(n.y), z: finite(n.z) });
  }

  // Targets, analytically. Grouped by anchor and sorted, so a target's slot is a function
  // of its identity rather than of iteration order.
  const byAnchor = new Map<string, string[]>();
  const orphans: string[] = [];
  for (const n of payload.nodes) {
    if (n.type !== 'target') continue;
    const anchor = anchorFor(model, n.id);
    if (anchor === null || !out.has(anchor)) {
      orphans.push(n.id);
      continue;
    }
    const list = byAnchor.get(anchor);
    if (list === undefined) byAnchor.set(anchor, [n.id]);
    else list.push(n.id);
  }

  for (const [anchor, ids] of [...byAnchor.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const centre = out.get(anchor);
    if (centre === undefined) continue;
    const sorted = [...ids].sort();
    // Grow the shell with the crowd so twenty targets on one employer do not overlap.
    const radius = opts.shellRadius * (1 + Math.min(1.4, (sorted.length - 1) * 0.08));
    sorted.forEach((id, i) => {
      const p = spherePoint(i, sorted.length, radius);
      out.set(id, { x: centre.x + p.x, y: centre.y + p.y, z: centre.z + p.z });
    });
  }

  // A target with no link at all still needs somewhere to be, or the renderer drops it at
  // the origin on top of everything else.
  orphans.sort().forEach((id, i) => {
    const p = spherePoint(i, Math.max(1, orphans.length), opts.seedRadius * 1.9);
    out.set(id, p);
  });

  return out;
}

function finite(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Where the cold dust sits: one point per target that no path reached.
 *
 * A shell outside the constellation, so the reachable core reads as the centre of something
 * larger. Deterministic like everything else here — the same run must produce the same sky
 * on every reload.
 *
 * These are positions only. The dust carries no identity by design: an unclickable particle
 * renders the same whether or not it knows whose name it stands for, and shipping 4,351
 * people's names to a browser to draw grey specks would be a payload and a privacy cost for
 * no functional gain. See `GraphPayload.dustCount`.
 */
export function dustPositions(
  count: number,
  innerRadius = 240,
  outerRadius = 430,
): Float32Array {
  const out = new Float32Array(Math.max(0, count) * 3);
  for (let i = 0; i < count; i += 1) {
    // A second irrational stride so radius does not correlate with the angular spiral,
    // which would band the shell into visible rings.
    const t = ((i * 0.7548776662466927) % 1);
    const radius = innerRadius + (outerRadius - innerRadius) * t;
    const p = spherePoint(i, count, radius);
    out[i * 3] = p.x;
    out[i * 3 + 1] = p.y;
    out[i * 3 + 2] = p.z;
  }
  return out;
}
