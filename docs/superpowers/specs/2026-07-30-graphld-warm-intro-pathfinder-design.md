# graphld — Warm Intro Path Finder

**Date:** 2026-07-30
**Status:** Design approved, pre-implementation

---

## 1. Problem and thesis

A sales rep at a 100–1,000 person company needs to reach a specific person at a target
account. Cold outreach converts poorly. A warm intro converts far better. Today, finding
that intro is a manual process: asking around in Slack, hoping someone happens to know
someone.

**Thesis: connection ≠ relationship. Shared history = relationship.**

LinkedIn surfaces *connections*, which are mostly noise — people accept requests from
strangers. What actually predicts a real relationship is shared history: sitting on the
same team at the same company at the same time, or going through the same degree program
in the same year.

Two structural insights follow:

1. **The unit is the company, not the person.** The rep doesn't need a personal path.
   Anyone at their company having a path is sufficient, because internal contact cost is
   effectively zero — you can Slack a stranger three floors up. This multiplies the
   reachable surface by roughly the size of the company.

2. **The target side has a free second hop.** If our person knows B, and B works at the
   target company alongside X, that's a usable path — and the B→X edge costs nothing to
   discover, because both are on the target's current roster. An internal referral often
   carries *more* weight than an external one.

## 2. Scope

### In scope (v1)

- Given our company and one target person, produce ranked paths with human-readable
  evidence.
- One-hop paths (our person ↔ target person directly).
- Two-hop paths where the second hop is **intra-target-company only**.
- CLI interface: target in, ranked paths out.
- Deterministic, tunable scoring with all constants in one config file.

### Explicitly out of scope (v1)

- **Batch/account-list mode.** Architecturally anticipated (it is a loop over the
  single-target pipeline plus a results table), but not built. Build order is: single
  lookup → batch → single lookup on top of batch cache.
- **Intro tracking (L2) and outcome tracking (L3).** The tool suggests; the human acts.
- **Feedback capture UI.** No labels are collected in v1.
- **Internal relationship data.** No Slack, Gmail, or calendar integration. A→C contact
  cost is treated as zero. At most a tiebreak later; not worth building now.
- **Generic two-hop through third companies.** Requires ~200–1000× the data and produces
  intros nobody will make ("my colleague knows a guy who knows X").
- **CRM/Slack integration, web UI.**

### One thing kept despite being out of scope

Every emitted prediction is written to a `predictions` table: path structure, every
edge's feature values, the score, the config version, timestamp. This is a single insert
on the way out, not a feedback system. Rationale: feature vectors cannot be
reconstructed later — the underlying data mutates (people change jobs, providers correct
dates, headcounts change), so a label joined to rebuilt features is a label joined to
features the model never saw. Logging now costs a table; not logging now makes any future
calibration work impossible.

## 3. Data sources and cost model

Three tiers, deliberately ordered so the expensive one runs on the smallest set.

| Tier | Source | Purpose | Cost |
|---|---|---|---|
| 1. Discover | **Apollo** | Employee lists by company domain; firmographics (headcount, industry); structured title/seniority/department fields; LinkedIn URLs where present | Cheap, fast |
| 2. Resolve | **HarvestAPI `linkedin-company-employees`** | Authoritative LinkedIn employee list with profile URLs; fills Apollo's gaps and catches people Apollo misses | Moderate |
| 3. Enrich | **HarvestAPI `linkedin-profile-scraper`** | The deep timeline — full experience with dates, education, location. The only source of bridge edges. | Expensive per profile |
| Inference | **Azure OpenAI** (`gpt-5.6-terra` / `gpt-5.6-luna`) | Fuzzy text → structured enums during normalization only | Cheap, cached |

**Cost discipline:** tier 3 runs on (a) our own employees, once, and (b) the *pruned*
target-side set. Never on a full roster.

- **Our side:** ~500 profiles, tier 3 each, one time. Refreshed slowly (quarterly) —
  people do not change jobs weekly.
- **Target side, per account:** one tier-1 roster call → filter on title/seniority →
  tier-3 enrich only the plausible-adjacency set. For a 5,000-person target this is
  ~30–80 profiles, not 5,000.

**Pruning rule (target side).** Enrich only: the target person X; everyone in X's
function; everyone at VP tier or above; and anyone whose title suggests an adjacent
function to X's. Everything else on the roster is retained as roster-only data (used for
headcount and for internal-edge scoring) but never enriched.

