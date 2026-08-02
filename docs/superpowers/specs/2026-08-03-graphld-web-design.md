# graphld web: the constellation

**Goal:** a browser UI that renders a warm-path run — live or finished — as a 3D
constellation with an auditable evidence card behind every lead.

Four screens, in the order a customer meets them: **onboarding → estimate gate → live run →
resting graph**. This build ships all four against fixtures generated from the existing
SQLite. No pipeline changes, no server.

## What was decided, and what it rules out

Seven choices came out of the design session. Each closes off alternatives that would
otherwise get relitigated mid-build:

| Decision | Ruled out |
|---|---|
| Reachable constellation at rest (~200 nodes) | Rendering all 4,405 targets as clickable nodes |
| Dust during the run, culled on completion | A separate progress bar as the primary status |
| Ignition choreography — dust ignites and flies inward | Accretion (nodes appear only when found) |
| Glance card on hover → pinned ledger on click | A single always-full card, or a black-box score |
| Floating glass panels over an edge-to-edge graph | Right rail, bottom sheet |
| Graph is the hero, ranked list is the workbench | Graph-only, or list-first |
| Frontend first against real fixtures | Backend spine first |

The product target is multi-tenant SaaS. This build is not multi-tenant — but nothing in
it assumes single tenancy either, because it talks to an API client that a real backend
will later implement.

## Why frontend-first is not throwaway

The data contract already exists. `Path`, `Edge` and `EdgeEvidence` in `src/types.ts` are
what the pipeline produces today and what any future server will serve. A UI written
against those types is written against the real contract, so the only thing the eventual
backend replaces is the module that fetches them.

The expensive uncertainty here is not infrastructure — it is whether a 3D graph of ~200
nodes is actually pleasant to work in, or whether it is a toy wrapped around a table.
That question is answerable in days with fixtures and unanswerable in weeks of building
Postgres.

## Repo shape

One repo, npm workspaces:

```
package.json          workspaces: [".", "web"]
src/                  unchanged
web/                  new — Vite + React + TypeScript
scripts/export-web-fixtures.ts   new
fixtures/web/         generated, gitignored
```

Web code imports types directly from `src/types.js`. That is the whole reason for a single
repo: two repos means duplicating the `Edge` shape and letting it drift, and a drifted
evidence contract is exactly the kind of silent wrong answer this codebase has already
been bitten by five times.

The purity guard is unaffected. It forbids providers, `fetch`, `env` and `Date` inside
`src/match`, `src/score` and `src/path`; `web/` never enters that import graph. The guard's
file globs must not be widened to include `web/`, which legitimately uses all four.

**Dependencies:** `vite`, `react`, `react-dom`, `3d-force-graph`, `three`, `zustand`.
`3d-force-graph` bundles `d3-force-3d`; `three` is still a direct dependency because the
dust cloud and the bloom pass are built against it. No CSS
framework — the surface is roughly eight components with a bespoke dark glass treatment,
and plain CSS with custom properties is less friction than configuring a utility framework
to produce it.

## The data contract

Two artifacts, both derivable from the SQLite the pipeline already writes.

### `graph.json` — the resting state

```ts
type RunStage =
  | 'resolve_company' | 'index_roster' | 'load_targets'
  | 'scoring' | 'complete' | 'failed';

interface GraphPayload {
  version: 1;
  run: {
    id: string;
    orgName: string;
    orgLinkedinUrl: string;
    targetsTotal: number;      // 4405
    reachable: number;         // 75
    status: RunStage;
    startedAt: string;         // ISO 8601
    finishedAt: string | null;
  };
  /** Read from config/scoring.toml. See "One opinion about thresholds" below. */
  bands: { veryStrong: number; strong: number; medium: number; displayFloor: number };
  nodes: GraphNode[];
  links: GraphLink[];
  leads: Lead[];
  /** Count only. No identities. See "The dust ships as a count". */
  dustCount: number;
}

type GraphNode =
  | { id: string; type: 'champion'; name: string; url: string; role: string }
  | { id: string; type: 'bridge';   name: string; url: string; role: string }
  | { id: string; type: 'target';   name: string; url: string; title: string;
      company: string; companyHeadcount: number | null }
  | { id: string; type: 'entity';   name: string; kind: EntityKind;
      size: number | null; sizeBasis: SizeBasis | null };

/**
 * `leadIds` is a list, not a single id. Two leads through the same shared employer share
 * their champion→entity link, and a link that claims one owner would either be drawn twice
 * or vanish when the other lead is filtered out.
 */
interface GraphLink { source: string; target: string; leadIds: string[]; hop: 1 | 2 }

interface Lead {
  id: string;
  rank: number;
  score: number;
  band: 'very strong' | 'strong' | 'medium' | 'weak';
  hops: 1 | 2;
  championId: string;
  bridgeId: string | null;
  targetId: string;
  /** The real Edge objects, `factors` intact. This is what the pinned ledger renders. */
  edges: Edge[];
  flags: string[];
}
```

