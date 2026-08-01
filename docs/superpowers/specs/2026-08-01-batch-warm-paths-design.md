# Batch warm paths: one roster → many targets

**Goal:** find warm intro paths from every Blitzy employee to a sampled set of the 4,426
people in `devin-factory-users-merged.csv`, starting with 500.

## Why the existing `lookup` is the wrong shape for this

`lookup` was built for one target at a company of 100–1,000 people. This input is the
opposite on both axes.

The account list is 281 distinct companies behind 4,426 people, and they are enterprises:
69 over 10,000 employees, 208 between 1,000 and 10,000, and **exactly 3 under 1,000**
(Ideagen 700, Invenco 780, Vimeo 990). Median headcount is 95,000. RBC alone is 785 rows,
EY 780, Citi 472, Goldman Sachs 317. Targets are senior — 2,226 directors and 1,560
VP/Chief/Head.

Every one of those companies is over `pruning.small_company_max`, so `lookup` would take
the shortlist route for all 500: an Apollo roster paginated to 1,000 of 95,000 people,
then ~80 colleague profiles each. That is 40,000 profile scrapes, about $160 and 11 hours,
spent building the single weakest edge in the system — "both at Citi", which is 95,000
people and which the size factor correctly scores near zero.

The CSV does supply something valuable: all 4,426 rows have a LinkedIn url, plus company,
domain, headcount and title. Nobody has to be searched for. It supplies only each person's
*current* job, though, and warm paths come from *past* history — so target profiles must
still be fetched. That is the one unavoidable cost.

## Stage 1 — direct, one hop

Blitzy's roster once. 500 targets sampled round-robin across the 281 accounts so the
sample is broad rather than 90 RBC rows. Company pages resolved for employers that appear
on **both** sides, because a shared employer scores very differently at 50 people than at
50,000 — this step moved a real path from 0.63 to 0.815 in an earlier case, and it is
bounded by the number of shared companies, not by target count.

Then score every Blitzy person against every target on: shared past employer with
overlapping dates, same school and programme, recommendations between them, shared cohorts
(accelerator batch, investor/board group).

Cost: ~500 profiles at $4/1k plus one roster ≈ **$2.50, ~15 minutes**.

One hop only, and the reasons the alternatives are excluded differ:

- **Another Blitzy colleague as the middle** is not a hop. If colleague B knows the target,
  B *is* the answer — there is nothing to chain.
- **Someone at the target's company** is expensive to find (1 of 95,000, Apollo caps near
  1,000) and the final hop is near-worthless. Stage 2 fixes both halves.
- **Another CSV person at the same account** is free but has the same worthless final hop
  and is not actionable — it needs a favour from a stranger.
- **The target's own small past employer** is genuinely good and is deferred, not rejected:
  it is the existing `target_past_employer` rule, but at 500 targets it is an unbounded
  number of roster fetches until we can count how many qualify. Their profiles arrive in
  stage 1, so stage 2 onward can count instead of guess.

## Stage 2 — team-sliced, two hops

Rather than 1,000 arbitrary people from a bank, fetch the target's **team**. The employee
actor supports the filters this needs: `jobTitles`, `functionIds` (26 LinkedIn functions),
`seniorityLevelIds`, `locations`, and `maxItemsPerCompany`.

Two distinct effects, which must not be conflated:

1. **Recall.** Filtering the fetch makes it far likelier that a real bridge is in the ~15
   people retrieved rather than absent from a 1% sample.
2. **Score.** Filtering the fetch does *not* by itself strengthen the bridge→target edge,
   because "Citi Finance" is still ~28,000 people. That edge is strong only when the two
   share a **named unit**, which `matchUnit` extracts from job titles.

Effect 2 is what makes this worth doing here: **96% of the CSV titles name a team or
domain** — "Director Global Head of Data Engineering Core Banking Technology", "Partner
Technology Cybersecurity & Data Protection", "Sr. Director - CNB Digital". So named-unit
matches are available, and the final hop can be small.

Slices are deduplicated by (company, function, seniority) so targets sharing a slice share
one fetch, and up to 20 companies are grouped per query where filters match.

Cost: ~350 slices × 15 profiles at $8/1k ≈ **$45**.

## Concurrency

An earlier conclusion in this project — that batching is the only latency lever because
Apify queues concurrent runs — is **wrong for this account**. `maxConcurrentActorJobs` is
32, against a 64 GB memory ceiling with 256 MB per run.

So both levers apply: batch to cut per-run start fees, and run up to 32 batches
concurrently. Stage 2 goes from ~2 hours to roughly 5–10 minutes.

## Two fixes to existing code that fall out of this

- `companyEmployees` passes an arbitrary-length company array, but `companyBatchMode`
  defaults to `all_at_once`, which is **capped at 20 companies per query**. Longer arrays
  are silently truncated or ill-defined.
- `companyEmployees` never sets `profileScraperMode`, and the actor's default is
  **`Full ($8 per 1k)`**. Every roster fetch graphld has made was billed at $8/1k while the
  profile path deliberately uses the $4 no-email tier. The mode should be explicit so the
  cost is a decision.

## Output

One computation, two views, both emitted:

- **Per target** — for each sampled person, which Blitzy employees can reach them, ranked,
  with rendered evidence per hop.
- **Per Blitzy employee** — the accounts and people that colleague can personally open.

## Privacy

Keyed on LinkedIn url only. The CSV's `Email` column is never read, consistent with
graphld's existing choice of the no-email provider tier. The CSV itself stays gitignored.

## Testing

The sampler, the slice-key derivation, and the title→team-filter derivation are pure and
unit-tested. The scoring path is already covered by the existing 783 tests; batch mode adds
no new scoring logic, only a new driver over it.
