/**
 * Minimal declarations for `d3-force-3d`, which ships untyped.
 *
 * Only the surface `layout.ts` actually uses. Declaring it here rather than reaching for
 * `any` keeps the layout module honest under `strict` — a typo in a force name should be a
 * compile error, not a silently absent force that changes where every node lands.
 */
declare module 'd3-force-3d' {
  export interface SimulationNode {
    x?: number;
    y?: number;
    z?: number;
    vx?: number;
    vy?: number;
    vz?: number;
    index?: number;
  }

  export interface Simulation<N> {
    nodes(): N[];
    force(name: string, force: unknown): Simulation<N>;
    stop(): Simulation<N>;
    tick(iterations?: number): Simulation<N>;
    alpha(a: number): Simulation<N>;
    alphaDecay(a: number): Simulation<N>;
    numDimensions(n: number): Simulation<N>;
  }

  export interface LinkForce<N, L> {
    id(fn: (n: N) => string): LinkForce<N, L>;
    links(links: L[]): LinkForce<N, L>;
    distance(d: number | ((l: L) => number)): LinkForce<N, L>;
    strength(s: number | ((l: L) => number)): LinkForce<N, L>;
  }

  export interface ManyBodyForce {
    strength(s: number): ManyBodyForce;
    distanceMax(d: number): ManyBodyForce;
  }

  export interface CollideForce {
    radius(r: number | ((n: unknown) => number)): CollideForce;
    strength(s: number): CollideForce;
  }

  export interface CenterForce {
    strength(s: number): CenterForce;
  }

  export function forceSimulation<N>(nodes?: N[], numDimensions?: number): Simulation<N>;
  export function forceLink<N, L>(links?: L[]): LinkForce<N, L>;
  export function forceManyBody(): ManyBodyForce;
  export function forceCenter(x?: number, y?: number, z?: number): CenterForce;
  export function forceCollide(radius?: number): CollideForce;
}