**Caching compounds.** Every enriched profile is cached permanently, keyed by profile
URL. A sales team hits the same few hundred accounts repeatedly, so lookups get cheaper
and faster over time rather than more expensive. This is a real product property, not
just an optimization.

### Transport: Apollo app session endpoint

**Decision: use the app endpoint** (`app.apollo.io/api/v1/mixed_people/search`),
authenticated by browser session cookies plus `x-csrf-token`, with
`person_department_or_subdepartments` and the `fields` array driving projection and
pruning. The keyed API (`api.apollo.io`, `X-Api-Key`) remains a documented second adapter
behind the same `providers` interface, unbuilt.

This transport's credentials are short-lived and rotating — Cloudflare `__cf_bm` expires
in roughly 30 minutes, `cf_clearance` re-challenges, `_leadgenie_session` and
`x-csrf-token` rotate per session. The request body is unversioned internal shape
(`recommendation_config_id`, `finder_version`, `cacheKey`, `search_session_id`) that can
change without notice.

The consequence to engineer against is not that it breaks — it is that **it breaks
looking like an empty result.** A 403 or a Cloudflare interstitial parsed as JSON yields
zero people, which reads identically to "this company has no employees on Apollo," which
reads identically to "graphld found no paths." That silent path is the actual risk, and it
is preventable:

- **Auth failure is a distinct, fatal error type.** Non-2xx, an HTML body where JSON was
  expected, a Cloudflare challenge marker, or a well-formed response with a zero-length
  people array on a company known to have employees — each raises `AuthExpiredError` and
  aborts the run. An empty result is *never* allowed to flow downstream as data.
- **`graphld auth:check`** — one cheap call that reports whether the session is alive.
  Run before any indexing job, and asserted at the top of every multi-profile run, so a
  500-profile index fails in second one rather than at profile 400.
- **Conservative pacing.** Sequential requests with jitter, well under interactive browsing
  rate. This transport is not rate-limit-documented, so the ceiling is unknown and the
  posture is cautious.
- **Credentials in `.env`, never in source or fixtures.** The cookie jar and CSRF token are
  config strings. Refreshing them is a manual paste, expected to be routine.
- **Cache aggressively.** Every response persisted to disk (§3) means a session expiring
  mid-run costs only the un-fetched remainder, and a re-run after refreshing cookies
  resumes rather than restarts.

Rotate any credentials that have been pasted outside `.env` — into a chat, a terminal
transcript, a shell history — and re-extract fresh ones.

### Provider field names

The exact response shapes of the HarvestAPI actors are **not assumed** in this spec. The
first implementation task is to make one real call to each, save the raw response to
`fixtures/`, and write the normalizer against that observed shape. Field names appearing
anywhere below are expected shape only, to be confirmed against the fixture.

Both providers sit behind the `providers` interface, so accessing HarvestAPI via the
Apify actor-run API or via its direct API is an implementation detail invisible to the
rest of the system.

## 4. Architecture

### The load-bearing boundary

**Scoring must be a pure function over normalized data.** The scoring weights will be
tuned dozens of times, and every tuning cycle must be instant and free — not a round
trip to a paid provider. So the pipeline splits hard:

**Network side** — fetches and caches. Every raw provider response is written to disk,
keyed, and never re-fetched. The only code aware that a network exists.

**Pure side** — normalize → match → score → rank. Runs on cached fixtures with no
credentials and no latency. Scoring can be iterated against 10 saved accounts in a
millisecond loop.

Get this right and the project is pleasant. Get it wrong and every scoring tweak costs
credits and 30 seconds, and tuning stops happening.

### Units

| Unit | Job | Depends on |
|---|---|---|
| `providers/` | Fetch + cache raw responses (Apollo, HarvestAPI, Azure OpenAI). Retries, rate limits, credit accounting. | Network only |
| `normalize/` | Raw provider JSON → canonical `Person`. The only place that knows provider quirks or calls an LLM. | `providers` cache |
| `match/` | Find overlaps between two timelines: `(org_id, interval)` and `(school_id, program, interval)` | `normalize` types |
| `score/` | Overlap → probability. All constants in one config file. | `normalize` types |
| `path/` | Build 1-hop and 2-hop paths; rank by product of edge probabilities | `score` |
| `store/` | Persistence: people, orgs, aliases, predictions | — |
| `cli/` | One target in → ranked paths out | everything |

