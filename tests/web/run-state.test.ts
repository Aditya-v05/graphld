import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import {
  INITIAL_RUN_STATE, progressFraction, reduce, reduceAll,
} from '../../src/web/run-state.js';
import type { RunEvent, RunStage } from '../../src/web/payload.js';

const EVENTS_FIXTURE = 'fixtures/web/events.jsonl';
const GRAPH_FIXTURE = 'fixtures/web/graph.json';
const S0 = INITIAL_RUN_STATE;

const stage = (t: number, s: RunStage): RunEvent => ({ t, type: 'stage', stage: s });
const found = (t: number, leadId: string): RunEvent => ({ t, type: 'path_found', leadId });

describe('reduce', () => {
  /** A reconnecting EventSource replays from its last id. Duplicates are the normal case. */
  it('is idempotent under duplicate events', () => {
    const e = found(10, 'l1');
    const once = reduce(S0, e);
    const twice = reduce(once, e);
    expect(twice.found).toEqual(once.found);
    // ...and does not re-announce it, or ignition would fire the animation again
    expect(twice.justFound).toEqual([]);
    expect(once.justFound).toEqual(['l1']);
  });

  it('reaches the same set whatever order events arrive in', () => {
    const evts = [found(10, 'l1'), found(20, 'l2'), found(30, 'l3')];
    const a = reduceAll(evts);
    const b = reduceAll([evts[2]!, evts[0]!, evts[1]!]);
    expect(b.found).toEqual(a.found);
    expect(b.elapsedMs).toBe(a.elapsedMs);
  });

  it('never walks the stage backwards', () => {
    const s = reduceAll([stage(1, 'scoring'), stage(2, 'complete'), stage(3, 'scoring')]);
    expect(s.stage).toBe('complete');
  });

  it('lets a fatal error outrank even completion', () => {
    const s = reduceAll([
      stage(1, 'complete'),
      { t: 2, type: 'error', message: 'provider gone', fatal: true },
    ]);
    expect(s.stage).toBe('failed');
    expect(s.fatal).toBe(true);
    expect(s.error).toBe('provider gone');
  });

  it('keeps a non-fatal error visible without failing the run', () => {
    const s = reduceAll([stage(1, 'scoring'), { t: 2, type: 'error', message: 'one batch', fatal: false }]);
    expect(s.stage).toBe('scoring');
    expect(s.fatal).toBe(false);
    expect(s.error).toBe('one batch');
  });

  it('never rewinds progress when a stale tick arrives late', () => {
    const s = reduceAll([
      { t: 10, type: 'progress', scanned: 900, total: 4426 },
      { t: 5, type: 'progress', scanned: 100, total: 4426 },
    ]);
    expect(s.scanned).toBe(900);
  });

  it('announces only genuinely new roster members', () => {
    const a = reduce(S0, { t: 1, type: 'roster_person', nodeId: 'p:x' });
    expect(a.justJoined).toEqual(['p:x']);
    const b = reduce(a, { t: 2, type: 'roster_person', nodeId: 'p:x' });
    expect(b.justJoined).toEqual([]);
    expect(b.roster.size).toBe(1);
  });

  it('tracks elapsed as the highest t seen, not the last', () => {
    expect(reduceAll([found(500, 'a'), found(100, 'b')]).elapsedMs).toBe(500);
  });

  it('carries cost through untouched', () => {
    const s = reduce(S0, { t: 1, type: 'cost', spentUsd: 4.2, estimateUsd: 17.6 });
    expect(s.spentUsd).toBe(4.2);
    expect(s.estimateUsd).toBe(17.6);
  });
});

describe('progressFraction', () => {
  it('is null before the target count is known', () => {
    expect(progressFraction(S0)).toBeNull();
  });

  it('is the scanned share once it is', () => {
    const s = reduceAll([{ t: 1, type: 'progress', scanned: 2213, total: 4426 }]);
    expect(progressFraction(s)).toBeCloseTo(0.5, 6);
  });

  it('is 1 at completion even if the last tick never landed', () => {
    const s = reduceAll([
      { t: 1, type: 'progress', scanned: 4000, total: 4426 },
      stage(2, 'complete'),
    ]);
    expect(progressFraction(s)).toBe(1);
  });
});

describe.runIf(existsSync(EVENTS_FIXTURE) && existsSync(GRAPH_FIXTURE))('the real recording', () => {
  const events = readFileSync(EVENTS_FIXTURE, 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l) as RunEvent);
  const graph = JSON.parse(readFileSync(GRAPH_FIXTURE, 'utf8')) as {
    leads: { id: string }[]; run: { targetsTotal: number; reachable: number };
  };

  it('folds to a completed run that found every lead', () => {
    const s = reduceAll(events);
    expect(s.stage).toBe('complete');
    expect(s.found.size).toBe(graph.leads.length);
    expect(s.targetsTotal).toBe(graph.run.targetsTotal);
    expect(progressFraction(s)).toBe(1);
    expect(s.error).toBeNull();
  });

  it('reaches the identical state when the whole recording is shuffled', () => {
    const straight = reduceAll(events);
    // Deterministic shuffle — no Math.random, so a failure is reproducible.
    const shuffled = [...events].sort((a, b) => ((a.t * 7919) % 1000) - ((b.t * 7919) % 1000));
    const jumbled = reduceAll(shuffled);
    expect(jumbled.stage).toBe(straight.stage);
    expect(jumbled.found).toEqual(straight.found);
    expect(jumbled.scanned).toBe(straight.scanned);
    expect(jumbled.elapsedMs).toBe(straight.elapsedMs);
  });

  it('is unchanged by replaying the entire recording twice', () => {
    const once = reduceAll(events);
    const twice = reduceAll(events, once);
    expect(twice.found).toEqual(once.found);
    expect(twice.roster).toEqual(once.roster);
    expect(twice.scanned).toBe(once.scanned);
    expect(twice.stage).toBe(once.stage);
  });

  it('announces each lead exactly once across the whole run', () => {
    let announced = 0;
    let s = INITIAL_RUN_STATE;
    for (const e of events) {
      s = reduce(s, e);
      announced += s.justFound.length;
    }
    expect(announced).toBe(graph.leads.length);
  });
});
