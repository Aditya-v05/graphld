import type { Edge, Person } from '../types.js';
import type { ScoringConfig } from '../score/config.js';
import { sameLinkedInIdentity } from '../person-index.js';

/**
 * A LinkedIn recommendation between two people we hold.
 *
 * This is the only signal in the system that is not an inference. Every other edge
 * argues from co-membership — you were both at this company, in this batch, on this
 * patent — and then discounts for how many other people were there too. A
 * recommendation states the relationship outright: one person put their name to a
 * public endorsement of the other. Nobody does that for a stranger.
 *
 * It was also dead code until now. `Person.recommendations` has been populated and
 * persisted all along and nothing read it, so 391 recommendations across 67 of 120
 * Brex roster members were being discarded at the scoring stage after already
 * surviving two field-name bugs in extraction.
 *
 * Matching goes through `sameLinkedInIdentity` rather than `!==` on raw strings. A slug is the
 * only identifier a recommendation carries, and a raw comparison fails whenever the two sides
 * spell it differently — a percent-encoded name, or a profile renamed since the recommendation
 * was written. That is the same fault that broke five joins elsewhere in this codebase, and it
 * is most expensive here: a recommendation is the strongest single signal in the system. A person with no slug cannot participate — recording an
 * edge against a name would risk pairing the wrong two people, and a wrong warm
 * intro is worse than a missing one.
 */
export function findRecommendationEdges(from: Person, to: Person, cfg: ScoringConfig): Edge[] {
  if (from.linkedinSlug === null || to.linkedinSlug === null) return [];
  if (from.id === to.id) return [];

  const edges: Edge[] = [];

  const push = (direction: 'written' | 'received', entityId: string | null, textPresent: boolean): void => {
    const floor = cfg.recommendation[direction];
    edges.push({
      kind: 'recommendation',
      fromPersonId: from.id,
      toPersonId: to.id,
      probability: Math.min(cfg.edgeClamp, floor),
      factors: { floor },
      evidence: { kind: 'recommendation', direction, entityId, textPresent },
    });
  };

  // `from` wrote one FOR `to`: recorded on `from` as written, or on `to` as
  // received from `from`. Both spellings exist because the two profiles are
  // scraped independently and either side may be the one that lists it.
  for (const r of from.recommendations) {
    if (!sameLinkedInIdentity(r.counterpartySlug, to.linkedinSlug)) continue;
    push(r.direction === 'written' ? 'written' : 'received', r.entityId, r.textPresent);
  }
  for (const r of to.recommendations) {
    if (!sameLinkedInIdentity(r.counterpartySlug, from.linkedinSlug)) continue;
    // Recorded on the other person, so the direction inverts from our champion's
    // point of view.
    push(r.direction === 'written' ? 'received' : 'written', r.entityId, r.textPresent);
  }

  // The same recommendation can appear on both profiles. Deduplicate on the
  // rendered facts, keeping the strongest, so noisy-OR does not treat one
  // endorsement as two independent ones.
  const best = new Map<string, Edge>();
  for (const e of edges) {
    const ev = e.evidence;
    if (ev.kind !== 'recommendation') continue;
    const key = `${ev.direction}|${ev.entityId ?? ''}`;
    const prior = best.get(key);
    if (prior === undefined || e.probability > prior.probability) best.set(key, e);
  }
  return [...best.values()];
}
