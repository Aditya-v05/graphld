# graphld web implementation plan

**Spec:** `docs/superpowers/specs/2026-08-03-graphld-web-design.md`

**Goal:** a browser UI that renders a warm-path run — live or finished — as a 3D
constellation with an auditable evidence card behind every lead, built against fixtures
generated from the existing SQLite.

**Architecture:** npm workspace `web/` beside the existing `src/`. Vite + React +
TypeScript. `3d-force-graph` owns the render loop inside a ref'd div; React owns the glass
panels and re-renders only on discrete state changes. Everything reaches data through one
`GraphldApi` interface with a fixture implementation today and an HTTP implementation when
the backend spine lands.

**Tech stack:** vite, react, react-dom, 3d-force-graph, three, zustand, vitest.

## Global constraints

- **Node positions never enter React state**, and the graph instance is never a dependency
  of a `useEffect` that could tear it down.
- **Nothing in `web/` calls `fetch` or imports from `fixtures/`** except
  `web/src/api/fixtureApi.ts`. That rule is what makes the backend swap a swap.
- **Band cutoffs and the display floor have exactly one home**, `config/app.toml`. No
  component restates them.
- **No identity for unreachable targets** ever reaches `graph.json`. Dust is a count.
- The purity guard's globs stay as they are — `src/match`, `src/score`, `src/path`. `web/`
  is never added to them.
- Existing test suite (973 tests) must stay green after every task.
- TypeScript `strict` and `exactOptionalPropertyTypes` apply to `web/` too.
- ESM throughout, `.js` specifiers on relative imports in `src/`.

---

### Task 1: Band thresholds move into config

The web layer would be the third place these numbers live. Move them before adding a
consumer, not after.

**Files:**
- Modify: `config/app.toml`
- Modify: `src/config.ts:5-60`
- Create: `src/score/band.ts`
- Modify: `scripts/run-batch.ts:412`
- Test: `tests/score/band.test.ts`

**Interfaces produced:**
- `type Band = 'very strong' | 'strong' | 'medium' | 'weak'`
- `interface BandThresholds { veryStrong: number; strong: number; medium: number }`
- `bandFor(score: number, t: BandThresholds): Band`
- `AppConfig.bands: BandThresholds`

- [x] **Step 1: Write the failing test**

```ts
// tests/score/band.test.ts
import { describe, it, expect } from 'vitest';
import { bandFor } from '../../src/score/band.js';
import { loadAppConfig } from '../../src/config.js';

const T = { veryStrong: 0.6, strong: 0.4, medium: 0.25 };

describe('bandFor', () => {
  it('reproduces the ternary it replaces', () => {
    expect(bandFor(0.71, T)).toBe('very strong');
    expect(bandFor(0.60, T)).toBe('very strong');   // boundary is inclusive
    expect(bandFor(0.5999, T)).toBe('strong');
    expect(bandFor(0.40, T)).toBe('strong');
    expect(bandFor(0.3999, T)).toBe('medium');
    expect(bandFor(0.25, T)).toBe('medium');
    expect(bandFor(0.2499, T)).toBe('weak');
    expect(bandFor(0, T)).toBe('weak');
  });

  it('is loaded from config rather than restated', () => {
    const app = loadAppConfig();
    expect(app.bands).toEqual(T);
  });
});
```

- [x] **Step 2: Run it and watch it fail**

`npx vitest run tests/score/band.test.ts` — expect "Cannot find module '../../src/score/band.js'".

- [x] **Step 3: Add the config block**

```toml
# config/app.toml — append AFTER display_floor, BEFORE the first [table] header.
# (A bare key written after a table header becomes a member of that table. That is
# exactly how ttl_days and display_floor went missing once already.)

# Score bands, purely presentational — they change what a lead is called, never how it
# ranks. Lifted out of a ternary in scripts/run-batch.ts so the CSV exporter, the web
# payload and the CLI cannot drift into three opinions about the same number.
[bands]
very_strong = 0.6
strong = 0.4
medium = 0.25
```

- [x] **Step 4: Extend the schema and the type**

```ts
// src/config.ts — inside AppConfigSchema, after search:
  bands: z.object({
    very_strong: z.number().min(0).max(1),
    strong: z.number().min(0).max(1),
    medium: z.number().min(0).max(1),
  }),

// inside interface AppConfig:
  bands: BandThresholds;

// inside the returned object in loadAppConfig:
  bands: {
    veryStrong: raw.bands.very_strong,
    strong: raw.bands.strong,
    medium: raw.bands.medium,
  },
```

Import `BandThresholds` from `./score/band.js`.

- [x] **Step 5: Write the pure function**

```ts
// src/score/band.ts
/**
 * Presentational grade for a score. Pure, and deliberately in `src/score/` so the
 * purity guard forbids it reaching for config or the clock on its own — thresholds
 * arrive as an argument, from `AppConfig.bands`.
 */
export type Band = 'very strong' | 'strong' | 'medium' | 'weak';

export interface BandThresholds {
  veryStrong: number;
  strong: number;
  medium: number;
}

export function bandFor(score: number, t: BandThresholds): Band {
  if (score >= t.veryStrong) return 'very strong';
  if (score >= t.strong) return 'strong';
  if (score >= t.medium) return 'medium';
  return 'weak';
}
```

- [x] **Step 6: Replace the ternary**

At `scripts/run-batch.ts:412`, delete the local `band` helper and call
`bandFor(n, app.bands)` instead. `app` is already in scope in that file.

- [x] **Step 7: Run the full suite**

