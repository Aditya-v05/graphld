# Run data — PRIVATE REPOSITORY ONLY

**This directory contains personal data about identifiable people who did not consent to
its publication. It must not be pushed to a public repository, mirrored, or forked
publicly. Verify `gh repo view --json isPrivate` before changing remote visibility.**

| file | contents |
|---|---|
| `input-targets.csv` | 4,426 people: name, **work email**, employer, title, location, LinkedIn URL |
| `blitzy-85-leads.csv` | 85 scored leads with full evidence — champion, target, shared entity, size, overlap, factors |
| `blitzy-stage2-bridges.md` | 9 leads reachable only through a bridge at the target's own company |
| `blitzy-unreachable.csv` | 999 targets no path reached |

## What produced these

```bash
npx tsx scripts/run-batch.ts \
  --csv data/runs/input-targets.csv --db <index.db> \
  --sample 5000 --seed 1 --funds --out out
```

`--sample 5000` exceeds the row count, so every target is taken and `--seed` is irrelevant.
Both stages run; stage 2 fires automatically and gates its own spend.

## Reading the numbers honestly

**The scores are not validated.** 85 predictions exist and **zero outcomes** — nobody has
confirmed that any pair actually knows each other. Every threshold in `config/scoring.toml`
is argued rather than measured, and the config says so.

The count has moved a great deal under changes that were all defensible:

| pipeline state | leads |
|---|---|
| as originally run (`blitzy-leads.csv`, 998d111) | 75 |
| entities persisted between runs | 76 |
| historical size corrections keyed per span | 85 |
| stage 2 wired in | 85 + 9 |

The 75 → 85 move came from repairing ~4,600 spans that were carrying a *different person's*
company-size correction. Nine of the original 75 dropped out — all fabricated
"Investors and Board" cohorts sized at 12. Both changes are improvements, and neither was
verified against a human saying "yes, I know them".

So treat a score as a **ranking hint, not a probability**. `docs/incremental-scoring-attempt.md`
records what has been measured and what has not.

## Email addresses

`input-targets.csv` carries 4,426 of them. **graphld never reads them** — matching is on
LinkedIn profiles only, the no-email scraper tier was chosen partly for this reason, and
`tests/pipeline/targets-csv.test.ts` fails if an email reaches the pipeline. The column is
present because that is how the list arrived, not because anything consumes it.
