# Session transcript

`session-2026-08-graphld.jsonl` is the full Claude Code session that built the web UI,
found and fixed four scoring bugs, and wired stage 2 into the batch. Kept for context on
*why* decisions were made, which the code comments summarise but do not fully carry.

**Credentials are redacted** — 52 substitutions covering the Apify token, the MongoDB URI
and password, and four Apollo session cookies. They appear as `<REDACTED_...>`. Everything
else, including the reasoning and the mistakes, is verbatim.

Those credentials were pasted in plaintext during the session and **should still be rotated**
regardless of this redaction: the redaction protects git history, not the secrets themselves.

The transcript also quotes real names and employers throughout, so the private-repository
constraint in `data/runs/README.md` applies here too.

## Worth reading for

- Four bugs found by measuring rather than reasoning, each after a wrong hypothesis:
  entities discarded every run, people stored post-sizing, the canonical company-id mapping
  rebuilt from whatever a run happened to fetch, and per-company size corrections applied to
  the wrong spans.
- Two path builders that scored the same two-hop pair 33% apart, and two definitions of the
  score bands — the same "two opinions about one number" defect twice.
- An incremental-scoring feature built, measured at 2.5x faster, and reverted because
  `--rescore` returned 58 leads where a fresh run returned 75.