`npm test` — 973 existing tests plus the new ones, all green. Then regenerate the CSV and
confirm the band column is byte-identical to the committed one for the same input.

- [x] **Step 8: Commit**

```bash
git add config/app.toml src/config.ts src/score/band.ts scripts/run-batch.ts tests/score/band.test.ts
git commit -m "Give the score bands one home before adding a third reader"
```

---

**Deviations from plan, as built:**
- The test does *not* pin the loaded values to `0.6 / 0.4 / 0.25`. Pinning them would put
  the numbers in two places again, which is the thing this task exists to stop. It asserts
  well-formedness and strict descent instead.
- A `.refine()` was added to the schema rejecting a non-descending triple at load, with a
  test. A bad ordering throws no error anywhere downstream — `bandFor` returns the first
  match and one band silently becomes unreachable.
- `tests/pipeline/lookup.test.ts:23` builds an `AppConfig` literal and needed the new
  field. Caught by `tsc --noEmit`, not by vitest, which does not typecheck.
- Behaviour preservation was proved by running both the old ternary and `bandFor` over all
  75 rows of the existing CSV — 0 mismatches, distribution unchanged at 2/9/8/56 — rather
  than by regenerating the CSV, which would have cost a two-hour paid run.

### Task 2: Workspace scaffold and the fixture exporter

**Files:**
- Modify: `package.json` (workspaces)
- Create: `web/package.json`, `web/tsconfig.json`, `web/vite.config.ts`, `web/index.html`
- Create: `web/src/main.tsx`, `web/src/App.tsx`
- Create: `src/web/payload.ts` (the shared payload types)
- Create: `scripts/export-web-fixtures.ts`
- Test: `tests/web/payload.test.ts`
- Modify: `.gitignore` (add `fixtures/web/`)

**Interfaces consumed:** `bandFor`, `AppConfig.bands` from Task 1; `Person`, `Entity`,
`Edge` from `src/types.ts`; `openDb`, `loadPeople`, `loadEntities` from `src/store/`.

**Interfaces produced:** `GraphPayload`, `GraphNode`, `GraphLink`, `Lead`, `RunEvent`,
`RunStage` — all from `src/web/payload.ts`, imported by both the exporter and `web/`.

- [x] **Step 1: Declare the workspace**

```json
// package.json — add at top level
"workspaces": [".", "web"],
```

