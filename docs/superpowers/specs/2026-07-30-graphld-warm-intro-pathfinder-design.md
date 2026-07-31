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
| `normalize/` | Raw provider JSON → canonical `Person` with its affiliations. All extraction (§6) lives here. The only place that knows provider quirks or calls an LLM. | `providers` cache |
| `match/` | Find shared-entity overlaps between two people: `(entity_id, months, gap_months)`. One matcher for every entity kind. | `normalize` types |
| `score/` | Overlap → probability. One entity scorer plus the proof override and the colleague scorer. All constants in one config file. | `normalize` types |
| `path/` | Build 1-hop and 2-hop paths; rank by product of edge probabilities | `score` |
| `store/` | Persistence: people, orgs, aliases, predictions | — |
| `cli/` | One target in → ranked paths out | everything |

`normalize` is the load-bearing piece. It is the seam between messy vendor data and clean
graph math, and it is where all fuzzy work lives. Everything downstream is simple
*because* this one thing is careful.

### The LLM rule

Azure OpenAI is used **only inside `normalize`**, and only for fuzzy text → structured
enum inference:

- `role_raw` → `function`, `seniority`, and the narrower entity a role string implies
  (§6.2 — unit, intern class, rotational programme, founding team)
- entity name → canonical identity (only for names the alias dictionary misses)
- education `role_raw` → degree level and field, for the `program` entity
- cohort labels in free text → `accelerator_batch`, `fellowship`, `military_unit`

The LLM's job here is extraction, never valuation. It may decide that "APM 2017" names a
40-person rotational cohort; it may never decide what that cohort is worth. Sizes it
proposes are recorded with `size_basis` so the scorer and the evidence line can both see
where the number came from.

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

**The central abstraction: every shared history is the same thing.** A job, a degree, a YC
batch, a military unit, a nonprofit board — all of them are *an affiliation to an entity
over a time window*, and every edge this system produces is two people affiliated to the
same entity. There is no per-category type and no per-category scorer. What differs
between a company and an MBA cohort is one number — how many people were in it — and that
number is what does the discriminating.

This matters because the categories are an **extraction** problem, not a modelling
problem. Adding "Thiel Fellowship" or "Google APM 2017" is a row in an extraction table,
not a new code path.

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
  affiliations[]      every entity this person has belonged to
  recommendations[]   see §5.2

Affiliation
  entity_id           canonical, see §5.1
  entity_kind
  entity_name_raw
  role_raw            job title / degree+field / batch label / rank / board seat
  function            derived + confidence   (meaningful for work kinds only)
  seniority           derived + confidence   (meaningful for work kinds only)
  location            city, region, country  (may be null)
  size_est            people in this entity, at this time. The discriminating term.
  size_basis          how size_est was derived — 'provider' | 'title_cohort' |
                      'kind_prior' | 'headcount_aged' | null
  interval

Entity
  id                  canonical
  kind
  name
  domain              companies only, may be null
  headcount_current   companies only, may be null
  parent_entity_id    a unit, cohort, or program belongs to its company or school
  aliases[]

Interval
  start               Date | Unknown
  end                 Date | Current | Unknown
```

`entity_kind`:

| Kind | Example | Typical size |
|---|---|---|
| `company` | Stripe | provider headcount |
| `company_unit` | Payments, Mumbai office | small, capped |
| `company_function` | engineering at Ramco Systems | share of headcount |
| `company_cohort` | Google APM 2017, SWE Intern Summer 2019, founding team | very small, dated |
| `school` | MIT | large |
| `program` | MIT MBA 2016, Stanford MS CS 2015 | small, dated |
| `accelerator_batch` | YC W19 | ~200, dated |
| `fellowship` | Thiel, KPCB, On Deck, South Park Commons | small, dated |
| `military_unit` | a named unit or academy | small |
| `organization` | a nonprofit, a board, an association chapter | small |
| `artifact` | a patent, a publication, a shared project | 2–10, proof-grade |

Other enums:

- `function`: `sales | marketing | engineering | product | design | finance | legal |
  operations | hr | data | support | exec | other`
- `seniority`: `ic | senior_ic | lead | manager | director | vp | cxo | founder`

### 5.2 Pair signals

Two people can share attributes that are not affiliations to a common entity. These do not
create edges; they modulate an already-established pair probability (§7.3).

```
Recommendation
  counterparty_slug   who the recommendation is to or from
  direction           'written_by_this_person' | 'received_by_this_person'
  entity_id           the shared employer at the time, if stated
  text_present        boolean — we store no body text
