import type { Entity } from '../types.js';
import { normalizeEntityName, type AliasMap } from '../entities.js';

/**
 * Bridge Apollo's domain-derived company ids onto HarvestAPI's name-derived ones.
 *
 * The two providers resolve the same employer differently. Apollo supplies a
 * domain, so `resolveEntityId` produces `company:domain:ourco.com`. A scraped
 * HarvestAPI position frequently carries no domain at all, so the same employer
 * falls back to `company:name:ourco`.
 *
 * Left alone that splits one company into two entities, and because Harvest wins
 * the merge, the surviving affiliation keeps the name-derived id — which then
 * misses the `Entity` map built from Apollo's firmographics. `estimateSizes` finds
 * no entity, leaves `sizeEst` null, and every affiliation at that employer drops
 * into the unknown-size bucket. Since `sizeEst` is the term scoring discriminates
 * on almost entirely, that quietly flattens the ranking: a 12-person startup and a
 * 50,000-person bank stop being distinguishable.
 *
 * The fix uses the alias mechanism as designed rather than changing either
 * normalizer. Apollo runs first and discovers entities with real domains; we
 * register each one's normalized name as an alias for its domain id, then hand the
 * augmented map to Harvest normalization. Both providers then land on the same id
 * for a shared employer even when Harvest never sees a domain.
 *
 * Returns a new map — the caller's alias dictionary is loaded once and reused
 * across lookups, so it is not mutated.
 */
export function bridgeEntityAliases(base: AliasMap, discovered: Entity[]): AliasMap {
  const out: AliasMap = { ...base };

  for (const entity of discovered) {
    // Only domain-derived company ids are worth bridging. A name-derived id is
    // already what Harvest would produce, and other entity kinds never collide
    // this way because Harvest resolves those from their own labels.
    if (entity.kind !== 'company') continue;
    if (!entity.id.startsWith('company:domain:')) continue;

    const key = normalizeEntityName(entity.name);
    if (key === '') continue;

    // An explicit alias-file entry is a human decision and outranks a discovered
    // one, so never overwrite what is already present.
    if (out[key] === undefined) out[key] = entity.id;
  }

  return out;
}