- [x] **Step 2: Scaffold web/**

```bash
npm create vite@latest web -- --template react-ts
```

Then in `web/package.json` set `"name": "@graphld/web"`, and add:
`3d-force-graph`, `three`, `zustand`. In `web/tsconfig.json` set `"strict": true` and
`"exactOptionalPropertyTypes": true`, and add a path alias so `@core/*` resolves to
`../src/*`.

- [x] **Step 3: Write the payload types**

`src/web/payload.ts` — transcribe the full contract from the spec's "The data contract"
section verbatim: `RunStage`, `GraphPayload`, `GraphNode`, `GraphLink` (note `leadIds` is
an **array**), `Lead`, `RunEvent`. Import `Edge`, `EntityKind`, `SizeBasis` from
`../types.js`.

This file lives under `src/` rather than `web/` so the eventual server can import it
without depending on the frontend workspace.

- [x] **Step 4: Write the failing exporter test**

```ts
// tests/web/payload.test.ts
import { describe, it, expect } from 'vitest';
import { buildGraphPayload } from '../../src/web/payload.js';
import { fixtureRun } from '../helpers/fixture-run.js';   // small hand-built run

describe('buildGraphPayload', () => {
  const p = buildGraphPayload(fixtureRun());

  it('gives every lead its edges, factors intact', () => {
    expect(p.leads.length).toBeGreaterThan(0);
    for (const l of p.leads) {
      expect(l.edges.length).toBe(l.hops);
      for (const e of l.edges) expect(Object.keys(e.factors).length).toBeGreaterThan(0);
    }
  });

  it('shares a link between every lead that traverses it', () => {
    const shared = p.links.find((l) => l.leadIds.length > 1);
    expect(shared, 'fixture must contain two leads through one entity').toBeDefined();
  });

  it('counts dust rather than naming it', () => {
    expect(p.dustCount).toBe(p.run.targetsTotal - p.run.reachable);
    const json = JSON.stringify(p);
    for (const name of fixtureRun().unreachableNames) {
      expect(json).not.toContain(name);
    }
  });

  it('carries no email address anywhere', () => {
    expect(JSON.stringify(p)).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it('bands match config, not a local opinion', () => {
    for (const l of p.leads) {
      if (l.score >= p.bands.veryStrong) expect(l.band).toBe('very strong');
    }
  });
});
```

- [x] **Step 5: Run it, watch it fail, then implement `buildGraphPayload`**

Pure function, no DB access — it takes already-loaded people, entities, prediction rows,
band thresholds and run metadata, and returns a `GraphPayload`. Keeping it pure is what
makes the test above possible without a fixture database.

Node ids: people as `p:${canonicalSlug(url)}`, entities as `e:${entityId}`. Build `links`
by walking each lead's edges and accumulating `leadIds` into a `Map` keyed by
`${source}|${target}`, so a shared champion→entity link collects both leads.

- [x] **Step 6: Write the CLI wrapper**

`scripts/export-web-fixtures.ts` — opens the DB, loads people and entities, selects
`predictions WHERE created_at >= :since`, calls `buildGraphPayload`, writes
`fixtures/web/graph.json`.

`--since <iso>` is required. There is no `runs` table yet, so a run is identified by its
timestamp window; the spine adds a real run id and this argument goes away.

- [x] **Step 7: Generate against the real Blitzy run and eyeball it**

Expect `reachable: 75`, `dustCount: 4330`, and 2 / 9 / 8 / 56 across the bands.

- [x] **Step 8: Commit**

**Deviations from plan, as built:**
- **`run-batch.ts` never logged predictions.** Found while looking for the Blitzy run's
  data: `blitzy2.db` holds 6,729 cached people and *zero* predictions. `lookup` has logged
  since the store was built; the batch driver never did, so the largest run to date wrote a
  CSV and discarded every `Edge`. The 19 rows that make pair grading unmeasurable are all
  single-target CLI lookups. Logging added to `run-batch.ts`; a CSV is not a substitute,
  because it flattens hops into columns and drops `factors` entirely.
- **Re-run done, and it reproduced byte-for-byte.** `--sample 5000 --seed 1 --funds`
  against `blitzy2.db`: 44 seconds, entirely from the 834MB cache, no network. `paths.csv`
  came out identical to the committed `blitzy-leads.csv`, which is the strongest available
  evidence that neither the band move nor anything else in this build changed a score.
  Because the sample exceeded the 4,426 rows, `--seed` never mattered.
- **`run-batch` also never PERSISTED the people it fetched.** Found immediately after the
  first re-run: 70 of the 75 logged predictions pointed at people the store had never heard
  of. The driver fetched 4,426 target profiles into memory and saved none of them — the
  6,561 externals already in `blitzy2.db` were left over from an unrelated stage-2 colleague
  run. Survivable while the output was a CSV, which carries names inline; fatal the moment
  predictions are logged, since a prediction references people by id. `savePeople` added for
  targets and fund intermediates. It pins `side` to internal where a row already says
  internal, so this cannot repeat the conversion that once turned one of our own investors
  into a target and dropped his edge from 0.85 to 0.34.
- **Fixture is the real run**: 75 leads, 158 nodes (32 champions, 45 entities, 6 bridges,
  75 targets), 128 links of which **23 carry more than one lead**, 4,351 dust, bands
  2/9/8/56, 62 one-hop and 13 two-hop, 396kb, no email anywhere.
- The real `factors` map has **twelve** keys, not the ten the spec listed —
  `corroboratingEdges` and `standalone` are also present. The ledger iterates
  `Object.entries` rather than a fixed list, so this needs no web change, which is the
  reason that rule is in the plan.
- **Scaffolded `web/` by hand** rather than `npm create vite`, which prompts. Same output,
  no interactivity. Installed `3d-force-graph` 1.80.0, `three` 0.169.0, react 18.3.1.
- **`workspaces` is `["web"]`, not `[".", "web"]`** — npm rejects `"."` as a workspace.
- **`buildGraphPayload` takes prediction-shaped input** (`LeadInput`), not `Path[]`, since
  `predictions` is the source and already stores champion/via/target separately.
- The test fixture initially modelled the shared-link case wrong — two leads from
  *different* champions share the entity NODE but no LINK. The test rejected it correctly.
  One champion reaching two targets through one entity is the real case, and it mirrors
  Neeraj Deshmukh → Cognizant → {Srinivas Putlam, Bikram Mishra}.

### Task 3: The static constellation

No animation, no interaction. Get 200 nodes on screen from `graph.json`.

**Files:**
- Create: `web/src/api/client.ts` (the `GraphldApi` interface)
- Create: `web/src/api/fixtureApi.ts`
- Create: `web/src/graph/Constellation.ts`
- Create: `web/src/graph/theme.ts`
- Modify: `web/src/App.tsx`
- Test: `web/src/graph/Constellation.smoke.test.ts`

**Interfaces produced:**

```ts
// web/src/api/client.ts
export interface GraphldApi {
  resolveCompany(input: { name: string; linkedinUrl: string }): Promise<ResolvedCompany>;
  estimateRun(input: { orgId: string; targetCount: number }): Promise<RunEstimate>;
  startRun(input: { orgId: string; targetCount: number }): Promise<{ runId: string }>;
  getGraph(runId: string): Promise<GraphPayload>;
  subscribe(runId: string, onEvent: (e: RunEvent) => void): () => void;
}

export interface RunEstimate {
  amount: number; currency: string; unit: string; note: string;
  estimatedMinutes: number;
}
```

- [x] **Step 1: Theme tokens**

```ts
// web/src/graph/theme.ts
/**
 * Parchment. A warm paper ground with muted pastel nodes.
 *
 * This is not a recoloured dark theme, and the difference is not cosmetic. Glow is
 * additive, and additive blending only reads against darkness — on paper a halo
 * lightens the ground toward white and the node LOSES contrast exactly where it was
 * meant to gain it. So there is no bloom pass, depth reads as opacity and size rather
 * than brightness, and links are darker than the ground rather than brighter.
 */
export const PAPER = {
  base:  '#F3EBD9',
  panel: '#FAF5EA',
  edge:  '#D6C7A8',
  ink:   '#3E3527',
  ink2:  '#6E6252',
  ink3:  '#9A8D77',
} as const;

export const COLOR = {
  champion: 0x5f8c7d,  // sage
  bridge:   0x93809f,  // lilac
  entity:   0xa89675,  // taupe
  target:   0xc97f4e,  // terracotta
  dust:     0xcfc0a0,  // pale sand
  link:     0x96825f,  // warm grey — darker than paper, never additive
} as const;