```

**Not obtainable, and deliberately absent from this design:**

- **Mutual connection count.** LinkedIn computes this between the *viewer* and the
  profile. A scraper only ever sees its own account's mutuals, never person C's mutuals
  with person X. There is no price at which profile data yields this.
- **Shared groups.** Group membership is largely no longer profile-visible.

Both were considered and dropped for these reasons, not overlooked.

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

## 6. Extraction

Extraction quality beats category count. Employment, education, and cohorts with good
role-string parsing will produce more real paths than fifteen categories extracted
sloppily. The volunteer, patent, and publication sections are sparsely filled on most
profiles — real bonuses, not pillars. Build in this order.

### 6.1 The pillars

**Employment** — roughly 80% of all paths. Each position yields a `company` affiliation,
and where the role string or location permits, an additional narrower affiliation:

- `company_cohort` labelled "Investors and Board" for an investment or governance
  role — investor, seed investor, angel, board member/observer, advisory board,
  venture/general/managing/limited partner, advisor.

  This is how shared-investor connectivity is obtained, and it needs no extra
  provider: LinkedIn carries these as ordinary positions. Measured on real rosters,
  Brex's 120 people hold 136 such positions, and one person on Layerup's ten-person
  roster lists investor positions at twelve separate companies (EigenLayer,
  Perplexity, Circle, Morpho Labs, Commonwealth Fusion and more). Two people who
  are both investors or board members at the same company match on a ~12-person
  cohort rather than on the company's headcount, because a cap table and a board
  are order-ten people whatever the company's size — "Investor at Circle" means
  knowing Circle's founders, not being one of its employees.

  Crunchbase was evaluated for this and rejected on measurement: its actor is
  roughly 50% reliable and fails outright on large companies (ServiceNow fails on
  every slug variant), it yields only 15 of Brex's 58 investors, and the
  person-level "partners" it appeared to offer turned out to be an advisors list.

  Seniority is left **null** for these roles rather than defaulting to `ic`. An
  investor has no employment rank, and calling one an individual contributor made
  the seniority-distance factor discount every edge from them to a founder or
  executive — precisely the relationship an investor has. The LLM fallback is
  explicitly barred from filling that null, because it answers "ic" and undoes the
  rule.

- `company_unit` when a department or team is identifiable
- `company_function` when it is not, but the inferred function is known and not
  `other`. Two engineers at an 1,800-person company were not two of 1,800
  people; they were two of that company's engineers, and the size factor should
  see that denominator. Emitted only in the absence of a named unit — a team is
  the more specific claim, and emitting both would enter two corroborating edges
  for a single fact about a single position, which the noisy-OR would misread as
  independent support.

  Sized as a share of the parent's aged headcount, tunable in
  `config/scoring.toml` under `[entity.function_share]` and reaching
  `normalize/unitsize.ts` as a required parameter — no in-code default, so the
  table cannot be silently bypassed. Explicitly *not* subject to
  `NAMED_UNIT_CEILING`:
  engineering at a large company really is several hundred people, and capping it
  at 120 would overstate closeness as badly as the full headcount understates it.
  The shares are coarse priors, marked `kind_prior`, and `other` is 1 so that a
  failure to classify a title can never shrink a denominator.

  Measured effect: Kandavel A and the target both worked in engineering at Ramco
  Systems with 14 months of overlap. Against the whole company (~1,029 aged) the
  path scored 0.28; against engineering (~360) it scores 0.53.
- `company_cohort` when the role string names a dated or structurally tiny group

**Education** — each entry yields a `school` affiliation plus, where degree and field are
present, a `program` affiliation. `Stanford 2015` is 1,700 people; `Stanford MS CS 2015` is
200. The program is the edge worth having.

Graduate cohorts are the densest network type in this entire inventory. An MBA classmate is
worth roughly what a small-startup coworker is worth, and the model should say so through
`size_est`, not through a special case.

### 6.2 Role-string mining

The most underused signal, and the cheapest. The role string frequently contains the
narrowing that turns a worthless entity into a valuable one:

| Pattern in role string | Yields | Why it matters |
|---|---|---|
| `founding engineer`, `founder`, `employee #N`, `first N` | `company_cohort`, size ~5–15 | Five-person overlap regardless of what the company later became |
| `intern`, `summer 20XX`, `co-op` | `company_cohort`, dated, size ~20–80 | Intern classes are cohorts and are dated by construction |
| `APM`, `RPM`, `analyst program`, `graduate scheme`, `rotational`, `associate program` | `company_cohort`, size ~20–60 | Turns a 100,000-person employer into a 40-person cohort |
| `, <Team>` / `(<Division>)` | `company_unit` | Already implemented; distinguish from a location tail |