Node ids are stable and prefixed by kind: people as `p:<canonicalSlug>`, entities as
`e:<entityId>`. Stability matters because the event stream references nodes by id and a
replay must resolve against a `graph.json` generated separately.

Carrying the full `Edge[]` on each lead is what makes the pinned ledger a pure render with
no second request. For 75 leads this is a small payload; if a future run produces
thousands of leads, edges move behind a per-lead fetch. Not now.

### `events.jsonl` — the run recording

```ts
type RunEvent =
  | { t: number; type: 'stage';          stage: RunStage }
  | { t: number; type: 'roster_person';  nodeId: string }
  | { t: number; type: 'targets_loaded'; count: number }
  | { t: number; type: 'progress';       scanned: number; total: number }
  | { t: number; type: 'path_found';     leadId: string }
  | { t: number; type: 'cost';           spentUsd: number; estimateUsd: number }
  | { t: number; type: 'error';          message: string; fatal: boolean };
```

`t` is milliseconds since run start.

**The critical property: live SSE and the replayed file feed the same reducer.** The
reducer is a pure function `(RunState, RunEvent) => RunState`. Only the *player* differs —
in the fixture build it reads a file and emits on a scaled clock, in production it holds an
`EventSource`. This means the demo path is the production path, and the reducer is unit
testable without a browser or a network.

The exporter synthesises `events.jsonl` from a completed run's stored timestamps. Where
the pipeline did not record a per-target timestamp, `progress` events are interpolated
linearly across the run's known duration. This is a recording, not a fabrication of
results — every `path_found` references a lead that genuinely exists in `graph.json`.

### The one module the backend replaces

The claim that "only the fetching module changes" needs a named boundary, or it is a hope.
It is `web/src/api/client.ts`:

```ts
export interface GraphldApi {
  resolveCompany(input: { name: string; linkedinUrl: string }): Promise<ResolvedCompany>;
  estimateRun(input: { orgId: string; targetCount: number }): Promise<RunEstimate>;
  startRun(input: { orgId: string; targetCount: number }): Promise<{ runId: string }>;
  getGraph(runId: string): Promise<GraphPayload>;
  /** Returns an unsubscribe function. Fixture impl replays a file; http impl holds an EventSource. */
  subscribe(runId: string, onEvent: (e: RunEvent) => void): () => void;
}
```

Two implementations: `FixtureApi` reads `fixtures/web/` and replays `events.jsonl` on a
scaled clock, `HttpApi` arrives with the spine. Nothing else in `web/` may import from
`fixtures/` or call `fetch` directly — that is the property that makes the swap a swap.

## The dust ships as a count

`dustCount: 4330`. Not 4,330 names, titles and LinkedIn URLs.

The dust is unclickable by definition — that is what distinguishes it from a node. Shipping
the identities of 4,330 people to a browser so they can be drawn as anonymous grey
particles has no functional upside and two real costs: a much fatter payload, and a pile of
third-party personal data sitting in a customer's browser tab for no reason. Randomly
positioned particles render identically.

This matters more once the product is multi-tenant, because at that point the data belongs
to someone else's prospects and graphld is a processor of it. The existing discipline —
`targets-csv.test.ts` asserts the pipeline never reads an email address — extends here as a
test that `graph.json` contains no identity for any unreachable target.

## Rendering

**`3d-force-graph` (vasturiano), vanilla, mounted into a ref'd div.**

An earlier draft of this spec said hand-roll it, on the grounds that ignition and a
4,400-point dust cloud would fight a node-as-mesh model. That was wrong. The library
exposes `scene()`, `camera()`, `renderer()`, `controls()` and `postProcessingComposer()`,
so the dust is never a graph node at all — it is a raw `THREE.Points` added to the same
scene, and the graph engine neither knows nor cares. `nodePositionUpdate()` is a per-frame
position hook, which is exactly the ignition animation.

What hand-rolling would actually have cost was understated: raycasting and picking, damped
orbit controls, camera transitions with easing, the bloom composer, DPI and resize
handling, and link geometry. All fiddly, all already solved.

Vanilla rather than `react-force-graph-3d`, because React must not own the render loop and
mounting the vanilla build into a `useEffect` gives tighter control over when the graph is
touched at all.

- **Dust** — one `THREE.Points` with a `BufferGeometry` of ~4,330 vertices, added directly
  to `scene()`, with a shader driving per-vertex drift and ignition state.