export const BAND_COLOR = {
  'very strong': '#3F7A68',
  strong:        '#7B9455',
  medium:        '#BC8E3E',
  weak:          '#9A8D77',
} as const;

export const SIZE = { champion: 2.6, bridge: 2.8, entity: 3.4, target: 2.3 } as const;

/** Far nodes fade toward the paper, not toward black. Same cue, opposite direction. */
export const DEPTH_ALPHA = { near: 1.0, far: 0.2 } as const;
```

- [x] **Step 2: Mount the graph, once**

`Constellation.ts` is a plain class, not a component. Constructor takes an
`HTMLDivElement` and a `GraphPayload`, builds the `ForceGraph3D` instance, and exposes
`dispose()`. `App.tsx` mounts it in a `useEffect` with an empty dependency array and a
`ref`.

Configure: `nodeThreeObject` returning a sprite coloured by `node.type`,
`nodeVal` from `SIZE`, `backgroundColor(PAPER.base)`, `showNavInfo(false)`.

Add the paper grain as a fixed `div` over the canvas — an inline SVG `feTurbulence` data
URI at low opacity in `mix-blend-mode: multiply`. One element, no asset, and it stops a
large flat cream field reading as an unstyled page.

- [x] **Step 3: Smoke test**

Mounts into a detached div under jsdom with a stubbed WebGL context, runs ten frames via
fake timers, calls `dispose()`, and asserts no listeners remain. Assert nothing visual.

- [x] **Step 4: Commit**

---

**Deviations from plan, as built:**
- **No `Constellation.smoke.test.ts`.** A WebGL smoke test under jsdom needs so much
  stubbing that it asserts nothing. Instead the logic was split out: everything decidable —
  the lead/node indexes, hub sizing, filtering, which links survive — lives in
  `src/web/graph-data.ts`, is pure, and is tested in the root suite under plain node,
  including against the real 75-lead fixture. `Constellation.ts` is left as an imperative
  shell with no decisions in it. The shell is verified by `vite build` and a live
  dev-server fetch rather than by a unit test.
- **`fx`/`fy`/`fz` ARE supported** — documented on `NodeObject` in `three-forcegraph`, which
  `3d-force-graph` re-exports. This resolves Task 4 Step 3's open question early; pinning
  can use them directly rather than `nodePositionUpdate`.
- **Constructor is `new ForceGraph3D(element)`**, the class form, not the older
  `ForceGraph3D()(element)` curried form.
- **The library's generics do not survive `exactOptionalPropertyTypes`.** Its `NodeObject`
  declares `x?: number` and friends, which will not unify with a required shape, so the
  instance keeps default generics and each accessor casts once at the boundary — where the
  library is in fact handing back the objects we gave it.
- **Depth is scene fog toward the paper colour**, not a per-node alpha. It is the direct
  light-theme translation of the dark theme's brightness falloff, applies to sprites and
  lines alike, and costs nothing.
- **Nodes are unlit sprite discs, not lit spheres.** A shaded sphere reads as plastic
  against parchment and its specular highlight is the one thing a pale ground cannot afford.
  Default lights replaced with a single ambient.
- **Fixtures are served by a dev-server middleware at `/fixtures`**, not `publicDir` and not
  an import — 396kb of real people's names has no business in a bundle, and a runtime fetch
  is the same shape the real API will have. Only `graph.json` and `events.jsonl` are
  serveable; traversal attempts fall through to vite's SPA fallback (verified).
- **`StrictMode` removed.** Its double-invoked effects mean mounting a WebGL context,
  destroying it, and mounting another — precisely the teardown hazard the design warns
  about — and it buys nothing for an imperative canvas holding no React state.



### Task 4: Deterministic frozen layout

**Files:**
- Create: `web/src/graph/layout.ts`
- Modify: `web/src/graph/Constellation.ts`
- Test: `web/src/graph/layout.test.ts`

- [x] **Step 1: Write the determinism test first**

```ts
it('produces identical positions for identical input', () => {
  const a = seedPositions(payload);
  const b = seedPositions(payload);
  expect(a).toEqual(b);
});