This is why `size_basis` exists on `Affiliation`. A size of 40 derived from a title cohort
is a different kind of claim than 40 derived from aged headcount, and the evidence line
should be able to say which.

### 6.3 Cohort entities

Structurally the best discrimination available, because they are small *and* dated by
construction. Extract from the role string, the education section, and the volunteer
section as applicable:

- `accelerator_batch` — YC W19 and equivalents; ~200 people who broadly all know each other
- `fellowship` — Thiel, KPCB, On Deck, South Park Commons
- `military_unit` — unit or academy where named; among the strongest civilian-visible ties
- `organization` — nonprofit boards, association chapters. Small, and board-level ties are
  senior ties, which matters for who can actually make an introduction

### 6.4 Proof artifacts

Rare, sparsely populated, and categorically different from everything above: these are not
inference, they are evidence. Two people named on the same patent worked closely together,
full stop.

- `publications` → co-authors
- `patents` → co-inventors
- `projects` → named collaborators

Extract as `artifact` entities with the counterparties as co-affiliates. Their scoring is an
override, not a multiplier chain (§7.2).

### 6.5 Deliberately excluded

Each of these was considered and rejected:

| Excluded | Why |
|---|---|
| Bare geography | Two people in Mumbai is not a relationship |
| Skills and endorsements | Noise |
| Same large company, no time overlap, no role narrowing | Noise |
| Followed pages and influencers | Noise |
| Licenses and certifications | Huge cohorts, undated |
| Mutual connection count | Not obtainable — viewer-relative (§5.2) |
| Shared groups | Largely not profile-visible (§5.2) |

## 6.6 Matching

Pure functions over two `Person` records. One matcher, not one per category.

**Entity overlap.** Emit one candidate per `(affiliation_a, affiliation_b)` pair sharing an
`entity_id`. Output carries:

- `months` — intersection duration, `0` when the affiliations do not overlap in time
- `gap_months` — `0` when simultaneous, otherwise the distance between them
- `confidence` — from interval endpoint certainty (§5)

**Overlap is not required.** This is the significant departure. A left a 30-person startup
in 2019 and X joined in 2020: they never met, but alumni of tiny companies know *of* each
other and the introduction still lands. So a non-overlapping pair emits a candidate with
`gap_months > 0` and lets scoring apply the penalty.

This subsumes the "both alumni of the same small company, any era" case into the same code
path. There is no separate alumni matcher — a long gap is just a large `gap_months`, and it
is scoring's job to decide that a 6-year gap at a 40,000-person consultancy is worthless
while a 1-year gap at a 30-person startup is not.

**Present-day colleague edges.** For the target person X and each enriched target-side
person B, emit a candidate from current-roster co-membership. Genuinely a different shape —
no shared history, no interval intersection, and its strength comes from org structure
rather than from a shared past — so it keeps its own matcher and its own scorer (§7.4).

Matching stays deliberately permissive. Filtering is scoring's job, and the floor in §9 is
where weak edges disappear. Killing edges at match time destroys the ability to tune them
back in.

