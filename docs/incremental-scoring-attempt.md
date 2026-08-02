# Why the batch driver still rescores everything

A first attempt at incremental scoring was built and reverted on 2026-08-03
(`7926c3d`, reverted by `fe5c6c7`). The idea is right and the saving is real; the
implementation was unsafe, and the reason is worth recording so the next attempt does not
rediscover it the same way.

## The idea

A score depends on exactly three things: the target's profile, our roster, and the scoring
config. Fingerprint all three, store the digest per target, and skip any target whose digest
is unchanged. Measured on the 4,426-target run: **40.9s → 16.1s**, with 4,369 of 4,426
reused and only 57 refetched. On a cold run the saving is hours and real Apify spend.

Worth stating plainly, because the suggestion that prompted it was to move the store to
MongoDB: **none of the cost is the database.** Of the 41 seconds, 25 is CPU inside
`findBestPaths` and 16 is reading and normalising cached JSON. SQLite is barely touched, so
a hosted engine would add network latency to the part that was already fast.

## Why it was reverted

Reusing a stored *answer* looked correct. Reusing a stored *input* was not.

The bisect that settled it: `--rescore` skips fetching but recomputes every score. If stored
profiles were equivalent to freshly fetched ones it would reproduce the run exactly. It
produced **58 leads instead of 75**, with 53 rows differing.

So the reuse path was only ever "working" because it replayed stored predictions. The moment
anything forces a rescore — a config change, which is the normal case — the stored profiles
would have produced a materially wrong answer, silently.

## What was learned on the way

Three real bugs, all found by comparing output rather than by reasoning:

1. **The store held SIZED people.** Reusing one put it through `applyHistoricalRatios` a
   second time, multiplying `sizeEst` again. Companies looked bigger, the size factor
   collapsed: **75 leads became 31.** Sizing is derived per run and must not be persisted.

2. **The store then held CANONICALISED people.** `canonicalIds` is computed from the company
   set a given run happened to see, so a person canonicalised under one run's mapping can be
   wrong under the next. It also broke `fillHistoricalSizes`, which intersects *raw* entity
   ids across sides: stored targets arrived canonicalised while our own side stayed raw, the
   shared-company count fell from 166 to 153, and one lead's evidence rendered Nuance at
   2,344 rather than 5,109.

3. **`fillHistoricalSizes` is order-dependent.** `ratios.set(aff.entityId, …)` is last-write-
   wins over an iteration whose order depends on the order people arrive in. One company has
   many affiliations, each with its own aged figure, so the ratio genuinely differs per
   affiliation and the stored value is whichever came last. Reordering the people moved
   Nuance from 5,109 to 5,127.

   **Taking `Math.max` instead is NOT a safe tidy-up.** It was tried: the largest upward
   correction makes companies bigger, which lowers the size factor, and **75 leads became
   62**. Whichever rule is right, changing it is a scoring decision and needs to be made
   deliberately with a before/after, not slipped in as a determinism fix.

## What the round-trip test found: not the store

`tests/store/round-trip.test.ts` was written next, as the blocker above demanded. **It
passes**, including 4,852 real stored profiles round-tripping strictly deep-equal with zero
id collisions. It covers field fidelity, set fidelity (a colliding id silently deletes a
person, so counts are asserted), the internal-side pin, and idempotence over five successive
round trips.

So the hypothesis in the previous section was wrong. Two further checks narrowed it further,
and both came back clean:

- **Identity resolution is sound.** Every one of the 4,426 CSV urls that resolves against the
  store resolves to the *right* person — 4,369 hits, 57 genuinely absent, **0 mis-resolutions**.
  Given this codebase's five previous identity-join bugs this was the leading suspect, and it
  is not the cause.
- **`companyCanonicalIds` is order-stable.** It reads like a candidate, being
  first-writer-wins, but `winsDomain` already settles a contested spelling on the data rather
  than on arrival order. Pinned by `tests/normalize/order-dependence.test.ts`.

## Where it actually stands