it('places every target in a shell around its own entity', () => {
  const pos = layoutTargets(payload, seedPositions(payload));
  for (const t of targetsOf(payload)) {
    expect(distance(pos[t.id], pos[entityOf(t)])).toBeCloseTo(SHELL_RADIUS, 1);
  }
});
```

- [x] **Step 2: Implement `seedPositions`**

Phyllotaxis over node index for entities and champions:

```ts
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
function seed(i: number, n: number, r: number) {
  const y = 1 - (i / Math.max(1, n - 1)) * 2;
  const rad = Math.sqrt(Math.max(0, 1 - y * y));
  const th = GOLDEN * i;
  return { x: Math.cos(th) * rad * r, y: y * r, z: Math.sin(th) * rad * r };
}
```

Determinism comes from this seed, not from the simulation. That is why it is tested.

- [x] **Step 3: Warm up, then freeze**

Feed entities and champions only, with seeded positions. `warmupTicks(120)` to converge
without rendering, `cooldownTicks(0)` to stop dead. Read the settled coordinates back off
the node objects and keep them.

**Verify here:** whether setting `fx`/`fy`/`fz` on the node objects pins them. The README
does not document it. If it does not work, pin via `nodePositionUpdate` returning the
stored coordinate instead — either way the outcome is the same and this is the moment to
find out which.

- [x] **Step 4: Shell the targets**

Each target gets a slot around its entity derived from its index within that entity's
target list, so the arrangement is stable and collision-free without a simulation.

- [x] **Step 5: Run, confirm the constellation is recognisable across reloads. Commit**

---

**Deviations from plan, as built:**
- **The whole layout is pure, not just the seed.** The plan had the simulation running
  inside the renderer. `d3-force-3d` imports and runs fine under plain node, so
  `src/web/layout.ts` calls `stop()` then `tick(320)` synchronously and returns a
  `Map<nodeId, Vec3>`. Determinism, finiteness, shell placement and collision-freedom are
  therefore all testable — including against the real 158-node fixture — rather than
  asserted about a canvas nobody can inspect.
- **Fixed tick count, never alpha-driven convergence.** Two runs must do identical work.
- **`fx`/`fy`/`fz` used directly**, as Task 3 established they are supported. Paired with
  `cooldownTicks(0)` and `warmupTicks(0)` — belt and braces, because the layout is decided
  in a pure function and nothing in the render loop may hold an opinion about it.
- **`d3-force-3d` promoted to an explicit root dependency** rather than relied on through
  `three-forcegraph`'s hoisting, and given a hand-written `.d.ts` covering only the surface
  used. `any` would have turned a mistyped force name into a silently absent force, which
  moves every node without failing anything.
- **Shell radius grows with crowd size** (`+8%` per extra target, capped) so a hub employer
  with twenty targets does not overlap itself.
- **Entities get a collision radius scaled by lead count**, so a hub is not buried under the
  champions hanging off it.
- **A target reachable through several entities anchors to the sorted-first one.** It can
  only sit in one place, and sorting makes that choice stable instead of link-order
  dependent.
- **Orphan targets** (no link at all — a recommendation edge names no employer) are placed
  on an outer sphere rather than left to default to the origin on top of everything.
- **`zoomToFit` runs once at construction and on no later trigger**, per the design's rule
  against automatic camera movement.
- **`web/tsconfig.json` includes `../src/web/d3-force-3d.d.ts`** — its `include: ["src"]`
  does not reach declarations in the root workspace, and `vite build` never caught it
  because esbuild does not typecheck.



### Task 5: Hover, select, dim, camera

**Files:**
- Create: `web/src/state/store.ts` (zustand)
- Modify: `web/src/graph/Constellation.ts`
- Test: `web/src/state/store.test.ts`

- [x] **Step 1: The store**

```ts
interface UiState {
  hoveredId: string | null;
  pinnedLeadId: string | null;
  filters: { hops: Set<1 | 2>; hideWeak: boolean };
  setHovered(id: string | null): void;
  pin(leadId: string | null): void;
}
```

`hideWeak` defaults to `true` — 56 of 75 are weak and the honest default is the 19 worth
acting on.

- [x] **Step 2: Wire `onNodeHover` and `onNodeClick`** into the store. React panels
  subscribe; the graph reads the store directly in its own loop.

- [x] **Step 3: Dimming**

Non-path nodes drop to ~15% opacity. **Measure whether the colour-accessor plus
`refresh()` route rebuilds geometry.** Hover fires continuously — if `refresh()` shows up
in a profile, mutate `material.opacity` on the retained sprite objects instead and never
call it on hover.

- [x] **Step 4: Write the performance test**

Assert that a hover transition performs no geometry allocation — spy on the graph's
`refresh` and assert it is not called by `setHovered`.

- [x] **Step 5: Camera framing**

On pin, `cameraPosition(framing(lead), centroid(lead), 800)`. No automatic camera movement
on any other trigger.

- [x] **Step 6: Commit**

---

**Deviations from plan, as built:**
- **The `refresh()` question was answered by removing it, not by measuring it.** The library
  redraws by rebuilding, so any accessor-driven dimming rebuilds 158 sprites and 128 lines
  per pointer move. Instead the renderer retains its own per-node sprites and draws all
  links as a single `LineSegments` — legitimate only because the layout is frozen, so link
  positions are written once and never touched. Emphasis is a write into buffers that
  already exist: no rebuild, no allocation, one draw call. The library is handed
  `links: []` and never renders an edge.
- **The performance test is a source-level guard**, `tests/web/render-guard.test.ts`, in the
  same spirit as `tests/purity.test.ts`: no `refresh()`, no rebuild-only accessors
  (`nodeColor`/`nodeOpacity`/`linkColor`/`linkOpacity`), links still drawn in-house, and no
  `new THREE.*` inside `applyEmphasis`. Spying on a method that is never called would assert
  nothing; the property is architectural, and there is no WebGL context in the test env.
- **A material per node, not per type.** Emphasis varies colour and opacity per node, and a
  shared material would dim every peer of the same kind along with it.
- **Dimming lerps toward the paper colour**, not toward black or toward lower alpha alone.
  On a light ground fading toward the background IS dimming; the dark-theme instinct is
  backwards here.
- **Hover resolves through leads, not adjacency**, and that logic is pure in
  `src/web/highlight.ts`. Hovering a shared employer lights every complete path through it —
  in the real run Cognizant carries two targets off one champion — where a neighbours-of-node
  rule would light half of each path and none of the rest.
- **A pin outranks a hover**, so the card being read cannot be stolen by the pointer drifting
  across the canvas toward a button. Tested.
- **`primaryLeadFor` picks the best-ranked lead** when a node belongs to several; a champion
  can sit on eight and the card shows one.
- **Filtered-away emphasis falls back to idle** rather than lighting an invisible path —
  both for a hover over a hidden node and for a pin whose lead was filtered out. Tested.
- **The click handler reads filters via `getState()`**, because it is created once at mount
  and the closed-over value would be permanently stale.
- **Escape unpins**; background click unpins.



### Task 6: The glass shell

**Files:**
- Create: `web/src/ui/Shell.tsx`, `LeadList.tsx`, `FilterPanel.tsx`, `Scrim.tsx`
- Create: `web/src/ui/tokens.css`
- Test: `web/src/ui/LeadList.test.tsx`

- [x] **Step 1: Panels** — floating, `backdrop-filter: blur(14px)`, over the full-bleed
  canvas. Lead list top-left, filters top-right.
- [x] **Step 2: Bidirectional highlight** — row hover sets `hoveredId`; node hover scrolls
  the matching row into view and highlights it. One source of truth, both directions.
- [x] **Step 3: The scrim** — dust culls inside each panel's screen rect. No dimming: on
  parchment the panels are warm translucent paper over a lighter ground, so a soft drop
  shadow and a `--edge` border separate them without touching the graph. Culling is still
  worth it — moving specks under text distract at any brightness.
- [x] **Step 4: Test** that the list renders 19 rows with `hideWeak` on, 75 with it off,
  and that keyboard navigation reaches every row. The list is the accessible surface —
  the graph is not one.
- [x] **Step 5: Commit**

---

**Deviations from plan, as built:**
- **A second test runner exists now**, `web/vitest.config.ts` under jsdom, for one reason:
  the design makes the list the accessible surface, and "every lead is reachable without a
  mouse" is a promise that can only be checked against real DOM. The root suite stays
  `environment: 'node'` and keeps testing pure modules. `npm run test:all` runs both.
- **Rows are real `<button>`s**, so Tab reaches every one and Enter activates it without any
  custom key handling. Tested by tabbing through all 19 in order.
- **Focus drives the highlight, not just hover.** `onFocus`/`onBlur` alongside
  `onMouseEnter`/`onMouseLeave`, or a keyboard user would move through the list and see
  nothing happen in the graph.
- **`hoveredLeadId` is separate state from `hoveredNodeId`.** The two directions point at
  different things — the graph knows a node, the list knows a lead — and collapsing them
  would make the list pick an arbitrary node to stand for its row. `activeLeadFor` resolves
  the precedence: pin, then row hover, then whichever lead the hovered node best stands for.
- **The scrim has no dimming half.** That was a dark-theme fix for bright particles punching
  through glass. Warm translucent paper over a lighter ground separates on shadow and border
  alone. Dust culling behind panels lands with the dust, in Task 9.
- **`scrollIntoView` is stubbed in `web/src/test-setup.ts`**, not guarded in the component.
  jsdom has no layout so it omits the method; every browser has it. A feature check in
  shipping code would imply a doubt that does not exist.
- **The hidden weak tail is a button, not just a label** — 56 of 75 leads sit behind it, and
  a count with no affordance is a dead end.



### Task 7: The evidence card

**Files:**
- Create: `web/src/ui/EvidenceCard.tsx`, `FactorBars.tsx`
- Test: `web/src/ui/EvidenceCard.test.tsx`

- [x] **Step 1: Glance state** — score ring, name, title, company, one line of why, and
  any flag. Follows the cursor on hover.
- [x] **Step 2: Pinned state** — unfolds the ledger in place: every entry in
  `edge.factors` as a signed bar off a neutral midline, the product, then the noisy-OR
  against `edge.corroborating[]`, then flags, then actions.
- [x] **Step 3: Render factors generically.** Iterate `Object.entries(edge.factors)` —
  never a hardcoded list. A new factor in the scorer must appear in the card with no web
  change, which is the same drift argument as the bands.
- [x] **Step 4: Test** against a real two-hop lead that both hops render, and against a
  lead with `corroborating` that the noisy-OR line appears.
- [x] **Step 5: Commit**

---

**Deviations from plan, as built:**
- **`Object.entries(factors)` is not safe to render blindly, and the plan told me to.**
  `combineEdges` writes two DIAGNOSTIC entries into the same map: `standalone`, a
  probability, and `corroboratingEdges`, a count. Drawn as multiplier bars they are nonsense
  and the product line does not reconcile. The rule is now generic-by-default with an
  arithmetic self-check — anything not named a diagnostic is a multiplier, and the product is
  compared against what the scorer recorded. A new scorer factor still needs no web change;
  a new diagnostic breaks reconciliation visibly instead of drawing wrong.
- **The mockup's noisy-OR line was fiction.** The real top lead has Intralinks engineering
  at 0.708 and Intralinks at 0.313 attached — the SAME organisation, so it never entered the
  noisy-OR. Final score is the standalone. The card now derives from the numbers whether
  corroboration raised the score, and says "corroborates the story without raising the
  score" when it did not.
- **`edgeClamp` had to be added to the payload.** 8 of the real run's 88 edges have a
  multiplier chain that products above `[scoring] edge_clamp = 0.92` — one reaches 1.65 —
  and are recorded at the ceiling. Without carrying the clamp the card would print a product
  of 1.65 beside a score of 0.92 and look broken on real data. It now says the chain was
  capped and that the evidence is stronger than the scale can express.
- **Prose comes from `summarizeEvidence`**, the pipeline's own renderer, rather than a second
  phrasing written for the web. Same argument as the bands.
- **A `reconciles: false` state exists and renders a warning** telling the reader to trust
  the score and not the breakdown. A card whose job is to be audited must be able to say it
  does not understand its own inputs.
- Nine component tests cover glance-vs-pinned, per-hop ledgers on a two-hop lead, the
  restated-corroboration wording, the clamped wording, flags, actions and close.



### Task 8: The event reducer and player

Pure logic, no rendering. This is the piece the live backend will reuse untouched.

**Files:**
- Create: `web/src/run/reducer.ts`, `web/src/run/player.ts`
- Modify: `web/src/api/fixtureApi.ts` (implement `subscribe`)
- Test: `web/src/run/reducer.test.ts`

- [x] **Step 1: Write the reducer test first**

```ts
it('is idempotent under duplicate events', () => {
  const e: RunEvent = { t: 10, type: 'path_found', leadId: 'l1' };
  expect(reduce(reduce(S0, e), e)).toEqual(reduce(S0, e));
});