- **Nodes** — `nodeThreeObject()`, ~200 sprites sized by kind.
- **Links** — the library's own geometry.
- **No bloom.** See below.

### Ink on paper, not light in space

The palette is parchment: a warm paper ground with muted pastel nodes. That is not a
recolouring of a dark theme, and treating it as one produces mud.

Everything glowing is additive, and additive blending only reads against darkness. On a
light ground an additive halo lightens paper toward white and the node *loses* contrast
exactly where it was supposed to gain emphasis. So:

- **`UnrealBloomPass` is dropped.** It was in an earlier draft; it has no light-theme
  equivalent and `postProcessingComposer()` goes unused.
- **Depth reads as opacity and size**, never as brightness. Far nodes fade toward the paper
  rather than dimming toward black — same cue, opposite direction.
- **Links are darker than the ground.** A warm grey at low alpha, never additive.
- **Emphasis is a soft halo plus a paper-coloured rim**, drawn under and around the node.
  It works because it *subtracts* contrast from the surroundings instead of adding light.

```
paper       #F3EBD9    ink         #3E3527
paper-2     #EDE3CE    ink-2       #6E6252
edge        #D6C7A8    ink-3       #9A8D77

champion    #5F8C7D  sage         very strong  #3F7A68
bridge      #93809F  lilac        strong       #7B9455
entity      #A89675  taupe        medium       #BC8E3E
target      #C97F4E  terracotta   weak         #9A8D77
dust        #CFC0A0  pale sand    flag         #B45E33
```

A subtle SVG-turbulence grain sits over the canvas at low opacity in `multiply`. It costs
one fixed div and stops a large flat cream field reading as an unstyled page.

Two things to verify during build rather than assume:

1. **Whether `fx`/`fy`/`fz` pass through to d3-force-3d.** The README does not document
   them. It does not matter much — `cooldownTicks(0)` plus `nodePositionUpdate()` gives
   full position control either way — but the simpler path should be checked first.
2. **Whether dimming via colour accessors plus `refresh()` rebuilds geometry.** Dimming
   fires on every hover, so if `refresh()` is expensive, mutate the materials directly
   instead and never call it on hover.

### Layout is computed once and then frozen

A live force simulation would jiggle for two hours as nodes arrive. Unwatchable, and it
makes ignition impossible because a node's destination keeps moving.

Instead: when `index_roster` completes, let the simulation settle over **entities and
champions only** — a set that is fully known at that moment and never grows — using
`warmupTicks(n)` to converge without rendering, then `cooldownTicks(0)` to stop it dead.
Every target is then placed deterministically in a shell around its own entity, at a slot
derived from its index, and added with its coordinates already final. Nothing ever
re-lays-out, so a target can ignite and fly to a position that was decided before it was
found.

Initial positions for the warmup are assigned by phyllotaxis over node index rather than
left to the library's randomised seeding, so the same `graph.json` always produces the same
constellation. A layout that reshuffles between reloads would make the graph unrecognisable
to a returning user — determinism has to come from the seed we supply, since the simulation
itself offers no guarantee.

### The React boundary

`3d-force-graph` owns the `requestAnimationFrame` loop, mounted once into a ref'd div and
never re-created. It reads from a mutable store outside React. React re-renders only on
discrete state changes: `hoveredId`, `pinnedId`, filter state, run stage.

Node positions must never enter React state, and the graph instance must never be a
dependency of a `useEffect` that could tear it down. That path drops the frame rate by an
order of magnitude and is the single most likely way to ruin this build.

## The four screens

**1. Onboarding.** Company LinkedIn URL and name. Resolves to a company page and shows
what was matched, so a wrong resolution is caught before anything is spent. Against
fixtures, any input resolves to the recorded org.

**2. Estimate gate.** Target CSV dropped in, parsed client-side for a row count. Shows
roster size, target count, estimated cost and estimated duration, then a single confirm.

The estimate comes from a rate table in config — profiles fetched × dollars per thousand,
plus a throughput figure for duration — and is surfaced to the UI as an opaque
`{ amount, currency, unit, note }` rather than as dollars-per-profile. The billing model is
undecided (metered, BYO key, or flat with caps), so the UI must render a budget without
assuming who is paying or in what units. This screen's more important job is the time
warning: two hours is the number that changes behaviour, not eighteen dollars.

**3. Live run.** Ignition. Dust appears the instant the CSV parses, before anything is
spent. Roster forms in the core during `index_roster`. Each `path_found` ignites its target
amber and flies it inward onto its shared entity. HUD shows stage, scanned/total, paths
found, elapsed, and spend against estimate.

