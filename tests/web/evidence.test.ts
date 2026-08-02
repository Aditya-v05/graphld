import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { corroborationNote, DIAGNOSTIC_FACTORS, ledgerFor } from '../../src/web/evidence.js';
import type { Edge } from '../../src/types.js';
import type { GraphPayload } from '../../src/web/payload.js';

const FIXTURE = 'fixtures/web/graph.json';

function entityEdge(over: Partial<Edge> = {}): Edge {
  return {
    kind: 'entity',
    fromPersonId: 'a',
    toPersonId: 'b',
    probability: 0.5,
    factors: { base: 0.5, size: 2, duration: 0.5 },
    evidence: {
      kind: 'entity', entityId: 'x', entityName: 'X', entityKind: 'company',
      sizeEst: 150, sizeBasis: 'headcount_aged', months: 9, gapMonths: 0,
      intervalConfidence: 1, fromRole: 'Eng', toRole: 'Arch', fromYear: 2012, toYear: 2012,
    },
    ...over,
  };
}

describe('ledgerFor', () => {
  it('multiplies the factors into the edge probability', () => {
    const l = ledgerFor(entityEdge());
    expect(l.product).toBeCloseTo(0.5, 10);
    expect(l.reconciles).toBe(true);
    expect(l.rows.map((r) => r.key)).toEqual(['base', 'size', 'duration']);
  });

  it('signs each factor against neutral', () => {
    const l = ledgerFor(entityEdge());
    const by = new Map(l.rows.map((r) => [r.key, r.direction]));
    expect(by.get('size')).toBe('up');
    expect(by.get('duration')).toBe('down');
    expect(ledgerFor(entityEdge({ factors: { a: 1 } })).rows[0]!.direction).toBe('neutral');
  });

  /**
   * The trap this module exists for: `standalone` is a probability and `corroboratingEdges`
   * is a count. Drawn as multipliers they would be nonsense and the product would not add up.
   */
  it('excludes the diagnostic entries from the multiplier chain', () => {
    const l = ledgerFor(entityEdge({
      factors: { base: 0.5, size: 2, duration: 0.5, standalone: 0.5, corroboratingEdges: 3 },
    }));
    expect(l.rows.map((r) => r.key)).toEqual(['base', 'size', 'duration']);
    expect(l.product).toBeCloseTo(0.5, 10);
    expect(l.reconciles).toBe(true);
    expect(l.standalone).toBe(0.5);
  });

  it('reports a factor map it cannot reconcile rather than showing a wrong total', () => {
    // A hypothetical future diagnostic this module does not know about.
    const l = ledgerFor(entityEdge({ factors: { base: 0.5, size: 2, duration: 0.5, someCount: 7 } }));
    expect(l.reconciles).toBe(false);
  });

  it('treats a multiplier and its reciprocal as equally far from neutral', () => {
    const up = ledgerFor(entityEdge({ factors: { a: 2 } })).rows[0]!;
    const down = ledgerFor(entityEdge({ factors: { a: 0.5 } })).rows[0]!;
    expect(up.magnitude).toBeCloseTo(down.magnitude, 10);
  });
});

describe('corroboration that does not corroborate', () => {
  const restated = entityEdge({
    probability: 0.708,
    factors: { base: 0.708, standalone: 0.708, corroboratingEdges: 0 },
    corroborating: [entityEdge({ probability: 0.3126 })],
  });

  it('does not claim a combination that never happened', () => {
    const l = ledgerFor(restated);
    expect(l.corroboration).toHaveLength(1);
    expect(l.corroborationRaisedScore).toBe(false);
    expect(corroborationNote(l)).toMatch(/without raising the score/);
  });

  it('says so plainly when corroboration DID raise the score', () => {
    const l = ledgerFor(entityEdge({
      probability: 0.8,
      factors: { base: 0.6, standalone: 0.6, corroboratingEdges: 1 },
      corroborating: [entityEdge({ probability: 0.5 })],
    }));
    expect(l.corroborationRaisedScore).toBe(true);
    expect(corroborationNote(l)).toMatch(/raised this from 0\.60 to 0\.80/);
  });

  it('has nothing to say when there is no corroboration', () => {
    expect(corroborationNote(ledgerFor(entityEdge()))).toBeNull();
  });
});

/**
 * The assertion that matters most: every one of the real run's edges must reconcile, or the
 * card is showing somebody a total that does not add up before they burn a relationship.
 */
describe.runIf(existsSync(FIXTURE))('against the generated fixture', () => {
  const real = JSON.parse(readFileSync(FIXTURE, 'utf8')) as GraphPayload;

  it('reconciles the multiplier chain for every edge of every lead', () => {
    let checked = 0;
    let clamped = 0;
    for (const lead of real.leads) {
      for (const edge of lead.edges) {
        const l = ledgerFor(edge, real.edgeClamp);
        expect(l.reconciles, `${lead.id} ${l.product} vs ${l.standalone}`).toBe(true);
        if (l.clamped) clamped += 1;
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
    // Real edges do hit the ceiling; if this ever reaches zero the clamp path is untested.
    expect(clamped).toBeGreaterThan(0);
  });

  it('finds the diagnostic entries it expects, and no other non-multiplier', () => {
    const seen = new Set<string>();
    for (const lead of real.leads) for (const e of lead.edges) {
      for (const k of Object.keys(e.factors)) if (DIAGNOSTIC_FACTORS.has(k)) seen.add(k);
    }
    expect(seen).toEqual(new Set(['standalone', 'corroboratingEdges']));
  });

  it('confirms the top lead is corroborated but not boosted', () => {
    const top = real.leads.find((l) => l.rank === 1)!;
    const l = ledgerFor(top.edges[0]!, real.edgeClamp);
    expect(l.corroboration.length).toBeGreaterThan(0);
    expect(l.corroborationRaisedScore).toBe(false);
    expect(l.probability).toBeCloseTo(l.standalone, 10);
  });
});

describe('the ceiling', () => {
  it('treats a chain above the clamp as reconciled, and says it was capped', () => {
    const l = ledgerFor(entityEdge({
      probability: 0.92,
      factors: { base: 0.6, size: 2.4, seniority: 1.03 },
    }), 0.92);
    expect(l.product).toBeGreaterThan(0.92);
    expect(l.clamped).toBe(true);
    expect(l.reconciles).toBe(true);
  });

  it('does not call an ordinary edge clamped', () => {
    expect(ledgerFor(entityEdge(), 0.92).clamped).toBe(false);
  });
});