it('tolerates out-of-order arrival', () => {
  const a = [e1, e2, e3].reduce(reduce, S0);
  const b = [e3, e1, e2].reduce(reduce, S0);
  expect(b.foundLeadIds).toEqual(a.foundLeadIds);
});

it('never regresses the stage', () => {
  const s = reduce(reduce(S0, stage('complete')), stage('scoring'));
  expect(s.stage).toBe('complete');
});
```

Duplicates and reordering are not hypothetical: a reconnecting `EventSource` replays.

- [x] **Step 2: Implement `reduce`** as a pure `(RunState, RunEvent) => RunState`.
- [x] **Step 3: The player** — reads `events.jsonl`, emits on a clock scaled by
  `speed` (default 100×), returns an unsubscribe. Same callback signature the HTTP
  implementation will use.
- [x] **Step 4: Extend the exporter** to emit `events.jsonl` from stored timestamps,
  interpolating `progress` linearly where per-target times were not recorded. Every
  `path_found` must reference a lead that exists in `graph.json` — assert it.
- [x] **Step 5: Commit**

---

**Deviations from plan, as built:**
- **The reducer lives in `src/web/run-state.ts`, not `web/`**, so the eventual server can
  import it and so it is tested in the root suite under plain node. It is the one piece the
  live backend reuses untouched, which is exactly the argument for putting it on the shared
  side of the wire.
- **`justFound` / `justJoined` are part of the state.** Ignition needs to know what is NEW,
  and making the caller diff two sets on every event would do the same work twice. A
  duplicate event announces nothing, which is what stops a reconnect re-firing animations.
- **`failed` outranks `complete`.** A run that reported a fatal error did not finish,
  whatever arrives afterwards.
- **`progress` is monotonic** in both `scanned` and `total`, so a stale tick from before a
  reconnect cannot rewind the counter.
- **The player batches timers by scaled instant, not one per event.** At 100× several
  events routinely collapse onto the same millisecond; scheduling them separately would
  smear a burst of `path_found` across frames when they happened at the same moment.
- **`subscribe` returns its unsubscribe synchronously** even though the fetch is async.
  Callers unmount before slow networks finish, and an unsubscribe you cannot call yet is
  not one — a cancellation landing mid-fetch prevents the replay from ever starting.
- **The real recording is a test input**, not just a demo asset: folded straight, folded
  shuffled, and folded twice, all reaching identical state, with every lead announced
  exactly once.
- A conditional type in the test file (`RunEvent extends { stage: infer S } ? S`) collapsed
  to `never` over the union. vitest passed regardless — second time this session a green
  suite hid a type error, and the reason `tsc --noEmit` runs separately.



### Task 9: Dust and ignition

**Files:**
- Create: `web/src/graph/Dust.ts`
- Modify: `web/src/graph/Constellation.ts`

- [x] **Step 1: The dust cloud** — one `THREE.Points`, `dustCount` vertices on a
  deterministic outer shell, added to `graph.scene()`. It is never a graph node.
- [x] **Step 2: Hide targets until found** — `nodeVisibility(n => n.type !== 'target' ||
  found.has(n.id))`.
- [x] **Step 3: Ignition** — on `path_found`, claim a dust vertex, fade it out of the
  buffer, reveal the target node, and drive it from the dust coordinate to its final
  coordinate via `nodePositionUpdate` over ~900ms with smoothstep easing. The destination
  was fixed in Task 4, which is the only reason this can work.
- [x] **Step 4: Cull on completion** — on `stage: 'complete'`, fade the whole cloud out.
  Resting state is the constellation.
- [x] **Step 5: Emphasis without glow** — no bloom pass. A hovered node gets a soft
  same-hue halo drawn beneath it plus a paper-coloured rim, which reads by subtracting
  contrast from its surroundings rather than adding light. `postProcessingComposer()`
  goes unused; additive blending has no light-theme equivalent.
- [x] **Step 6: Profile** at 4,330 dust + 200 nodes. Target 60fps on integrated graphics.
- [x] **Step 7: Commit**

---

**Deviations from plan, as built:**
- **`nodeVisibility` is not used** — it is a rebuild-only accessor, and the Task 5 guard bans
  that whole family. An unfound target renders at zero opacity instead, which costs nothing
  and keeps the no-rebuild invariant intact.
- **A `revealed` set gates nodes AND links.** An unfound target is absent, not dim: it is not
  a weak lead, it is not a lead. Links stay paper-coloured until one of their leads lands.
- **Dust positions are pure and tested** (`dustPositions` in `src/web/layout.ts`) —
  deterministic, inside their shell, outside the constellation, and specifically asserted
  NOT to band into rings, which a naive index-ordered radius would do.
- **The animation loop is separate from the library's and parks itself.** three.js draws
  every frame regardless; this one only mutates, and stops the moment no flight is in the
  air, so a finished run costs nothing.
- **Two O(n²) lookups were caught and removed before they shipped.** `isRevealed` and
  `linkRevealed` originally used `Array.find` inside a per-node loop — 158 nodes is ~25,000
  comparisons per pointer move, exactly the frame cost the no-rebuild design exists to
  prevent. Now a precomputed `nodeType` map and an index lookup.
- **Sprites settle exactly on their frozen destination** when the last flight lands, rather
  than wherever easing happened to stop.
- **Replay is a button, not automatic.** Most users open a finished run; the live view is the
  trailer, not the product. `useEffect` cleanup stops an in-flight replay on unmount.
- **The HUD reports the recording's own timeline**, so a 72-second replay still shows the two
  hours the run actually took. Compressing that number would misrepresent the very thing the
  estimate screen exists to warn about.



### Task 10: Onboarding and the estimate gate

**Files:**
- Create: `web/src/ui/Onboarding.tsx`, `EstimateGate.tsx`
- Modify: `web/src/api/fixtureApi.ts`

- [x] **Step 1: Onboarding** — company name and LinkedIn URL, then show what was matched
  so a wrong resolution is caught before anything is spent. Fixture resolves any input to
  the recorded org.
- [x] **Step 2: Estimate gate** — CSV dropped in, parsed client-side for a row count only.
  Renders `RunEstimate` opaquely: `{amount, currency, unit, note}` plus
  `estimatedMinutes`. **No dollars-per-profile arithmetic in the UI** — the billing model
  is undecided and the UI must not assume one.
- [x] **Step 3:** Lead with duration, not cost. Two hours changes behaviour; eighteen
  dollars does not.
- [x] **Step 4: Do not upload or read the CSV contents.** Row count only. The file never
  leaves the browser in this build.
- [x] **Step 5: Commit**

---

**Deviations from plan, as built:**
- **`previewTargetCsv` is its own pure module, and its restraint is the point.** It walks the
  file counting rows and returns integers and column names only — never a row. Holding 4,426
  strangers' names and urls in browser memory to display a number is the wrong trade, and the
  same argument that chose the no-email profile tier applies here. Asserted: the returned
  object contains no name, no email, no url, tested against the real 4,426-row file.
- **It agrees with the pipeline.** Preview says 4,426 usable rows; the run reported 4,426 with
  a url and 0 skipped. A gate that disagrees with the engine about how much work there is
  would undercount the estimate.
- **It reports an email column without reading one.** graphld never reads emails, and a
  customer uploading a list that has them deserves to be told rather than left to assume.
  The gate says the column will be ignored.
- **A file with no LinkedIn column is refused, not counted as zero.** Silent zero is how a
  malformed upload becomes "no leads found".
- **`Start run` never appears until a usable file is parsed**, and nothing starts without it.
- **"Open the finished run" skips onboarding.** Most people will never watch a run — they
  open a completed one — and forcing the demo path on every reload would misrepresent how
  the product is used.
- **Duration leads the figures.** Two hours changes behaviour; eighteen dollars does not.
  Tested that the hours are rendered and that money stays opaque — the component does no
  per-profile arithmetic, it renders whatever `RunEstimate` hands it.



### Task 11: Polish

- [x] Empty states: no leads found, run failed, run still indexing.
- [x] `prefers-reduced-motion`: disables auto-orbit, reduces ignition to a fade.
- [x] Error surface for `{type: 'error', fatal: true}`.
- [x] README in `web/` covering how to regenerate fixtures and run the replay.
- [x] Full suite green; commit.

---

**Deviations from plan, as built:**
- **Auto-orbit is driven from our own loop, not left to the library.**
  `OrbitControls.autoRotate` only advances when something calls `controls.update()`, and
  whether `3d-force-graph` does that every frame is not in its published surface — grepping
  the dist did not settle it. Driving it from the loop that already exists for ignition makes
  it work by construction. `controlType: 'orbit'` had to be set at construction; the default
  is trackball, which has no auto-rotate at all.
- **Reduced motion removes the travel, not the news.** Ignition still fades in over 180ms
  rather than popping, because an instant appearance is its own kind of jarring. Auto-orbit
  is off entirely — a slowly rotating particle field is close to a worst case for anyone who
  set that preference — and camera framing arrives instantly instead of easing.
- **Three distinct empty states, not one.** A completed run that found nothing is an ANSWER
  and says so, with what to try next; a failed run is a different thing; a run still indexing
  has not looked yet. Collapsing them into "no results" would throw away the finding the
  customer paid for.
- **Fatal and non-fatal errors render differently.** A fatal one stops the run and offers a
  retry; a soft one says the results below are real but incomplete. The reducer already
  distinguishes them, so the UI should too.



## Known gaps, recorded rather than solved

- **No `runs` table.** The exporter identifies a run by a `--since` timestamp window
  because nothing else exists. The spine adds a real run id and the argument disappears.
- **`fx`/`fy`/`fz` pass-through is unverified** — resolved in Task 4 Step 3.
- **Whether `refresh()` rebuilds geometry is unverified** — resolved in Task 5 Step 3,
  with a test attached because hover fires continuously.
- **Interpolated `progress` events.** The pipeline does not record a timestamp per target,
  so replay progress is smooth in a way the real run was not. Results are never
  interpolated — only the pacing of the ticks between them.
- **The bands are uncalibrated.** 19 predictions logged, no outcomes. "Very strong" is the
  scorer's current opinion and nothing has yet checked it against a real introduction. The
  ledger exists partly so a user can disagree with the number.
