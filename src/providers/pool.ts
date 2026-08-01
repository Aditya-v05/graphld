/**
 * Bounded-concurrency map, preserving input order in the results.
 *
 * A note recorded earlier in this project said batching was the only latency lever,
 * because "an actor run pays a fixed startup regardless of payload and Apify queues
 * concurrent runs". The second half of that is **wrong for this account**:
 * `maxConcurrentActorJobs` is 32, against a 64 GB memory ceiling at 256 MB per run.
 *
 * So both levers apply and they compose. Batching cuts the number of start fees; this cuts
 * wall-clock by running those batches at the same time. Together they take a 500-target
 * fetch from roughly two hours to minutes.
 *
 * The limit stays below 32 on purpose. The ceiling is shared with anything else the
 * account is running, and a scraper that saturates its own provider is one bad afternoon
 * away from being rate-limited instead of fast.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(limit, items.length));
  const out = new Array<R>(items.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };

  await Promise.all(Array.from({ length: width }, () => worker()));
  return out;
}

/** Split into chunks of at most `size`, for batching many ids into one actor run. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new Error(`chunk size must be >= 1, got ${size}`);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
