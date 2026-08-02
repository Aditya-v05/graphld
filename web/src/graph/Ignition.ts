import * as THREE from 'three';
import { dustPositions } from '@core/web/layout.js';
import { prefersReducedMotion } from './motion.js';
import { COLOR, PAPER } from './theme.js';

/**
 * The cold shell, and the animation that pulls a target out of it.
 *
 * The dust is one `THREE.Points` and never a graph node. That is not an optimisation, it is
 * the whole reason the payload can ship a COUNT instead of 4,351 people's names: a particle
 * nobody can click renders identically whether or not it knows who it stands for.
 *
 * Ignition works only because the layout is frozen. A target's destination was decided
 * before the run started, so when its path is found the sprite can be flown from a claimed
 * dust point to a coordinate that is not going to move. With a live simulation there would
 * be nothing to aim at.
 */

/** Long enough to read as a journey, short enough that 75 of them do not feel like a queue. */
export const IGNITION_MS = 900;

/**
 * With reduced motion the target does not fly — it fades in at its destination.
 *
 * Still 180ms rather than zero, because an instant pop is its own kind of jarring and the
 * fade is the part that says "this is new". What goes away is the travel, not the news.
 */
export const IGNITION_REDUCED_MS = 180;

interface Flight {
  nodeId: string;
  dustIndex: number;
  from: THREE.Vector3;
  to: THREE.Vector3;
  startedAt: number;
  done: boolean;
}

const smoothstep = (k: number): number => k * k * (3 - 2 * k);

export class Ignition {
  readonly points: THREE.Points;
  private readonly geom: THREE.BufferGeometry;
  private readonly colours: Float32Array;
  private readonly count: number;
  private readonly flights: Flight[] = [];
  private nextDust = 0;
  private fade = 1;
  private fading = false;

  private readonly cold = new THREE.Color(COLOR.dust);
  private readonly hot = new THREE.Color(COLOR.target);
  private readonly paper = new THREE.Color(PAPER.base);
  private readonly scratch = new THREE.Color();
  private readonly reduced = prefersReducedMotion();
  private readonly duration = prefersReducedMotion() ? IGNITION_REDUCED_MS : IGNITION_MS;

  constructor(dustCount: number) {
    this.count = Math.max(0, dustCount);
    const pos = dustPositions(this.count);
    this.colours = new Float32Array(this.count * 3);
    for (let i = 0; i < this.count; i += 1) {
      this.colours[i * 3] = this.cold.r;
      this.colours[i * 3 + 1] = this.cold.g;
      this.colours[i * 3 + 2] = this.cold.b;
    }

    this.geom = new THREE.BufferGeometry();
    this.geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geom.setAttribute('color', new THREE.BufferAttribute(this.colours, 3));

    this.points = new THREE.Points(this.geom, new THREE.PointsMaterial({
      size: 2.2,
      sizeAttenuation: true,
      vertexColors: true,
      transparent: true,
      opacity: 0.55,
      // Never additive. On paper an additive particle lightens the ground and vanishes.
      blending: THREE.NormalBlending,
      depthWrite: false,
      fog: true,
    }));
    this.points.visible = false;
  }

  /** Show the shell. Called the instant the target list is parsed, before anything is spent. */
  reveal(): void {
    if (this.count > 0) this.points.visible = true;
  }

  /**
   * Return to a cold shell so a run can be watched again.
   *
   * Without this a second replay rendered nothing at all, and the failure was silent in the
   * worst way: `finishRun` leaves `fading` true and `fade` at zero, so `active` reports
   * false, the animation loop never starts, and the dust material sits at zero opacity.
   * Every individual piece was behaving correctly — the object simply had no way back to
   * its starting state, which is easy to miss when the happy path is only ever run once.
   */
  reset(): void {
    this.flights.length = 0;
    this.nextDust = 0;
    this.fading = false;
    this.fade = 1;
    const mat = this.points.material as THREE.PointsMaterial;
    mat.opacity = 0.55;
    const colourAttr = this.geom.getAttribute('color') as THREE.BufferAttribute;
    for (let i = 0; i < this.count; i += 1) {
      colourAttr.setXYZ(i, this.cold.r, this.cold.g, this.cold.b);
    }
    colourAttr.needsUpdate = true;
    this.points.visible = false;
  }

  /**
   * Claim a dust point and begin flying `nodeId` from it to `to`.
   *
   * The claimed point is spent — the shell shrinks by one as each path is found, which is
   * what makes the dust an honest progress display rather than decoration.
   */
  ignite(nodeId: string, to: THREE.Vector3, now: number): THREE.Vector3 {
    const dustIndex = this.count === 0 ? -1 : this.nextDust % this.count;
    this.nextDust += 1;

    const from = new THREE.Vector3();
    // Reduced motion: start at the destination, so the sprite fades in without travelling.
    if (this.reduced) {
      from.copy(to);
      this.flights.push({ nodeId, dustIndex, from, to: to.clone(), startedAt: now, done: false });
      return from;
    }
    if (dustIndex >= 0) {
      const p = this.geom.getAttribute('position') as THREE.BufferAttribute;
      from.set(p.getX(dustIndex), p.getY(dustIndex), p.getZ(dustIndex));
    } else {
      from.copy(to).multiplyScalar(2.4);
    }

    this.flights.push({ nodeId, dustIndex, from, to: to.clone(), startedAt: now, done: false });
    return from;
  }

  /** Fade the shell out. The resting state is the constellation alone. */
  beginFadeOut(): void {
    this.fading = true;
  }

  /**
   * Advance every flight. Returns the current position of each one still in the air, plus
   * the ones that finished this frame so the caller can settle them exactly on target.
   *
   * Allocation-free apart from the returned map, which is small: at most a handful of
   * flights overlap even when 75 leads land across a run.
   */
  step(now: number, dt: number): Map<string, { pos: THREE.Vector3; k: number; done: boolean }> {
    const out = new Map<string, { pos: THREE.Vector3; k: number; done: boolean }>();
    const colourAttr = this.geom.getAttribute('color') as THREE.BufferAttribute;
    let colourDirty = false;

    for (const f of this.flights) {
      if (f.done) continue;
      const raw = Math.min(1, (now - f.startedAt) / this.duration);
      const k = smoothstep(raw);
      const pos = new THREE.Vector3().lerpVectors(f.from, f.to, k);
      f.done = raw >= 1;
      out.set(f.nodeId, { pos, k, done: f.done });

      // The claimed speck heats up, then cools into the paper as its target arrives.
      if (f.dustIndex >= 0) {
        const c = raw < 0.5
          ? this.scratch.copy(this.cold).lerp(this.hot, raw * 2)
          : this.scratch.copy(this.hot).lerp(this.paper, (raw - 0.5) * 2);
        colourAttr.setXYZ(f.dustIndex, c.r, c.g, c.b);
        colourDirty = true;
      }
    }

    if (this.fading && this.fade > 0) {
      this.fade = Math.max(0, this.fade - dt / 1200);
      const mat = this.points.material as THREE.PointsMaterial;
      mat.opacity = 0.55 * this.fade;
      if (this.fade === 0) this.points.visible = false;
    }

    if (colourDirty) colourAttr.needsUpdate = true;
    return out;
  }

  /** Any flight still in the air? Lets the caller park its loop when nothing is moving. */
  get active(): boolean {
    return this.fading ? this.fade > 0 : this.flights.some((f) => !f.done);
  }

  dispose(): void {
    this.geom.dispose();
    (this.points.material as THREE.Material).dispose();
  }
}
