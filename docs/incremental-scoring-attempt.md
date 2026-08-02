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

## What a correct attempt needs first

The blocker is not the cache key. It is that **a stored profile is not currently provably
equivalent to a freshly fetched and normalised one.** Until that holds, nothing built on top
of reuse is safe.

So the first task is a test, not a feature: fetch a set of targets, normalise them, store
them, load them back, and assert the loaded people are deep-equal to the normalised ones.
Whatever that test turns up is the actual bug. Only once it passes is a `scored` table worth
adding — and even then `--rescore` reproducing a fresh run byte-for-byte should be the
acceptance criterion, because that is the check that caught this.