Storage, identity and canonicalisation are all ruled out. What demonstrably differs between a
fresh run and one reusing stored profiles is the ORDER of the people list, and one
order-dependence is confirmed: `fillHistoricalSizes` does `ratios.set(entityId, …)` once per
affiliation, last writer wins, and a company has many affiliations each with its own aged
figure. Reordering moved Nuance from 5,109 to 5,127.

That is a 0.35% wobble on one row, though, and does not by itself explain `--rescore`
returning 58 leads where a fresh run returns 75. **The gap between those two numbers is still
unexplained**, and the next step is instrumentation rather than another hypothesis: dump the
`shared` company set from both paths and diff it, since that count is the one observable that
moves with the leads (166 companies fresh, 153 on reuse).

## Found: the run threw away everything it learned about companies

Three facts compose into it.

`Affiliation` carries no company LinkedIn url — only `Entity.linkedinUrl` does, and those
urls are read out of the **raw provider payloads** by `companyUrlEntities(targetRaw, …)`.
Those urls are how the pipeline knows which company pages to fetch. Pages supply headcounts.
Headcount drives the size factor, which is the widest lever in the model.

And `run-batch` never called `saveEntities`. The 18,702 entities in the store came from
`index`; only 773 of them had a headcount.

So an incremental run fetched 57 profiles instead of 4,426, `targetRaw` was nearly empty, few
company urls were discovered, few pages were fetched, few headcounts were learned, sizes fell
back to priors, and the same people scored differently. **166 shared companies became 153 and
75 leads became 58.** Not because the people were wrong — the store round-trips them exactly
— but because everything the run had learned about their EMPLOYERS was discarded at the end
of it.

This is why the round-trip test passed and every identity check came back clean. The loss was
never in `Person`.

## The fix, and what it costs

`run-batch` now persists its entity map. Measured, from a store holding 773 headcounts:

| run | entities | with headcount | leads |
|---|---|---|---|
| A | 25,780 | 1,000 | 75 |
| B | 25,782 | 1,016 | **76** |
| C | 25,783 | 1,020 | 76 |
| D | 25,784 | 1,025 | 76 |

A→B differs by one row; B→C and C→D are byte-identical. So the run now **converges upward**
as it accumulates knowledge, rather than being frozen by throwing it away. The extra lead is
a real one that earlier runs missed for want of a headcount.

The cost is that "a re-run is byte-identical" stops being true across the first transition.
That property only ever held because the pipeline was amnesiac. Worth stating plainly rather
than treating the new number as a regression.

Persisting entities is also the precondition for incremental scoring: skipping fetches is
only safe once the knowledge those fetches produced outlives them.

## The retry: acceptance criterion first, and it is not met yet

Second attempt, run the right way round — build the harness, then chase the number.

`--rescore` now skips fetching a profile the store already holds while recomputing every
score, and a fresh run from the same baseline database is the thing it has to match. Two
fresh runs from one baseline are byte-identical, so the bar is real.

Progress against it, measured each time rather than argued:

| state | leads | rows differing from fresh |
|---|---|---|
| before entity persistence | 58 | 53 |
| + entities persisted, people stored sized | 32 | 76 |
| + people stored as normalised (unsized, uncanonicalised) | 75 | 61 |
| + people reordered into sample order | 75 | 53 |
| + canonical mapping persisted | **76** | **8** |

Fresh gives 76. The last 8 differ only in displayed size, for three companies — see below
for why that still blocks.

### What the instruments showed

Dumping the people and the entity map exactly as scoring sees them, and diffing, is what
finally located it — every earlier round was a hypothesis, and every hypothesis was wrong.

- The entity map is fine: **13 of 25,784** lines differ.
- The people are the same 4,852, with the same ids, and no one is missing.
- But **2,775 of them carried different affiliation SIZES**. Citi came out at 407,598 fresh
  and 418,244 on reuse — 2.6%, applied uniformly to every affiliation of that entity. That
  is the `fillHistoricalSizes` last-writer-wins ordering, and 2.6% across thousands of
  affiliations is easily enough to move leads across the display floor. An earlier reading of
  "0.35% on one row" badly understated it, because only one row had been looked at.
