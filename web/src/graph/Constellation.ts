import ForceGraph3D, { type ForceGraph3DInstance, type NodeObject } from '3d-force-graph';
import * as THREE from 'three';
import type { GraphPayload } from '@core/web/payload.js';
import { buildRenderModel, type RenderModel, type RenderNode } from '@core/web/graph-data.js';
import { computeLayout, type Vec3 } from '@core/web/layout.js';
import { COLOR, PAPER, SIZE, SIZE_MAX, SIZE_PER_LEAD } from './theme.js';

/**
 * The imperative three.js shell. No decisions live here.
 *
 * Everything that can be reasoned about — which nodes belong to which lead, what survives a
 * filter, how big a hub should read — is in `@core/web/graph-data.js`, which is pure and
 * tested under plain node in the root suite. What is left is WebGL wiring that a test
 * environment has no context for, so keeping the split honest is what makes the logic
 * testable at all.
 *
 * Owns its own animation loop. React must never re-create it and must never put node
 * positions in state; see App.tsx.
 */

/**
 * A render node once the force graph has attached its own bookkeeping.
 *
 * The library's generic parameters do not survive `exactOptionalPropertyTypes` — its
 * `NodeObject` declares `x?: number` and friends, which will not unify with a required
 * shape — so the instance stays at the default generics and every accessor casts once, at
 * the boundary, where the library is in fact handing back the objects we gave it.
 */
type NodeDatum = NodeObject & RenderNode;

/**
 * One soft-edged disc, reused by every sprite.
 *
 * A disc rather than a lit sphere because the palette is ink on paper: a shaded sphere
 * reads as plastic against parchment, and its specular highlight is the one thing a light
 * ground cannot afford.
 */
function discTexture(): THREE.Texture {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d');
  if (ctx !== null) {
    const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.62, 'rgba(255,255,255,1)');
    g.addColorStop(0.82, 'rgba(255,255,255,0.55)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function radiusFor(n: RenderNode): number {
  const base = SIZE[n.node.type];
  return Math.min(SIZE_MAX, base + Math.max(0, n.leadCount - 1) * SIZE_PER_LEAD);
}

export class Constellation {
  readonly model: RenderModel;
  /** Every node's final position, decided once. Ignition in Task 9 flies targets to these. */
  readonly positions: Map<string, Vec3>;
  private readonly graph: ForceGraph3DInstance;
  private readonly disc: THREE.Texture;
  private readonly materials = new Map<string, THREE.SpriteMaterial>();
  private disposed = false;

  constructor(container: HTMLElement, payload: GraphPayload) {
    this.model = buildRenderModel(payload);
    this.positions = computeLayout(payload, this.model);
    this.disc = discTexture();

    this.graph = new ForceGraph3D(container)
      .backgroundColor(PAPER.base)
      .showNavInfo(false)
      .nodeRelSize(1)
      .nodeThreeObject((n) => this.spriteFor(n as NodeDatum))
      .nodeLabel((n) => (n as NodeDatum).node.name)
      .linkColor(() => COLOR.link)
      .linkOpacity(0.16)
      .linkWidth(0)
      /**
       * No simulation, ever.
       *
       * `fx`/`fy`/`fz` pin a node outright — d3-force resets x to fx and vx to zero after
       * every tick — and `cooldownTicks(0)` means there are no ticks to reset anything on.
       * Belt and braces on purpose: the layout was computed once, in a pure function, and
       * nothing in the render loop is allowed an opinion about where a node goes. That is
       * what lets a target ignite and fly to a destination decided before it was found.
       */
      .cooldownTicks(0)
      .warmupTicks(0)
      .graphData({
        nodes: this.model.nodes.map((n) => {
          const p = this.positions.get(n.id) ?? { x: 0, y: 0, z: 0 };
          return { ...n, x: p.x, y: p.y, z: p.z, fx: p.x, fy: p.y, fz: p.z };
        }),
        links: this.model.links.map((l) => ({ ...l })),
      });

    /**
     * Depth, the light-theme way.
     *
     * Fog toward the PAPER colour is what replaces the dark theme's brightness falloff — a
     * far node recedes by dissolving into the ground rather than by dimming toward black.
     * It costs nothing, applies to sprites and lines alike, and it is the reason no
     * per-node depth alpha is computed anywhere.
     */
    const scene = this.graph.scene();
    scene.fog = new THREE.Fog(PAPER.base, 260, 1400);

    // The default lights exist for the library's lit spheres. Sprites are unlit, and on a
    // pale ground a stray directional light only tints the palette.
    this.graph.lights([new THREE.AmbientLight(0xffffff, 1)]);

    // Frame the constellation once. Not on any later trigger — automatic camera movement
    // during a two-hour run is nauseating, and the design rules it out.
    this.graph.zoomToFit(0, 90);
  }

  private spriteFor(n: NodeDatum): THREE.Object3D {
    const colour = COLOR[n.node.type];
    let mat = this.materials.get(colour);
    if (mat === undefined) {
      mat = new THREE.SpriteMaterial({
        map: this.disc,
        color: new THREE.Color(colour),
        transparent: true,
        // Never additive. On paper an additive sprite lightens toward white and vanishes.
        blending: THREE.NormalBlending,
        depthWrite: false,
        fog: true,
      });
      this.materials.set(colour, mat);
    }
    const sprite = new THREE.Sprite(mat);
    const r = radiusFor(n) * 2;
    sprite.scale.set(r, r, 1);
    return sprite;
  }

  /** The underlying instance, for the interaction and layout work in Tasks 4 and 5. */
  instance(): ForceGraph3DInstance {
    return this.graph;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.graph._destructor();
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
    this.disc.dispose();
  }
}