`normalize` is the load-bearing piece. It is the seam between messy vendor data and clean
graph math, and it is where all fuzzy work lives. Everything downstream is simple
*because* this one thing is careful.

### The LLM rule

Azure OpenAI is used **only inside `normalize`**, and only for fuzzy text → structured
enum inference:

- `title_raw` → `function`, `seniority`, `unit`
- organization name → canonical identity (only for names the alias dictionary misses)
- education `program_raw` → `degree_level`, field of study

It is **never** used for scoring, ranking, evidence rendering, or anything requiring
reproducibility.

Three hard constraints:

1. **All LLM output is cached to disk, keyed by a hash of the input.** After the first
   pass, `normalize` is deterministic and offline. The pure side stays pure.
2. **Structured output (JSON schema mode) is required.** Free-text parsing of LLM
   responses is not acceptable.
3. **Calls are batched** — many titles per request. The deployment allows 1M TPM /
   1,000 RPM, which is far more than needed, but batching keeps the one-time
   normalization pass to minutes rather than hours.

Evidence lines are rendered by deterministic templates, not by the LLM. They must be
identical across runs.

### Flow (single lookup)

```
company domain ──> [Apollo roster] ──> [HarvestAPI employees] ──> [enrich all]
                                                                       │
                                                            our index (cached, deep)
                                                                       │
target person ──> resolve ──> [Apollo roster of target co] ──> prune ──┤
                                                                  │    │
                                                          [enrich pruned]
                                                                  │    │
                                                            match overlaps
                                                                       │
                                                    score bridge + internal edges
                                                                       │
                                                       build paths ──> rank
                                                                       │
                                        ranked paths + evidence + freshness stamps
```

### Stack

**TypeScript / Node.** Chosen because the eventual product surface is a web app for a
sales team, and the provider SDKs and the Azure sample are all JS-first.

**SQLite** (`better-sqlite3`) for the store: single file, zero ops, correct for
single-account testing and fine through batch mode. Swap to Postgres when multi-tenancy
arrives. Raw provider responses live as JSON files on disk, not in the database.

Reversible now, expensive later. If statistical modeling ever becomes central (it cannot
in v1 — there are no labels), the pure side is small enough to port.

## 5. Data model

One canonical shape, produced by `normalize`, consumed by everything else.

```
Person
  id                  stable identity — see §5.1
  linkedin_id         LinkedIn's stable internal id, if the provider returns one
  linkedin_slug       canonicalized /in/<slug>
  linkedin_url_raw    as received, per source
  name
  side                'internal' | 'external'
  sources[]           provenance: which provider supplied which fields, and when
  fetched_at          freshness stamp
  possible_duplicate  id of a record this may be the same human as, unmerged
  stints[]
  educations[]

Stint
  org_name_raw
  org_id              canonical
  title_raw
  function            derived + confidence
  seniority           derived + confidence
  unit                derived + confidence   (division / team, may be null)
  location            city, region, country  (may be null)
  interval

Education
  school_name_raw
  school_id           canonical
  program_raw
  degree_level        derived + confidence
  cohort_size_est     may be null
  interval

Interval
  start               Date | Unknown
  end                 Date | Current | Unknown

Org
  id, name, domain, headcount_current, industry, aliases[]
```

Enums:

- `function`: `sales | marketing | engineering | product | design | finance | legal |
  operations | hr | data | support | exec | other`
- `seniority`: `ic | senior_ic | lead | manager | director | vp | cxo | founder`
- `degree_level`: `undergrad | masters | mba | phd | bootcamp | other`

### 5.1 Identity and deduplication

Both indexing paths (Apollo, and HarvestAPI `linkedin-company-employees`) run for coverage,
so the union must dedup. LinkedIn URL is the key — but a raw string compare is not enough.

**Canonicalize before comparing.** The same profile arrives in many shapes: with and
without scheme, with `www.` or a locale subdomain (`in.linkedin.com`, `uk.linkedin.com`),
with a trailing slash, with tracking query params (`?originalSubdomain=in`), with mixed
case. Canonical form is the extracted `/in/<slug>` portion, lowercased, with query,
fragment, and trailing slash stripped. Everything is compared on that.