- And **837 carried different entity IDS**, which is a separate cause.

### Persisting the canonical mapping

`canonical_ids` is now a table, seeded into each run and added to rather than rebuilt. First
claim wins, and a stored claim wins over a new one — the same rule `companyCanonicalIds`
applies within a run.

That closed the entity-id half. `--rescore` now yields **76 leads, matching fresh**, with
every score, rank, band, champion and target byte-identical, and 8 of 76 rows differing.

### Why 8 rows still differ, and why that is not "cosmetic"

Only three columns move: `hop1_size`, `hop1_size_basis`, `full_evidence`. They move for three
companies — Cognizant, Nuance Communications, GE Digital — and the cause is the last
remaining order-dependence, `fillHistoricalSizes` assigning `ratios.set(entityId, …)` once per
affiliation with last writer winning.

It is tempting to call that a provenance nit, because the scores are identical. They are
identical for a bad reason. Nuance renders at 3,900 on one path and 7,766 on the other, and
**both fall inside the `max = 8000` bucket of the size ladder**, so both map to factor 0.45.
The ladder is coarse enough to absorb a 2x disagreement. A pair straddling a boundary would
not be absorbed, and nothing about the current data guarantees one will not.

So the acceptance criterion is **not met**, and reuse stays off.

### The rules, measured

Four candidate rules for choosing one correction per company, run against the full 4,426
targets from an identical baseline:

| rule | leads |
|---|---|
| `last` — whichever affiliation came last (the old accident) | 76 |
| `max` — largest upward correction | 63 |
| `median` | 69 |
| `min` — smallest | 97 |

A 63-to-97 spread. That settles one thing: this is not a tidy-up under any rule, it is a
major scoring lever, and picking among these is picking a number out of a hat.

### Why the question was wrong

Every one of those rules applies ONE company-wide correction. But aging divides today's
headcount by a growth rate, so `aged` depends on when each person's span ended — the ratio
`recalled / aged` legitimately differs per affiliation. Applying one person's correction to
another person's differently-dated span is not a rounding choice, it is wrong.

So the corrections are now keyed **per span**, `personId|parentEntityId|startYear`, and there
is no rule to pick. Each affiliation gets the correction computed for it. Parent and child
share the key deliberately, so a `company_function` slice still inherits its company's
correction, which was the point of the original entity-wide design.

**This moves the default result from 76 leads to 85.** That is a real scoring change and it
needs a decision, not a merge — recorded here rather than buried.

### The last step, and what it costs

Making the ratio deterministic is the fix, and it is a scoring decision rather than a
tidy-up: whichever rule is chosen changes some sizes, because today's answer is "whatever
came last". Taking the maximum was tried and moved 75 leads to 62. A rule picking, say, the
affiliation with the earliest interval start (tie-broken on ids) would be reproducible and
defensible, but it needs a measured before/after and a decision about which correction is
actually right — not a silent change.

### What remains, precisely

Normalising the people into CSV sample order took the size differences from 2,775 to 1,957
and is worth keeping — it makes the pipeline order-independent by construction rather than by
finding every order-sensitive site, and it avoids changing which affiliation wins, which is a
scoring decision. Taking the maximum ratio was tried and moved 75 leads to 62.

The remaining blocker is the entity ids. `canonicalIds` comes from
`companyCanonicalIds(pages, …)`, and `pages` are the company pages this run fetched, chosen
from urls found in the RAW profile payloads. Skipping profile fetches means fewer pages,
which means a different canonical mapping, which renames entities underneath everything else.
Persisting entities fixed the headcounts; it did not persist the MAPPING.

So the next step is to make the canonical mapping independent of what this run happened to
fetch — either persist it, or derive it from stored entities. Until then `--rescore` gives 75
where fresh gives 76, and reuse stays off.

## Two things to carry into the retry

1. Every hypothesis in this investigation was wrong, and each was disproved by measuring
   rather than by reasoning. Measure first.
2. `--rescore` reproducing a fresh run byte-for-byte is the acceptance criterion. It is what
   caught this, and it is cheaper than any amount of care.
