import { readFileSync } from 'node:fs';
import type { EntityKind } from './types.js';

export type AliasMap = Record<string, string>;

/**
 * Legal-form suffixes stripped from the tail of a company name. Only removed
 * when trailing, so "Incorporated Research" keeps its first word.
 */
const LEGAL_SUFFIXES = [
  'private limited', 'pvt ltd', 'pvt limited',
  'gmbh', 'ag', 'sa', 'sas', 'bv', 'nv', 'oy', 'ab', 'as',
  'plc', 'llc', 'llp', 'lp', 'ltd', 'limited',
  'incorporated', 'inc', 'corporation', 'corp', 'company', 'co',
  'holdings', 'group',
];

/**
 * LinkedIn placeholder employers, which are not entities at all.
 *
 * "Self-employed" is a dropdown option, not a company, so two people who both
 * picked it share no history whatsoever — yet it resolves to one entity id and
 * matches like any employer. A real tier-2 run surfaced three separate candidates
 * bridging on `Self-employed`. They scored low enough not to show, but the size is
 * unknowable (there is no company to count), so the neutral size factor applies,
 * and at a plausible date overlap this would clear the display floor and present
 * pure noise as shared history.
 *
 * "Stealth" and "Stealth Startup" belong here for the same reason: they name no
 * company, and two founders in stealth are not colleagues.
 *
 * Matched after `normalizeEntityName`, so punctuation and legal suffixes are
 * already gone by the time these strings are compared.
 */
const PLACEHOLDER_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'self employed',
  'self employment',
  'self',
  'freelance',
  'freelancer',
  'independent',
  'independent consultant',
  'independent contractor',
  'unemployed',
  'career break',
  'sabbatical',
  'personal',
  'personal projects',
  'side projects',
  'various',
  'various clients',
  'multiple',
  'confidential',
  'private',
  'undisclosed',
  'none',
  'n a',
  'retired',
  'student',
  'stealth',
  'stealth startup',
  'stealth mode',
  'stealth mode startup',
]);

/**
 * True when a name is a placeholder rather than an organisation. Callers skip the
 * affiliation entirely: keeping it would add a matchable entity that carries no
 * information, and dropping it loses nothing, since affiliations exist here only
 * to be matched.
 */
export function isPlaceholderEntityName(raw: string): boolean {
  return PLACEHOLDER_ENTITY_NAMES.has(normalizeEntityName(raw));
}

/**
 * Common TLDs stripped when a company name is written as its domain. Verified
 * live: Deepak Uppal's profile writes Salesforce as `salesforce.com`, which
 * normalized to `salesforcecom` and split from every colleague who wrote
 * `Salesforce`. Applied before punctuation is flattened, since afterwards the dot
 * is gone and `salesforcecom` is indistinguishable from a real word.
 */
const NAME_AS_DOMAIN = /\.(com|io|ai|co|net|org|dev|app|so|xyz|me|inc)$/;

export function normalizeEntityName(raw: string): string {
  let s = raw.toLowerCase().trim();
  // Only when the whole name is one domain-like token: "Booking.com" -> "booking",
  // while "Acme.com Holdings Ltd" keeps its structure for the suffix rules below.
  if (!/\s/.test(s)) s = s.replace(NAME_AS_DOMAIN, '');
  // Periods are dropped outright (not replaced with a space) so abbreviations
  // like "J.P." collapse to "jp" rather than splitting into "j p". Other
  // punctuation (commas, ampersands, apostrophes, ...) acts as a word
  // separator and becomes a space.
  s = s.replace(/\./g, '');
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();

  // Strip trailing legal suffixes repeatedly: "zed pvt ltd" → "zed".
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of LEGAL_SUFFIXES) {
      if (s === suffix) break;
      if (s.endsWith(' ' + suffix)) {
        s = s.slice(0, -(suffix.length + 1)).trim();
        changed = true;
      }
    }
  }
  return s;
}

function normalizeDomain(d: string): string {
  return d
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .replace(/\/+$/, '');
}

const unresolved = new Set<string>();

/** Names that fell through to name-hashing. Review these to grow the alias map. */
export function recordUnresolved(name: string): void {
  unresolved.add(name);
}

export function drainUnresolved(): string[] {
  const out = [...unresolved];
  unresolved.clear();
  return out;
}

/** Separates a child entity's kind and parent id from its label. */
/** Separator between a child entity's parent id and its label. */
export const CHILD_SEP = '|';

/**
 * Canonical id for any entity kind. Ids are kind-prefixed so a company and a
 * school sharing a name can never collide — conflating them would silently merge
 * two unrelated entities and manufacture edges between strangers.
 *
 * For companies, resolution is domain, then alias, then normalized name. Domains
 * are only consulted for companies: a school's web domain is not a reliable
 * identity, and using one would split MIT from its own alias entry.
 */
export function resolveEntityId(
  kind: EntityKind,
  input: { name: string; domain?: string | null },
  aliases: AliasMap,
): string {
  if (kind === 'company' && input.domain) {
    const d = normalizeDomain(input.domain);
    if (d) return `company:domain:${d}`;
  }
  const norm = normalizeEntityName(input.name);
  const hit = aliases[norm];
  // Alias values are fully-formed prefixed ids, returned verbatim — but only when
  // the alias is for the kind being asked about. One alias file serves every kind
  // and is keyed by name alone, so without this guard a school that happens to
  // share a company's name would resolve to that company and manufacture edges
  // between people who have nothing in common.
  if (hit && hit.startsWith(`${kind}:`)) return hit;
  recordUnresolved(norm);
  return `${kind}:name:${norm}`;
}

/**
 * Id for an entity nested inside another: a team inside a company, a rotational
 * cohort inside a company, a degree programme inside a school.
 *
 * The kind is part of the id because a unit and a cohort can share a label —
 * "APM 2017" could name either — and conflating a standing team with a dated
 * intake would give both the wrong size.
 */
export function childEntityId(parentId: string, kind: EntityKind, label: string): string {
  // Child entities nest exactly one level: a unit or cohort belongs to a company
  // or school, never to another unit. parentOf splits on the first separator, so
  // a two-level id would silently yield a truncated parent.
  if (parentId.includes(CHILD_SEP)) {
    throw new Error(`childEntityId: parent is already a child entity: ${parentId}`);
  }
  return `${kind}:${parentId}${CHILD_SEP}${normalizeEntityName(label)}`;
}

/**
 * The parent id of a child entity, or null for a top-level one. The parent id
 * contains colons of its own, so this strips only the leading kind prefix and
 * everything from the separator onward.
 */
export function parentOf(entityId: string): string | null {
  const sepIdx = entityId.indexOf(CHILD_SEP);
  if (sepIdx < 0) return null;
  const beforeSep = entityId.slice(0, sepIdx);
  const firstColon = beforeSep.indexOf(':');
  if (firstColon < 0) return null;
  return beforeSep.slice(firstColon + 1);
}

export function loadAliases(path: string): AliasMap {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`alias file ${path} must be a JSON object`);
  }
  const out: AliasMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== 'string') throw new Error(`alias ${k} must map to a string`);
    out[normalizeEntityName(k)] = v;
  }
  return out;
}