## 7. Scoring

**One scorer for every entity overlap**, with a per-kind base rate and a size factor that
carries the discrimination. Multiplicative rather than a logistic regression because it can
be read, explained, and hand-tuned — and hand-tuning is the only option until labels exist.

There is no coworker scorer and no education scorer. There is an entity-overlap scorer, a
proof override, a pair-signal modulator, and a present-day-colleague scorer. Four things,
not fifteen.

### 7.1 Entity overlap

```
p = clamp( base[kind]
         × f_size(size_est)
         × f_duration(months)
         × f_gap(gap_months, size_est)
         × f_function × f_location × f_seniority × f_recency
         × interval_confidence )
```

**Per-kind base rates.** The only per-category value in the whole scorer:

| Kind | Base | Reasoning |
|---|---|---|
| `company_cohort` | 0.42 | Small and dated by construction |
| `accelerator_batch` | 0.40 | A YC batch broadly all know each other |
| `fellowship` | 0.40 | Same structure, smaller |
| `military_unit` | 0.45 | Among the strongest ties visible on a profile |
| `company_unit` | 0.38 | |
| `company_function` | 0.37 | Stronger than the bare company, weaker than a named team: inferred from a title rather than stated. |
| `company` | 0.35 | The workhorse baseline |
| `organization` | 0.30 | Board and nonprofit ties, senior but lower contact frequency |
| `program` | 0.22 | A dated degree cohort — well above a bare school |
| `school` | 0.12 | Sharing a school is a weak prior |
| `artifact` | — | Override, not a base rate (§7.2) |

Note `program` at 0.22 against `school` at 0.12: this is where the Stanford-2015 versus
Stanford-MS-CS-2015 distinction lives, and `f_size` then widens the gap further. An MBA
cohort ends up scoring near a small-company overlap without any special case for MBAs.

**Shared factors**, applied to every kind:

| Factor | Values |
|---|---|
| size | ≤10 → 2.4 · 11–40 → 2.0 · 41–150 → 1.5 · 151–500 → 1.0 · 501–2k → 0.7 · >2k → 0.45 · **unknown → 0.85** |
| duration (months) | <3 → 0.4 · 3–8 → 0.75 · 9–18 → 1.0 · 19–36 → 1.25 · >36 → 1.4 |
| function | same → 1.4 · adjacent → 1.1 · distant → 0.75 · unknown → 0.9 |
| seniority | likely mgr↔report → 1.5 · same tier → 1.25 · 1 tier apart → 1.1 · 3+ apart and no unit match → 0.5 |
| recency (years since end) | 0–3 → 1.0 · 4–7 → 0.9 · 8–12 → 0.75 · >12 → 0.6 |

**Size, not company size.** The affiliation carries `size_est` for its own entity, so
"Global Markets Technology, Mumbai" at a 50,000-person bank enters the scorer as ~40, not
50,000. This is why extraction matters more than scoring: the scorer is only as good as the
narrowest entity extraction found.

**Unresolvable ≠ huge.** `unknown → 0.85`, not `0.45`. Unresolvable size is *uncertainty*,
not hugeness, and conflating the two throws away real paths.

**There is no location factor.** Co-location was considered and dropped. Remote work
makes office proximity a weak proxy for who knows whom; LinkedIn's profile location is
a person's current residence rather than where they sat during a past job; and a live
probe confirmed `experience[].location` arrives null, so the factor would rarely have
fired on real data even if the reasoning held. Geography is not scored anywhere.

**Recency** discounts contactability decay, not bond decay.

### 7.2 The gap factor — sequential affiliations

`f_gap` handles the non-overlapping case, and it is **gated on size**, because a sequential
overlap only means anything at a small entity:

| gap_months | size ≤ 40 | size 41–150 | size > 150 or unknown |
|---|---|---|---|
| 0 (simultaneous) | 1.00 | 1.00 | 1.00 |
| 1–12 | 0.55 | 0.35 | 0.08 |
| 13–36 | 0.40 | 0.22 | 0.05 |
| 37–84 | 0.25 | 0.12 | 0.03 |
| > 84 | 0.15 | 0.06 | 0.02 |
| **unknown (untimed)** | **0.20** | **0.08** | **0.02** |

