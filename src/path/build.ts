import type { Edge, Entity, Path, Person, YearMonth } from '../types.js';
import { findEntityCandidates } from '../match/entity.js';
import { findRecommendationEdges } from '../match/recommendation.js';
import { findInternalCandidates } from '../match/internal.js';
import { scoreArtifact, scoreEntity } from '../score/entity.js';
import { scoreColleague } from '../score/colleague.js';
import type { ScoringConfig } from '../score/config.js';

/**
 * Everything `buildPaths` needs. `internal` is our own people — the possible
 * champions. `targetColleagues` is the pruned, enriched roster of the target
 * company, used both as the pool of possible bridges-to-the-target and as
 * the source of present-day co-membership for the second hop. `entity` is
 * the target company itself, needed for headcount in the colleague scorer.
 */
export interface BuildInput {
  internal: Person[];
  target: Person;
  targetColleagues: Person[];
  entity: Entity;
  now: YearMonth;
  ttlDays: number;
  cfg: ScoringConfig;
}

/**
 * Combines parallel edges between the same pair by discounted noisy-OR
 * (design §8.1): `p = 1 - Π(1 - pᵢ·wᵢ)`, weights descending because the
 * signals are correlated (a shared employer and a shared MBA cohort are not
 * two independent draws — people follow former colleagues into new
 * companies and the same programmes).
 *
 * At most `cfg.corroboration.maxEdges` edges participate, strongest first.
 * The strongest edge is returned as primary, carrying the combined
 * probability; the rest of the edges used in the combination are attached
 * as `corroborating`, and `factors.corroboratingEdges` / `factors.standalone`
 * record the count and the primary edge's own pre-combination probability.
 *
 * A single edge is returned unchanged — no `corroborating`, no additional
 * factors — since there is nothing to combine.
 */
export function combineEdges(edges: Edge[], cfg: ScoringConfig): Edge | null {
  if (edges.length === 0) return null;
  if (edges.length === 1) return edges[0]!;

  const sorted = [...edges].sort((a, b) => b.probability - a.probability);
  const used = sorted.slice(0, cfg.corroboration.maxEdges);
  const weights = cfg.corroboration.edgeWeights;

  let survivalProduct = 1;
  for (let i = 0; i < used.length; i++) {
    const edge = used[i]!;
    const w = weights[i] ?? weights[weights.length - 1] ?? 1;
    survivalProduct *= 1 - edge.probability * w;
  }
  const combined = Math.min(cfg.edgeClamp, 1 - survivalProduct);

  const primary = used[0]!;
  const corroborating = used.slice(1);

  return {
    ...primary,
    probability: combined,
    corroborating,
    factors: {
      ...primary.factors,
      corroboratingEdges: corroborating.length,
      standalone: primary.probability,
    },
  };
}

/**
 * Every shared-history edge between two people, combined into one. Routes
 * artifact candidates to `scoreArtifact` and everything else to
 * `scoreEntity` — `scoreEntity` throws on artifacts by design (design §7.3).
 * Returns `null` when the pair shares no history at all.
 */
function buildBridgeEdge(from: Person, to: Person, cfg: ScoringConfig, now: YearMonth): Edge | null {
  const candidates = findEntityCandidates(from, to, now);
  const edges = candidates.map((c) => (c.entityKind === 'artifact' ? scoreArtifact(c, cfg) : scoreEntity(c, cfg)));
  // Recommendations join the same pool, so `combineEdges` sorts them in with
  // everything else and the strongest evidence leads whatever kind it is. A public
  // endorsement outranks any inference from shared membership, which is the point.
  edges.push(...findRecommendationEdges(from, to, cfg));
  return combineEdges(edges, cfg);
}

/** `-Σ log(p)` over a path's edges. Ranking by the product of probabilities
 * is exactly shortest-path once expressed this way (design §8): a strong
 * one-hop (`0.7`) beats a decent two-hop (`0.6 × 0.6 = 0.36`) with no
 * hand-tuned hop penalty, and relaxing the hop cap later does not change
 * the algorithm.
 */
export function pathCost(p: Path): number {
  return -p.edges.reduce((sum, e) => sum + Math.log(e.probability), 0);
}

/**
 * Builds every 1-hop and 2-hop path from `internal` to `target`.
 *
 * - **1-hop:** one of our people bridges directly to the target via shared
 *   history (a shared employer, an MBA cohort, a patent).
 * - **2-hop:** one of our people bridges to a target-company colleague via
 *   shared history, and that colleague reaches the target through present-day
 *   co-membership at the target company. The second hop is deliberately
 *   restricted to intra-target-company co-membership (design §2) — a generic
 *   second hop through a third company needs orders of magnitude more data
 *   and produces introductions nobody will make.
 *
 * Self-paths, paths through the target as an intermediate, and paths through
 * a departed colleague (no ongoing affiliation) never appear, because
 * `findEntityCandidates` and `findInternalCandidates` already exclude them.
 *
 * At most one path is kept per (origin, via) pair — the strongest — since
 * `combineEdges` folds every parallel overlap between that pair into one
 * edge rather than discarding the weaker ones. Sorted by score descending.
 */
export function buildPaths(input: BuildInput): Path[] {
  const { internal, target, targetColleagues, entity, now, ttlDays, cfg } = input;
  const paths: Path[] = [];

  // One-hop: our person -> target, direct shared history.
  for (const person of internal) {
    if (person.id === target.id) continue;
    const edge = buildBridgeEdge(person, target, cfg, now);
    if (!edge) continue;
    paths.push({ score: edge.probability, edges: [edge] });
  }

  // Two-hop: our person -> target-company colleague (shared history) ->
  // target (present-day co-membership).
  for (const person of internal) {
    if (person.id === target.id) continue;
    for (const colleague of targetColleagues) {
      if (colleague.id === target.id) continue;
      if (colleague.id === person.id) continue;

      const bridgeEdge = buildBridgeEdge(person, colleague, cfg, now);
      if (!bridgeEdge) continue;

      const internalCandidates = findInternalCandidates([colleague], target, entity, { now, ttlDays });
      if (internalCandidates.length === 0) continue;
      const secondEdge = scoreColleague(internalCandidates[0]!, cfg, now);

      paths.push({
        score: bridgeEdge.probability * secondEdge.probability,
        edges: [bridgeEdge, secondEdge],
      });
    }
  }

  paths.sort((a, b) => b.score - a.score);
  return paths;
}
