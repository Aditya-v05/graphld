import ForceGraph3D, { type ForceGraph3DInstance, type NodeObject } from '3d-force-graph';
import * as THREE from 'three';
import type { GraphPayload } from '@core/web/payload.js';
import { buildRenderModel, type RenderModel, type RenderNode } from '@core/web/graph-data.js';
import { computeLayout, type Vec3 } from '@core/web/layout.js';
import type { Emphasis } from '@core/web/highlight.js';
import { Ignition } from './Ignition.js';
import { prefersReducedMotion } from './motion.js';
import { COLOR, PAPER, SIZE, SIZE_MAX, SIZE_PER_LEAD } from './theme.js';

/**
 * The imperative three.js shell. No decisions live here.
 *
 * Everything decidable — which nodes belong to which lead, what a filter keeps, what a
 * hover emphasises — is pure and tested under plain node in `@core/web/*`. What remains is
 * WebGL wiring a test environment has no context for.
 *
 * ## Why this owns its own links
 *
 * The library redraws by rebuilding: `refresh()` tears down node objects and link geometry
 * and makes them again. Hover fires on every pointer move, so routing dimming through a
 * colour accessor plus `refresh()` would rebuild 158 sprites and 128 lines per frame. The
 * design flagged that as something to measure; it is cheaper to make it structurally
 * impossible.
 *
 * The frozen layout is what allows it. Links never move, so all 128 can be one
 * `LineSegments` built once, and emphasis becomes a write into an existing colour buffer —
 * no rebuild, no allocation, one draw call. The library is handed an empty link array and
 * never renders an edge.
 */

type NodeDatum = NodeObject & RenderNode;

/** Dimming on paper means fading toward the ground, not toward black. */
const DIM_MIX = 0.84;
const DIM_OPACITY = 0.28;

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
  return Math.min(SIZE_MAX, SIZE[n.node.type] + Math.max(0, n.leadCount - 1) * SIZE_PER_LEAD);
}

export interface ConstellationHandlers {
  onHoverNode?: (id: string | null) => void;
  onClickNode?: (id: string | null) => void;
}

export class Constellation {
  readonly model: RenderModel;
  readonly positions: Map<string, Vec3>;

  private readonly graph: ForceGraph3DInstance;
  private readonly disc: THREE.Texture;
  private readonly sprites = new Map<string, THREE.Sprite>();
  private readonly baseColour = new Map<string, THREE.Color>();
  private readonly baseScale = new Map<string, number>();
  private linkMesh: THREE.LineSegments | null = null;
  private linkOrder: string[] = [];
  /** Which link rows touch a node, so a drag can rewrite only those vertices. */
  private readonly linksByNode = new Map<string, { index: number; end: 0 | 1 }[]>();
  private readonly halo: THREE.Sprite;
  private haloNode: string | null = null;
  private disposed = false;

  /**
   * Which leads have been found so far, or `null` for a finished run where everything is
   * on screen. A node or link belonging to no revealed lead renders at zero opacity — that
   * is how a target stays absent until its path is actually found, without touching a
   * rebuild-only accessor like `nodeVisibility`.
   */
  private revealed: Set<string> | null = null;
  private readonly ignition: Ignition;
  private raf = 0;
  private lastFrame = 0;
  /** Precomputed, because the reveal check runs per node on every emphasis pass. */
  private readonly nodeType = new Map<string, string>();
  private readonly reduced: boolean;
  private orbiting = false;

  // Scratch, reused every emphasis pass so hovering allocates nothing.
  private readonly paper = new THREE.Color(PAPER.base);
  private readonly scratch = new THREE.Color();
  private readonly linkActive = new THREE.Color(COLOR.link);
  private readonly linkDim = new THREE.Color(COLOR.link).lerp(new THREE.Color(PAPER.base), DIM_MIX);