**4. Resting graph.** Dust culled. The constellation, the lead list, filters, and the
evidence card. This is the screen most users will actually live in — most will never watch
a run, they will open a finished one.

## Interaction

- **Hover a node or a row** — glance card at the cursor; that path's edges brighten and
  everything else dims to ~15%. Highlight is bidirectional off a shared `hoveredId`.
- **Click** — pin the card, ease the camera to frame the path, unfold the ledger.
- **Escape or click empty space** — unpin.
- **Camera** — slow auto-orbit at rest, damped orbit controls on drag. No automatic camera
  movement during the run; flying to each new edge over two hours is nauseating.
- **Filters** — hops, band, and *hide weak* defaulting to **on**. The real run produced 2
  very strong, 9 strong, 8 medium and 56 weak, so the honest default is the 19 worth acting
  on, with the tail one click away.
- **Panel scrim** — dust culls inside each panel's screen rect. The dimming half of this is
  no longer needed: the legibility fight was a dark-theme problem, where bright particles
  punched through translucent glass. On parchment the panels are warm translucent paper
  over a lighter ground, and a soft drop shadow plus a `--edge` border separates them
  without touching the graph. Culling the dust behind them is still worth it — moving
  specks under text are distracting at any brightness.
- **Accessibility** — a 3D force graph is not an accessible surface. The list is: it is
  real DOM, keyboard navigable, and carries every lead the graph does. `prefers-reduced-motion`
  disables auto-orbit and reduces ignition to a fade.

## One opinion about thresholds

Band cutoffs and the display floor are read from `config/app.toml` and passed through in
`graph.json`. The web layer must not hold its own copy.

As of writing, neither is true yet. `display_floor` is in `app.toml`, but the band cutoffs
are a hardcoded ternary at `scripts/run-batch.ts:412` — `0.6 / 0.4 / 0.25` — and exist
nowhere else. Adding a third consumer of those numbers without first moving them into
config is how the next contradiction gets written, so that move is the first task of the
build rather than a cleanup afterwards.

This is not hypothetical tidiness. The CSV exporter previously kept its own flag threshold
and ended up contradicting the scorer — flagging rows at ≤6 months after the duration
factor had been changed to treat 6 months as a good signal. Two components with two
opinions about the same number produce output that argues with itself.

## Performance budget

60fps with 4,400 dust points, ~200 nodes and ~250 links on integrated graphics. That is
undemanding for three.js; every plausible way to miss it is a CPU-side mistake — React
re-rendering per frame, rebuilding geometry instead of mutating buffers, or allocating in
the animation loop.

## Testing

- **Exporter** — vitest over a fixture DB: node ids stable, every `leads[].edges` non-empty,
  bands match `scoring.toml`, `dustCount` equals targets minus reachable.
- **Privacy** — `graph.json` contains no email address anywhere, and no name, title or URL
  for any unreachable target. Mirrors the existing assertion in `targets-csv.test.ts`.
- **Reducer** — pure `(RunState, RunEvent) => RunState`, tested exhaustively including
  out-of-order and duplicate events, since a reconnecting `EventSource` will replay.
- **Layout** — determinism: the same `graph.json` twice produces identical positions. This
  is a real risk rather than a formality, because the guarantee comes from the phyllotaxis
  seed we supply and not from the simulation.
- **Renderer** — smoke only. Mounts, runs ten frames, disposes without leaking a context.
  No pixel comparison tests.
- **Performance** — an assertion that hover does not trigger a geometry rebuild, however
  that ends up being implemented. Hover fires continuously; a rebuild there is the
  difference between 60fps and unusable.

## Build order

1. Workspace scaffold and the fixture exporter
2. Static constellation renderer from `graph.json`
3. Layout — force pass for entities and champions, deterministic shell for targets
4. Hover, select, dim, camera framing
5. Glass shell, list panel, filters, bidirectional highlight
6. Evidence card — glance, then the pinned ledger with factor bars
7. Dust cloud and ignition, driven by the event player
8. Onboarding and estimate screens against the fake API client
9. Polish — scrim, empty states, reduced motion

Each produces something runnable. Steps 1–6 need no ignition work, so the graph is fully
usable — hoverable, filterable, auditable — well before the run choreography exists.

## Deliberately deferred

Auth, billing and metering, the real backend, per-tenant isolation, server-side CSV
ingestion, run history, and cancellation. All of them arrive with the spine, and none of
them changes the contract this build codes against.

Also out of scope and tracked separately: **pair grading** — the model's factor weights are
argued rather than measured, with 19 predictions logged and no outcomes. That is a data
problem, not a UI one, and the UI should not imply a confidence the calibration does not
yet support. The bands shown are the scorer's current opinion, and the ledger exists partly
so a user can disagree with it.
