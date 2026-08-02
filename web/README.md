# graphld web

The browser UI for a warm-path run: a 3D constellation with an auditable evidence card
behind every lead.

Design: [`docs/superpowers/specs/2026-08-03-graphld-web-design.md`](../docs/superpowers/specs/2026-08-03-graphld-web-design.md)

## Running it

```bash
npm install                 # from the repo root; this is a workspace
npx vite --config web/vite.config.ts web
```

Then open http://localhost:5273. Onboarding is prefilled from the loaded run and the
estimate gate can use the run's own target list, so the whole flow is walkable without
typing. "Open the finished run" in the corner skips straight to results, which is how most
people will actually arrive.

### Watching a run

The replay **starts paused** — a run is something you watch, and something you watch needs
a stop button. Transport lives in the top bar; space toggles playback.

The recording is 41.3 real seconds mapped onto 35 on screen, and 38% of it is fetching,
during which nothing can be found. **Skip the fetch** seeks past that: everything skipped is
still delivered, so the clock and the scanned counter read what they would have read by
waiting. It is a seek, not a speed-up — the alternative, compressing the fetch phase, would
misrepresent where the run's time actually goes.

Seeking is forward-only. Rewinding would mean un-igniting nodes, and the reducer is
deliberately monotonic; `↻` restarts.

## Fixtures

The UI reads two files that are **not** in git, because they contain real people:

```
fixtures/web/graph.json     the run — nodes, links, leads with their factor ledgers
fixtures/web/events.jsonl   a recording of it happening, for the replay
```

Regenerate them from a database that has predictions:

```bash
npx tsx scripts/export-web-fixtures.ts \
  --db <path/to/run.db> \
  --since 2026-08-02T00:00:00Z \
  --org "Blitzy" --org-url "https://www.linkedin.com/company/blitzy" \
  --targets-total 4426
```

A dev-server middleware serves them at `/fixtures`. They are never bundled — 396kb of real
names has no business in a build artifact, and a runtime fetch is the shape the real API
will have.

## Where the logic lives

Anything decidable is **pure and outside this workspace**, in `src/web/`, so it is tested in
the root suite under plain node:

| Module | What it decides |
|---|---|
| `payload.ts` | the contract between pipeline and browser |
| `graph-data.ts` | lead↔node indexes, filtering, what stays drawn |
| `layout.ts` | every node's frozen position, and the dust shell |
| `highlight.ts` | what a hover or a pin emphasises |
| `evidence.ts` | the factor ledger, corroboration, the clamp |
| `run-state.ts` | folding a run from its events |
| `csv-preview.ts` | counting a target list without reading it |

What is left in `web/` is React and WebGL wiring with no decisions in it.

## Rules worth not breaking

- **Node positions never enter React state**, and the graph instance is never a `useEffect`
  dependency. Both drop the frame rate by an order of magnitude.
- **Never call `graph.refresh()`**, and never express hover state through `nodeColor`,
  `nodeOpacity` or `linkColor`. They only take effect on a rebuild, and hover fires
  continuously. `tests/web/render-guard.test.ts` enforces this.
- **Only `api/fixtureApi.ts` may call `fetch` or read `fixtures/`.** That rule is what makes
  swapping in a real backend a swap.
- **Band thresholds and the display floor come from `config/app.toml`**, through the payload.
  The web layer holds no copy.
- **Dust is a count, never identities.** 4,351 unclickable particles render the same either
  way; shipping the names would be a payload and a privacy cost for nothing.

## Tests

```bash
npm test          # root: the pure modules, plus the real fixture
npm run test:web  # here: DOM tests for the list, card and estimate gate
npm run test:all  # both
```

The web workspace has its own jsdom runner for one reason: the list is the accessible
surface — a 3D force graph cannot be keyboard-navigated or read aloud — and "every lead is
reachable without a mouse" can only be checked against real DOM.