  constructor(container: HTMLElement, payload: GraphPayload, handlers: ConstellationHandlers = {}) {
    this.model = buildRenderModel(payload);
    this.positions = computeLayout(payload, this.model);
    for (const n of this.model.nodes) this.nodeType.set(n.id, n.node.type);
    this.disc = discTexture();

    this.reduced = prefersReducedMotion();

    this.graph = new ForceGraph3D(container, { controlType: 'orbit' })
      .backgroundColor(PAPER.base)
      .showNavInfo(false)
      .nodeRelSize(1)
      .nodeThreeObject((n) => this.spriteFor(n as NodeDatum))
      .nodeLabel((n) => (n as NodeDatum).node.name)
      .onNodeHover((n) => handlers.onHoverNode?.(n === null ? null : String((n as NodeDatum).id)))
      .onNodeClick((n) => handlers.onClickNode?.(n === null ? null : String((n as NodeDatum).id)))
      .onBackgroundClick(() => handlers.onClickNode?.(null))
      .onNodeDrag((n) => this.moveNode(n as NodeDatum))
      .onNodeDragEnd((n) => this.moveNode(n as NodeDatum))
      /**
       * No simulation, ever. `fx`/`fy`/`fz` pin outright and `cooldownTicks(0)` leaves no
       * tick to reset them on. Both, deliberately — the layout was decided in a pure
       * function and nothing in the render loop may hold an opinion about it.
       */
      .cooldownTicks(0)
      .warmupTicks(0)
      .graphData({
        nodes: this.model.nodes.map((n) => {
          const p = this.positions.get(n.id) ?? { x: 0, y: 0, z: 0 };
          return { ...n, x: p.x, y: p.y, z: p.z, fx: p.x, fy: p.y, fz: p.z };
        }),
        // Links are drawn by us; see the class comment.
        links: [],
      });

    const scene = this.graph.scene();

    /**
     * Depth, the light-theme way: a far node recedes by dissolving into the paper rather
     * than dimming toward black. Applies to sprites and lines alike and costs nothing,
     * which is why no per-node depth alpha is computed anywhere.
     */
    scene.fog = new THREE.Fog(PAPER.base, 260, 1400);
    this.graph.lights([new THREE.AmbientLight(0xffffff, 1)]);

    this.buildLinks(scene);

    // One reusable halo, parked invisible. Emphasis on paper is a soft same-hue glow UNDER
    // the node — it reads by subtracting contrast from its surroundings, where an additive
    // glow would only lighten the ground toward white.
    this.halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.disc, transparent: true, opacity: 0, depthWrite: false, fog: true,
    }));
    this.halo.renderOrder = -1;
    scene.add(this.halo);

    this.ignition = new Ignition(payload.dustCount);
    scene.add(this.ignition.points);

    this.graph.zoomToFit(0, 90);

    const c = this.graph.controls() as { autoRotate?: boolean; autoRotateSpeed?: number };
    c.autoRotateSpeed = 0.32;
    c.autoRotate = false;
  }

  /**
   * Turn the slow auto-orbit on or off. Off by default.
   *
   * It was on permanently, which is wrong for the same reason autoplay is wrong: a graph
   * you are trying to read should not be moving unless you asked it to. Reading a label
   * while the thing drifts is genuinely irritating, and there was no way to stop it.
   *
   * Driven from the loop below rather than left to the library. `OrbitControls.autoRotate`
   * only advances when something calls `controls.update()`, and whether `3d-force-graph`
   * does that every frame is not something its published surface promises.
   *
   * Never enabled under `prefers-reduced-motion` — a slowly rotating particle field is
   * close to a worst case for anyone who set that.
   */
  setOrbit(on: boolean): void {
    const wanted = on && !this.reduced;
    const c = this.graph.controls() as { autoRotate?: boolean };
    c.autoRotate = wanted;
    this.orbiting = wanted;
    if (wanted) this.tick();
  }

  /** Whether auto-orbit can be offered at all. */
  canOrbit(): boolean {
    return !this.reduced;
  }

  /**
   * All links as one `LineSegments` with per-vertex colours.
   *
   * Legitimate only because the layout is frozen: positions are written once and never
   * touched again, so the per-frame cost is a single draw call and emphasis is a write into
   * the colour attribute.
   */
  private buildLinks(scene: THREE.Scene): void {
    const links = this.model.links;
    const pos = new Float32Array(links.length * 6);
    const col = new Float32Array(links.length * 6);
    this.linkOrder = links.map((l) => l.key);

    const remember = (nodeId: string, index: number, end: 0 | 1): void => {
      const list = this.linksByNode.get(nodeId);
      if (list === undefined) this.linksByNode.set(nodeId, [{ index, end }]);
      else list.push({ index, end });
    };

    links.forEach((l, i) => {
      const a = this.positions.get(l.source) ?? { x: 0, y: 0, z: 0 };
      const b = this.positions.get(l.target) ?? { x: 0, y: 0, z: 0 };
      pos.set([a.x, a.y, a.z, b.x, b.y, b.z], i * 6);
      remember(l.source, i, 0);
      remember(l.target, i, 1);
      col.set([
        this.linkActive.r, this.linkActive.g, this.linkActive.b,
        this.linkActive.r, this.linkActive.g, this.linkActive.b,
      ], i * 6);
    });

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));

    this.linkMesh = new THREE.LineSegments(geom, new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.5,
      // Never additive: on paper an additive line lightens the ground and disappears.
      blending: THREE.NormalBlending,
      fog: true,
    }));
    scene.add(this.linkMesh);
  }

  private spriteFor(n: NodeDatum): THREE.Object3D {
    const existing = this.sprites.get(n.id);
    if (existing !== undefined) return existing;

    const colour = new THREE.Color(COLOR[n.node.type]);
    // A material per node, not per type: emphasis varies opacity and colour per node, and a
    // shared material would dim every peer of the same kind along with it.
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.disc,
      color: colour.clone(),
      transparent: true,
      blending: THREE.NormalBlending,
      depthWrite: false,
      fog: true,
    }));
    const r = radiusFor(n) * 2;
    sprite.scale.set(r, r, 1);

    this.sprites.set(n.id, sprite);
    this.baseColour.set(n.id, colour);
    this.baseScale.set(n.id, r);
    return sprite;
  }

  /** Apply an emphasis. Allocation-free and rebuild-free — this runs on every pointer move. */
  applyEmphasis(e: Emphasis): void {
    this.lastEmphasis = e;
    for (const [id, sprite] of this.sprites) {
      const base = this.baseColour.get(id);
      const scale = this.baseScale.get(id) ?? 1;
      if (base === undefined) continue;
      const mat = sprite.material as THREE.SpriteMaterial;

      // Not yet found: absent rather than dim. A target that has not been reached is not a
      // weak lead, it is not a lead.
      if (!this.isRevealed(id)) {
        mat.opacity = 0;
        continue;
      }

      const on = e.idle || e.nodes.has(id);
      if (on) {
        mat.color.copy(base);
        mat.opacity = 1;
        sprite.scale.setScalar(scale * (e.idle ? 1 : 1.18));
      } else {
        mat.color.copy(this.scratch.copy(base).lerp(this.paper, DIM_MIX));
        mat.opacity = DIM_OPACITY;
        sprite.scale.setScalar(scale);
      }
      sprite.scale.z = 1;
    }

    if (this.linkMesh !== null) {
      const attr = this.linkMesh.geometry.getAttribute('color') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      for (let i = 0; i < this.linkOrder.length; i += 1) {
        const key = this.linkOrder[i] as string;
        const c = !this.linkRevealedAt(i)
          ? this.paper
          : e.idle || e.links.has(key) ? this.linkActive : this.linkDim;
        const o = i * 6;
        arr[o] = c.r; arr[o + 1] = c.g; arr[o + 2] = c.b;
        arr[o + 3] = c.r; arr[o + 4] = c.g; arr[o + 5] = c.b;
      }
      attr.needsUpdate = true;
    }
  }

  private lastEmphasis: Emphasis = { idle: true, leads: new Set(), nodes: new Set(), links: new Set() };

  /**
   * A structural node is always present; a target appears only once a path reaches it.
   *
   * Map lookups rather than `find`. This runs once per node on every emphasis pass, and an
   * array scan inside that loop would make hover quadratic — 158 nodes is 25,000 comparisons
   * per pointer move, which is precisely the frame cost the whole no-rebuild design exists
   * to avoid.
   */
  private isRevealed(nodeId: string): boolean {
    if (this.revealed === null) return true;
    // Champions, bridges and entities are the roster, not the discovery — they stay put.
    if (this.nodeType.get(nodeId) !== 'target') return true;
    const leads = this.model.leadsByNode.get(nodeId);
    if (leads === undefined) return false;
    for (const l of leads) if (this.revealed.has(l)) return true;
    return false;
  }

  private linkRevealedAt(index: number): boolean {
    if (this.revealed === null) return true;
    const link = this.model.links[index];
    if (link === undefined) return false;
    for (const id of link.leadIds) if (this.revealed.has(id)) return true;
    return false;
  }

  /**
   * Enter live-run mode: nothing found yet, dust visible.
   *
   * Called the moment the target list is parsed — before a single profile is fetched — so
   * the user sees the scale of what they asked for before any money is spent.
   */
  startLiveRun(): void {
    this.revealed = new Set();
    // Reset first: a second replay must start from a cold shell, not from wherever the
    // previous one left the dust.
    this.ignition.reset();
    this.ignition.reveal();
    // Park every target back at its destination so a re-run does not inherit stale
    // mid-flight positions from the last one.
    for (const [id, sprite] of this.sprites) {
      const p = this.positions.get(id);
      if (p !== undefined) sprite.position.set(p.x, p.y, p.z);
    }
    this.applyEmphasis(this.lastEmphasis);
    this.tick();
  }

  /** A path was found: light the target and fly it in from the shell. */
  revealLead(leadId: string, targetNodeId: string): void {
    if (this.revealed === null) this.revealed = new Set();
    if (this.revealed.has(leadId)) return;
    this.revealed.add(leadId);

    const dest = this.positions.get(targetNodeId);
    const sprite = this.sprites.get(targetNodeId);
    if (dest !== undefined && sprite !== undefined) {
      const to = new THREE.Vector3(dest.x, dest.y, dest.z);
      const from = this.ignition.ignite(targetNodeId, to, performance.now());
      sprite.position.copy(from);
    }
    this.applyEmphasis(this.lastEmphasis);
    this.tick();
  }

  /** The run finished. Everything on screen, dust gone. */
  finishRun(): void {
    this.revealed = null;
    this.ignition.beginFadeOut();
    this.applyEmphasis(this.lastEmphasis);
    this.tick();
  }

  /**
   * The animation loop, running only while something is moving.
   *
   * Separate from the library's render loop, which draws every frame regardless. This one
   * only mutates — it parks itself the moment no flight is in the air, so a finished run
   * costs nothing.
   */
  private tick = (): void => {
    if (this.disposed) return;
    cancelAnimationFrame(this.raf);
    const now = performance.now();
    const dt = this.lastFrame === 0 ? 16 : now - this.lastFrame;
    this.lastFrame = now;

    const moving = this.ignition.step(now, dt);
    for (const [nodeId, state] of moving) {
      const sprite = this.sprites.get(nodeId);
      if (sprite === undefined) continue;
      sprite.position.copy(state.pos);
      const mat = sprite.material as THREE.SpriteMaterial;
      mat.opacity = Math.min(1, state.k * 1.4);
    }

    if (this.orbiting) {
      (this.graph.controls() as { update?: () => void }).update?.();
    }

    if (this.ignition.active || this.orbiting) {
      this.raf = requestAnimationFrame(this.tick);
    } else {
      this.lastFrame = 0;
      // Settle exactly on the frozen destination rather than wherever easing stopped.
      for (const [id, sprite] of this.sprites) {
        const p = this.positions.get(id);
        if (p !== undefined) sprite.position.set(p.x, p.y, p.z);
      }
      this.applyEmphasis(this.lastEmphasis);
    }
  };

  /**
   * Follow a dragged node with everything attached to it.
   *
   * Taking over link rendering bought a no-rebuild hover, and cost this: link vertices are
   * written once from the frozen layout, so a dragged node used to slide out from under its
   * own edges and leave them behind. The library would have handled it, but only by
   * rebuilding, which is the thing that made hover expensive in the first place.
   *
   * Rewriting two floats per attached edge is cheaper than either. Only the rows that touch
   * this node are touched, found through an index built alongside the geometry.
   */
  private moveNode(n: NodeDatum): void {
    const id = String(n.id);
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const z = n.z ?? 0;
    this.positions.set(id, { x, y, z });

    const sprite = this.sprites.get(id);
    if (sprite !== undefined) sprite.position.set(x, y, z);
    if (this.haloNode === id) this.halo.position.set(x, y, z);

    const rows = this.linksByNode.get(id);
    if (rows === undefined || this.linkMesh === null) return;
    const attr = this.linkMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    for (const { index, end } of rows) {
      const o = index * 6 + end * 3;
      arr[o] = x; arr[o + 1] = y; arr[o + 2] = z;
    }
    attr.needsUpdate = true;
  }

  /** Park the halo under one node, or hide it. */
  setHalo(nodeId: string | null): void {
    this.haloNode = nodeId;
    const mat = this.halo.material as THREE.SpriteMaterial;
    if (nodeId === null) {
      mat.opacity = 0;
      return;
    }
    const p = this.positions.get(nodeId);
    const base = this.baseColour.get(nodeId);
    if (p === undefined || base === undefined) {
      mat.opacity = 0;
      return;
    }
    this.halo.position.set(p.x, p.y, p.z);
    const r = (this.baseScale.get(nodeId) ?? 4) * 3.1;
    this.halo.scale.set(r, r, 1);
    mat.color.copy(base);
    mat.opacity = 0.2;
  }

  /**
   * Ease the camera to frame a set of nodes.
   *
   * Only ever called on an explicit pin. Nothing moves the camera automatically — flying to
   * each new edge over a two-hour run is nauseating, and the design rules it out.
   */
  frameNodes(ids: ReadonlySet<string>, durationMs = 700): void {
    if (ids.size === 0) return;
    let cx = 0; let cy = 0; let cz = 0; let n = 0;
    for (const id of ids) {
      const p = this.positions.get(id);
      if (p === undefined) continue;
      cx += p.x; cy += p.y; cz += p.z; n += 1;
    }
    if (n === 0) return;
    cx /= n; cy /= n; cz /= n;

    let spread = 0;
    for (const id of ids) {
      const p = this.positions.get(id);
      if (p === undefined) continue;
      spread = Math.max(spread, Math.hypot(p.x - cx, p.y - cy, p.z - cz));
    }
    const distance = Math.max(90, spread * 3.2 + 70);

    // Approach along the current view direction, so framing never spins the world.
    const cam = this.graph.camera();
    const dir = new THREE.Vector3(cam.position.x, cam.position.y, cam.position.z);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
    dir.normalize();

    this.graph.cameraPosition(
      { x: cx + dir.x * distance, y: cy + dir.y * distance, z: cz + dir.z * distance },
      { x: cx, y: cy, z: cz },
      // Framing still happens under reduced motion; it just arrives rather than travels.
      this.reduced ? 0 : durationMs,
    );
  }

  instance(): ForceGraph3DInstance {
    return this.graph;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ignition.dispose();
    this.graph._destructor();
    for (const s of this.sprites.values()) (s.material as THREE.SpriteMaterial).dispose();
    this.sprites.clear();
    (this.halo.material as THREE.SpriteMaterial).dispose();
    if (this.linkMesh !== null) {
      this.linkMesh.geometry.dispose();
      (this.linkMesh.material as THREE.Material).dispose();
    }
    this.disc.dispose();
  }
}
