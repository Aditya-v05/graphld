import type { Person, Seniority } from '../types.js';
import { seniorityTier } from '../types.js';
import { findOngoingAffiliation } from '../match/internal.js';

/** A person with nothing to enrich against — no LinkedIn identifier at all. */
function hasLinkedin(person: Person): boolean {
  return person.linkedinSlug !== null || person.linkedinUrlRaw !== null;
}

interface Candidate {
  person: Person;
  tier: number;
}

/**
 * Deep enrichment is the expensive provider call, so it never runs on a full
 * roster. Cuts a roster of potentially thousands down to the people worth
 * paying to enrich: the target, plus roster members currently at `entityId`
 * who are either senior enough to matter on their own or share the target's
 * function.
 *
 * The target always occupies one of `opts.maxEnrich` slots. Eligible people
 * beyond the remaining slots are counted in `skipped` rather than silently
 * dropped — a cap that hides its own existence reads as "we checked
 * everyone" when it did not.
 */
export function pruneRoster(
  roster: Person[],
  target: Person,
  entityId: string,
  opts: { seniorityFloor: Seniority; maxEnrich: number },
): { shortlist: Person[]; skipped: number } {
  const targetAffiliation = findOngoingAffiliation(target, entityId);
  const targetFunction = targetAffiliation?.function?.value ?? null;
  const floorTier = seniorityTier(opts.seniorityFloor);

  const eligible: Candidate[] = [];
  for (const person of roster) {
    if (person.id === target.id) continue; // never duplicate the target
    if (!hasLinkedin(person)) continue; // nothing to enrich

    // Ongoing affiliation only — an ended one means they've left, and
    // findOngoingAffiliation excludes it.
    const affiliation = findOngoingAffiliation(person, entityId);
    if (!affiliation) continue;

    const seniorityValue = affiliation.seniority?.value ?? null;
    const tier = seniorityValue !== null ? seniorityTier(seniorityValue) : -1;
    const meetsFloor = seniorityValue !== null && tier >= floorTier;

    const functionValue = affiliation.function?.value ?? null;
    const sameFunction = targetFunction !== null && functionValue === targetFunction;

    if (!meetsFloor && !sameFunction) continue;

    eligible.push({ person, tier });
  }

  // Most senior first, so a cap keeps the people most likely to matter.
  eligible.sort((a, b) => b.tier - a.tier);

  const remainingSlots = Math.max(0, opts.maxEnrich - 1);
  const kept = eligible.slice(0, remainingSlots).map((c) => c.person);
  const skipped = Math.max(0, eligible.length - remainingSlots);

  return { shortlist: [target, ...kept], skipped };
}