At a 30-person startup a one-year gap retains 55% of the edge — they know *of* each other
and the introduction lands. At a 40,000-person consultancy the same gap retains 8%, which
the display floor then removes. The old "no year overlap → 0.15" education near-kill is
subsumed by this table: it falls out of large cohort size rather than being a separate rule.

This roughly doubles edge count on small-entity overlaps, which is the point.

**The untimed row is where undated affiliations go, and it is load-bearest for correctness.**
An affiliation with no known start and no known end carries no evidence of temporal
co-presence whatsoever. It must never be resolved into a concrete window — doing so
manufactures a shared-employment overlap that never happened and puts a fabricated path at
rank 1, which is the single worst failure this system can produce.

So the rule is: **an untimed affiliation yields `months = 0` and `gap = unknown`**, and this
row decides its worth. That is also exactly the right home for "both alumni of the same tiny
company, any era" — two people who were each at a 12-person startup at some unknown time
retain 20% of the edge, while two people who each passed through Accenture at unknown times
retain 2% and vanish beneath the display floor. Undated is a *state*, not a gap length.

Correspondingly, the gap computation returns `unknown` rather than a number whenever the
endpoints needed to establish separation are missing. It never substitutes the current date,
or the counterpart's dates, for a missing one.

### 7.3 Proof artifacts and pair signals

**Artifacts override rather than multiply.** A shared patent between two people at a
40,000-person employer would be shredded by `f_size` if run through the chain. So:

```
p = artifact_floor[kind]      // patent 0.88, publication 0.85, project 0.75
```

No multipliers, no size factor. Two people named on the same patent worked closely
together; nothing else the model knows should be able to argue that down.

**Recommendations are near-proof.** A written recommendation is a confirmed strong tie:
`recommendation_floor = 0.80`, applied the same way. Direction matters only for rendering —
either direction establishes the tie.

**Pair signals modulate, they do not create.** A recommendation cannot manufacture a path
where no shared entity exists; it raises one that does. Applied after edge combination
(§8.1), never as a standalone edge.

### 7.4 Present-day colleague edge — base `0.30`

Keeps its own scorer because it has no shared history and no interval: its strength comes
from present org structure.

| Factor | Values |
|---|---|
| headcount | ≤50 → 2.6 · ≤200 → 2.2 · ≤1k → 1.6 · ≤5k → 1.0 · >5k → 0.6 |
| function | same → 1.6 · adjacent (sales↔marketing, engineering↔product) → 1.35 · distant → 0.7 |
| seniority | both VP+ → 1.7 · same tier → 1.3 · 3+ tiers apart → 0.4 |
| tenure | both >18mo → 1.15 · either <3mo → 0.6 |

`both VP+ → 1.7` encodes the leadership-team effect: a VP Marketing and a VP Sales at a
300-person company are in the same weekly meeting. A VP Sales and a backend IC at a
4,000-person company are not.

### 7.5 Rules

- Clamp every edge probability at **0.92**. Never claim certainty.
- Interval confidence multiplies the entity edge directly — a poorly-dated overlap scores
  below a well-dated one of the same length.
- All constants live in one config file with a version string, recorded on every logged
  prediction.
- Adding an entity kind means adding a base rate and an extractor. It must never mean
  adding a scorer.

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
4. `normalize` — canonical types, identity resolution and dedup, interval handling, entity
   resolution, extraction (§6), LLM inference with caching. The careful piece, and the one
   that determines the ceiling on everything downstream. Build the pillars first
   (employment, education, role-string mining); add cohorts, organizations, and artifacts
   after the pipeline is end-to-end green.
5. `match` — overlap detection. Pure.
6. `score` — factors and config. Pure.
7. `path` — build and rank. Pure.
8. `cli` — single-target end to end.
9. **Run the eval.** Tune scoring against fixtures until known-good paths rank top-3.
10. Batch mode — a loop plus a results table.