**Prefer the stable id over the slug.** A LinkedIn public slug is user-editable — someone
can change `/in/john-doe-8a1` to `/in/johndoe` and both are the same human. Apollo may
hold the old slug while HarvestAPI holds the new one, and slug-keyed dedup silently
produces two records for one person, which then produces duplicate paths in the output.

So identity resolution is ordered:

1. `linkedin_id` (LinkedIn's stable internal identifier) when the provider returns one.
   This survives vanity-URL changes. HarvestAPI's profile scraper is the likely source;
   confirm against the fixture.
2. Canonical `linkedin_slug`.
3. Fallback: normalized name + current `org_id`.

Tier 3 is unreliable for common names. Records matched only at tier 3 are **not merged** —
they are stored separately and cross-linked via `possible_duplicate`, and the path builder
suppresses the lower-scoring twin rather than presenting both. Blind-merging on
name+company creates a person with a fabricated composite timeline, which is worse than a
duplicate row.

**Apollo records with no LinkedIn URL** are common. They are retained: they still carry
title, seniority, and department, which is enough to contribute to target-side headcount
and internal-edge scoring. They cannot contribute bridge edges (no timeline), so they are
never tier-3 enriched and never appear as a path endpoint on our side.

**Field-level merge precedence.** When both sources describe the same person, per-field
winners are fixed rather than last-write-wins:

| Field group | Winner | Why |
|---|---|---|
| stints, educations, location | HarvestAPI | LinkedIn-native; the only source with dated history |
| org firmographics (headcount, industry, domain) | Apollo | Structured, maintained, better coverage |
| department / seniority enums | Apollo, as a prior; LLM inference from `title_raw` overrides on disagreement | Apollo's enums are coarse but cheap; the title text is ground truth |
| name | HarvestAPI | Matches what a rep will see on the profile |

Every merged field records its source in `sources[]`. Without provenance, debugging a bad
path means guessing which provider lied.

**Measure whether the union is worth it.** Run both indexers against our own company and
compare: HarvestAPI alone, Apollo alone, union. If Apollo adds under ~5% incremental
people-with-usable-LinkedIn-URLs, drop it from our-side indexing and keep it only for
target-side roster and firmographics — halving one leg of the pipeline. This is a cheap
one-time measurement and it belongs before the normalizer is finished.

### Four properties that carry the design

**1. Intervals are honest about unknowns.** A missing end date means either "still there"
or "the provider does not know," and those produce completely different overlap math.
`end` is therefore a three-way union, and overlap computation returns *an interval plus a
confidence* — never a silently assumed number.

This is the most bug-prone corner of the project. An assumed end date manufactures a
three-year overlap out of nothing and puts a fabricated path at rank 1. Assumed dates are
forbidden; unknown propagates.

**2. Canonical org identity is load-bearing.** "Google" / "Google LLC" / "Google Inc." /
"Alphabet" must collapse to one `org_id`, or the join silently returns nothing and the
conclusion is "the product does not work." Resolution order:

1. Domain match, where the provider supplies a domain
2. Normalized-name match (lowercase, strip legal suffixes and punctuation)
3. Hand-maintained alias dictionary, seeded with the top few hundred employers
4. LLM fallback for remaining misses, result written back into the alias dictionary

Same pipeline for schools (MIT vs. Massachusetts Institute of Technology).

**3. Derived fields keep their raw source.** `function`, `seniority`, and `unit` are
inferred from title text, so the raw title is stored alongside. Scoring degrades
gracefully on low confidence, and the evidence line shows the rep the actual title —
which is what they will actually trust.

**4. Historical headcount is a known gap.** Scoring needs org size *at the time of the
stint*, but Apollo provides current headcount. Mitigation: use current headcount as a
prior, discounted for older stints since companies grow — and lean primarily on **unit +
location** rather than company size. This is the right answer for accuracy reasons
anyway (see §7).

## 6. Matching

Pure functions over two `Person` records.

**Coworker overlap.** Emit one candidate edge per `(stint_a, stint_b)` pair where
`stint_a.org_id == stint_b.org_id` and the intervals intersect. Output carries the
intersection duration in months plus an interval confidence derived from how much of each
interval was known.

**Education overlap.** Emit one candidate edge per `(edu_a, edu_b)` pair sharing a
`school_id`. Program match and year overlap are computed but do not gate emission —
they are scoring factors, including the near-kill for no year overlap.

**Internal (target-side) edges.** For the target person X and each enriched target-side
person B, emit a candidate edge from current-roster co-membership. No history required.

Matching is deliberately permissive. Filtering is scoring's job, and the floor in §9 is
where weak edges disappear. Killing edges at match time destroys the ability to tune.

## 7. Scoring

Each edge is a base rate times independent multipliers. Multiplicative rather than a
logistic regression because it can be read, explained, and hand-tuned — and hand-tuning
is the only option until labels exist.

### Coworker edge — base `0.35`

| Factor | Values |
|---|---|
| unit size | ≤10 → 2.4 · 11–40 → 2.0 · 41–150 → 1.5 · 151–500 → 1.0 · 501–2k → 0.7 · >2k → 0.45 · **unknown → 0.85** |
| overlap months | <3 → 0.4 · 3–8 → 0.75 · 9–18 → 1.0 · 19–36 → 1.25 · >36 → 1.4 |
| function | same → 1.4 · adjacent → 1.1 · distant → 0.75 · unknown → 0.9 |
| location | same city → 1.35 · same country → 0.9 · different → 0.6 · unknown → 0.95 |
| seniority | likely mgr↔report → 1.5 · same tier → 1.25 · 1 tier apart → 1.1 · 3+ apart and no unit match → 0.5 |
| recency (years since end) | 0–3 → 1.0 · 4–7 → 0.9 · 8–12 → 0.75 · >12 → 0.6 |

**Unit size, not company size.** Two people in "Global Markets Technology, Mumbai" at a
50,000-person bank sat in a floor of ~40 people for three years. That is a *stronger*
edge than two people at a 300-person startup in different functions. The scorer resolves
the smallest identifiable unit — company → division → team → location — and uses that
size.

**Location is first-class.** At large employers, same-office is most of the signal.

**Unresolvable ≠ huge.** `unknown → 0.85`, not `0.45`. When the unit cannot be resolved
that is *uncertainty*, not absence, and conflating the two throws away real paths.

**Recency** discounts for contactability decay, not bond decay.

### Education edge — base `0.12`

Deliberately about a third of the coworker base; sharing a school is a weak prior.

| Factor | Values |
|---|---|
| cohort size | ≤50 → 2.5 · ≤200 → 1.6 · ≤1000 → 1.0 · >1000 → 0.6 |
| program match | same program, same year → 2.2 · same program ±1yr → 1.5 · same school, different program → 0.8 |
| level | mba/masters → 1.4 · phd → 1.5 · undergrad → 1.0 |
| year overlap | none → 0.15 |

Graduate programs outperform undergrad here — smaller cohorts, professional context.
No year overlap is a near-kill: alumni affinity is not a warm intro.

### Internal edge (B ↔ X at the target today) — base `0.30`

| Factor | Values |
|---|---|
| headcount | ≤50 → 2.6 · ≤200 → 2.2 · ≤1k → 1.6 · ≤5k → 1.0 · >5k → 0.6 |
| function | same → 1.6 · adjacent (sales↔marketing, engineering↔product) → 1.35 · distant → 0.7 |
| seniority | both VP+ → 1.7 · same tier → 1.3 · 3+ tiers apart → 0.4 |
| tenure | both >18mo → 1.15 · either <3mo → 0.6 |

`both VP+ → 1.7` encodes the leadership-team effect: a VP Marketing and a VP Sales at a
300-person company are in the same weekly meeting. A VP Sales and a backend IC at a
4,000-person company are not.

### Rules

- Clamp every edge probability at **0.92**. Never claim certainty.
- Interval confidence multiplies the coworker edge directly — a poorly-dated overlap
  scores lower than a well-dated one of the same length.
- All constants live in one config file with a version string. That version is recorded
  on every logged prediction.

### These numbers are guesses

Every value above is a prior chosen to encode the ordering argued through during design.
None is calibrated against anything. §12 is how they get moved.

## 8. Path building and ranking

`path_score = Π edge_probability`

Ranking by this product means longer paths self-penalize — `0.7 × 0.6 = 0.42`, so a
strong one-hop automatically beats a decent two-hop with no hand-tuned hop penalty.

Taking `−log p` per edge makes this exactly a shortest-path problem, so Dijkstra applies
directly and adding edge types or relaxing the hop cap later does not change the
algorithm.

Constraints:

- Maximum 2 hops.
- The second hop must be intra-target-company.
- Each path's evidence retains every edge's factor values, for rendering and for the
  prediction log.

### 8.1 Multiple champions, and corroborating evidence

Two distinct things, both common in practice, both changing the output.

**Corroboration: one pair, several independent overlaps.** Our person may connect to the
same target through more than one shared history — worked together at Stripe *and* went
through the same MBA cohort. Taking only the strongest of those discards real evidence.
Parallel edges between the same pair combine by noisy-OR:

```
p_combined = 1 − Π (1 − pᵢ · wᵢ)
```

`wᵢ` discounts each additional edge (`1.0, 0.7, 0.5, 0.35`) because the signals are
correlated rather than independent — people follow former colleagues into new companies
and into the same programmes, so a second overlap is not a second independent draw. The
discount is a deliberate hedge against overcounting; a pure noisy-OR would overstate.

This does not disturb the shortest-path framing: parallel edges are reduced to one
effective edge first, then ranking proceeds as before.

**Champion diversity: several people who can help.** For any real account, more than one
of our people usually has a path. That is the product's actual strength — a rep with three
possible askers is far likelier to get an intro than one with a single asker — so the
output must surface distinct champions rather than one champion's many routes.

Ranking therefore caps paths per champion (default 2) before applying the display limit,
and reports the champion count explicitly. Without the cap, five ranked paths can be one
person via five different colleagues, which looks like five options and is really one.
With it, the rep sees who they can ask, and only then how each of those people gets there.

## 9. Output and product rules

**A floor.** Below `0.15`, show nothing and say *"no strong path into this account."*
Honest emptiness is a trust feature — it is what makes the non-empty answers believable.
An uncalibrated ranker with no floor always returns *something*, and confidently
returning garbage is how these tools die.

**Collapse combinatorial noise.** If 40 of our people overlapped at Accenture, that is 40
rows of nothing burying two real paths. Group weak edges (below the floor) by org and
render one summary line — *"40 weak matches via Accenture (top: …)"* — rather than
listing them. Without this, large shared employers drown every good result.

**The evidence is the product; the score is sort order.** A rep does not need to trust
`0.61`. They need to read the reasoning and decide for themselves in two seconds. Show
the reasoning and a mediocre ranker is still valuable; hide it and a good ranker gets
ignored. This is also why scoring stays interpretable — readability is a product
requirement, not an engineering preference.

```
0.61  Dev Sharma  →  Priya Nair  →  Sarah Chen (VP Sales, Acme)

  Dev → Priya    Both at Stripe · Payments (~45 ppl, SF) · Jan 2018–Mar 2020 (26mo)
                 Dev: Senior Engineer  ·  Priya: Engineering Manager
  Priya → Sarah  Colleagues at Acme (310 ppl) · Priya: VP Marketing · both VP tier
                 roster fetched 2 days ago
```

## 10. Freshness

Target-side staleness is dangerous in a way our-side staleness is not.

If B left Acme two months ago and the tool confidently surfaces "Dev knows Priya, VP
Marketing at Acme," the rep spends social capital on an intro that dies — and never
trusts the tool again. Our-side staleness merely costs a missed path.

Therefore:

- Every `Person` carries `fetched_at`.
- Target-side roster data has a TTL (start at 30 days).
- Paths built on data past its TTL are **rendered with a visible staleness marker**, not
  silently ranked as fresh.
- Our-side index refresh is manual and infrequent.

## 11. Configuration and secrets

- `.env`, gitignored: `APOLLO_API_KEY`, `HARVEST_API_KEY` (or `APIFY_TOKEN`),
  `AZURE_OPENAI_API_KEY`.
- `config/scoring.toml`: every scoring constant, plus `version`.
- `config/app.toml`: Azure endpoint and deployment name, TTLs, pruning thresholds,
  display floor.

The Azure resource exposes two deployments (`gpt-5.6-terra` and `gpt-5.6-luna`); the
active one is config-driven, not hardcoded. Rate limits observed at 1M TPM / 1,000 RPM.

No key is committed. The endpoint URL is configuration, not a secret, but lives in config
regardless.

## 12. Testing and validation

### Unit tests (pure side, no network)

- **Interval math** — the highest-risk area. Cover: unknown start, unknown end, `Current`
  end, zero overlap, adjacent-but-not-overlapping, containment, partial overlap, and the
  confidence output for each.
- **Org resolution** — alias collapse, legal-suffix stripping, domain preference,
  false-positive guard (distinct companies with similar names must not collapse).
- **Scoring** — each factor in isolation; the 0.92 clamp; monotonicity (a longer overlap
  in a smaller unit must never score lower).
- **Path ranking** — a strong one-hop outranks a decent two-hop; product arithmetic.

### Fixture-driven integration tests

Save the raw response of every provider call. Integration tests replay fixtures with no
network access. Every scoring change re-runs the whole suite in milliseconds.

### The eval — validating with no labels

Pick 8–10 target accounts where someone at the company **already knows the answer** — the
rep who says "Dev knows their VP Eng."

Run the tool blind against those accounts and check:

1. Does the known-good path appear at all?
2. Is it ranked in the top 3?
3. Does the tool also surface plausible paths nobody knew about?

If known-good paths rank highly and new plausible ones appear, it works. If known-good
paths sit buried under 40 shared-Accenture matches, the scoring is wrong and the failure
mode is legible — which factor mis-fired will be visible in the evidence output.

This eval is checked into the repo as the regression suite for scoring changes. It is the
only ground truth available in v1, so it is treated as a first-class artifact.

## 13. Risks and open questions

| Risk | Severity | Mitigation |
|---|---|---|
| Assumed dates fabricating overlaps | **High** — puts fake paths at rank 1 | Three-way interval union; unknown propagates; heavy unit-test coverage |
| Org alias failures silently zeroing results | **High** — looks like "product doesn't work" | Alias dictionary; log unresolved org names on every run and review them |
| HarvestAPI response shape differs from assumption | Medium | Fixture-first: real call before writing the normalizer |
| Dedup failure across the two indexers → duplicate paths, or a fabricated merged timeline | **High** | Stable-id-first identity resolution (§5.1); tier-3 name matches cross-linked, never merged |
| Apollo session expiry surfacing as "no employees found" rather than an error | **High** | `AuthExpiredError` on any non-JSON / non-2xx / suspicious-empty response; `auth:check` gate before every run; empty never treated as data (§3) |
| Apollo app-endpoint request shape changing without notice | Medium | Accepted. Fixtures make the break diagnosable; keyed API is a pre-designed second adapter |
| Session credentials leaking via transcripts or shell history | Medium | `.env` only; rotate anything pasted elsewhere |
| Fixtures containing real people's profile data committed to git | Medium | `fixtures/` gitignored; only redacted fixtures committed for tests — git history is not erasable |
| Target-side staleness burning rep trust | Medium | TTL + visible staleness markers (§10) |
| Historical headcount unavailable | Medium | Lean on unit + location; discount current headcount for old stints |
| LinkedIn-derived data terms of service | Medium | Accepted: sourced via licensed vendors (Apollo, HarvestAPI), not direct scraping |
| Uncalibrated scoring | Medium | Accepted for v1; the known-answer eval is the check; predictions logged for future calibration |
| Selection bias, if labels are ever collected | Low now, high later | Not applicable in v1 (no labels). Recorded here because the fix — randomizing within score bands so the model does not become permanently confident only in the region v1's guesses explored — must be designed in *before* label collection starts, not after. |

**Open, deferred deliberately:**

- Whether email/calendar metadata backfill becomes available from a design partner. It
  would allow bulk calibration before shipping, but changes what a company must approve.
  Out of v1; revisit with a design partner.
- Whether cohort size for education can be estimated well enough to matter, or whether
  `degree_level` is a sufficient proxy.

## 14. Build order

1. **Fixtures first.** One real Apollo call, one real
   `harvestapi/linkedin-company-employees` call, one real
   `harvestapi/linkedin-profile-scraper` call. Save raw responses. Confirm actual field
   shapes.
2. `providers` — fetch + disk cache + rate limiting, against the observed shapes.
3. **Coverage measurement.** Both indexers against our own company; compare union vs.
   each alone (§5.1). Decides whether Apollo stays in our-side indexing at all.
4. `normalize` — canonical types, identity resolution and dedup, interval handling, org
   resolution, LLM inference with caching. The careful piece.
5. `match` — overlap detection. Pure.
6. `score` — factors and config. Pure.
7. `path` — build and rank. Pure.
8. `cli` — single-target end to end.
9. **Run the eval.** Tune scoring against fixtures until known-good paths rank top-3.
10. Batch mode — a loop plus a results table.
