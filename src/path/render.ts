import type { Edge, EdgeEvidence, Path } from '../types.js';
import type { RankedResult } from './rank.js';

/**
 * Person id -> display name. `Edge` and `Path` carry only ids (design's
 * canonical shapes have no room for a denormalized name), so rendering a
 * human-readable chain needs this lookup from the caller, who already has
 * the `Person` records the ids came from. A missing id falls back to the
 * id itself rather than throwing — rendering must never fail on a gap in
 * the lookup.
 */
export type NameLookup = Map<string, string>;

/** Below this, an interval's dating is imprecise enough to flag (design §5, "Intervals are honest about unknowns"). */
const LOW_CONFIDENCE_THRESHOLD = 0.95;

function displayName(id: string, names: NameLookup): string {
  return names.get(id) ?? id;
}

/** `"1 month"` / `"26 months"` — always the unit spelled out, never abbreviated. */
export function formatMonths(months: number): string {
  return months === 1 ? '1 month' : `${months} months`;
}

/**
 * The window two people actually shared.
 *
 * `fromYear`/`toYear` on the evidence are each PERSON's own start year — two unrelated
 * numbers — and joining them with an en dash produced output that read as a date range and
 * was not one: "2015–2007", "2026–2003", and a genuine 138-month overlap shown as
 * "2008–2009 (138 months overlap)". The arithmetic was right every time; the label lied.
 */
function formatOverlapWindow(
  from: { year: number; month?: number | null } | null | undefined,
  to: { year: number; month?: number | null } | null | undefined,
): string | null {
  if (from === null || from === undefined || to === null || to === undefined) return null;
  return from.year === to.year ? `${from.year}` : `${from.year}–${to.year}`;
}

/**
 * Each person's own start year, stated as two facts.
 *
 * Never an en-dashed range: these are two unrelated numbers, and pretending otherwise
 * produced "2015–2007", "2026–2003" and "2025–2022" on edges with no overlap at all.
 */
function startedIn(fromYear: number | null, toYear: number | null): string {
  if (fromYear === null && toYear === null) return '';
  return ` (joined ${fromYear ?? '?'} and ${toYear ?? '?'})`;
}

function summarizeEntityEvidence(e: Extract<EdgeEvidence, { kind: 'entity' }>): string {
  const parts: string[] = [];
  parts.push(`Both at ${e.entityName}`);

  const sizePart =
    e.sizeEst !== null
      ? `~${e.sizeEst} people${e.sizeBasis ? ` (${e.sizeBasis})` : ''}`
      : 'size unknown';
  parts.push(sizePart);

  const untimed = e.fromYear === null && e.toYear === null;
  if (untimed) {
    parts.push('untimed affiliation — no known dates on either side');
  } else if (e.months > 0) {
    // The real shared window when we have it; otherwise say whose year is whose rather than
    // implying a range that does not exist.
    const window = formatOverlapWindow(e.overlapFrom, e.overlapTo);
    parts.push(window !== null
      ? `${window} (${formatMonths(e.months)} overlap)`
      : `${formatMonths(e.months)} overlap`);
  } else if (e.gapMonths > 0) {
    parts.push(
      // No overlap, so there is no shared window to name. Each person's own start year is
      // reported explicitly as two numbers, never joined as a range.
      `sequential, not simultaneous — ${formatMonths(e.gapMonths)} apart${startedIn(e.fromYear, e.toYear)}`,
    );
  } else {
    // Neither an overlap nor a computable separation — dates exist but say nothing about
    // co-presence. Report each person's own start year as two facts. Joining them here was
    // the last surviving instance of the same mistake, and it printed "2026–2024" and
    // "2025–2022" on edges with no overlap at all.
    parts.push(`no measurable overlap${startedIn(e.fromYear, e.toYear)}`);
  }

  if (!untimed && e.intervalConfidence < LOW_CONFIDENCE_THRESHOLD) {
    parts.push('low-confidence dates');
  }

  parts.push(`${e.fromRole} / ${e.toRole}`);

  return parts.join(' · ');
}

function summarizeArtifactEvidence(e: Extract<EdgeEvidence, { kind: 'artifact' }>): string {
  const label =
    e.artifactKind === 'patent' ? 'Co-inventors' : e.artifactKind === 'publication' ? 'Co-authors' : 'Collaborators';
  const yearPart = e.year !== null ? ` (${e.year})` : '';
  return `${label} on ${e.entityName}${yearPart}`;
}

function summarizeColleagueEvidence(e: Extract<EdgeEvidence, { kind: 'colleague' }>): string {
  const parts: string[] = [];
  parts.push(`Colleagues at ${e.entityName}`);
  parts.push(e.headcount !== null ? `${e.headcount} people` : 'headcount unknown');
  parts.push(`${e.fromRole} / ${e.toRole}`);
  parts.push(e.stale ? `roster fetched ${e.rosterFetchedAt} (stale)` : `roster fetched ${e.rosterFetchedAt}`);
  return parts.join(' · ');
}

/**
 * A recommendation names no entity and has no interval, so the line says what
 * actually happened and nothing more. Direction matters to the reader: a champion
 * who WROTE the recommendation chose to vouch, which is a stronger basis for asking
 * them for an introduction than having been vouched for.
 */
function summarizeRecommendationEvidence(e: Extract<EdgeEvidence, { kind: 'recommendation' }>): string {
  const parts: string[] = [];
  parts.push(
    e.direction === 'written'
      ? 'Wrote a LinkedIn recommendation for them'
      : 'Received a LinkedIn recommendation from them',
  );
  if (e.entityId !== null) parts.push(`while at ${e.entityId}`);
  if (!e.textPresent) parts.push('no text');
  return parts.join(' · ');
}

/**
 * One deterministic, human-readable line per edge evidence variant. Never
 * generated text — identical input always yields identical output. This is
 * the piece the rep actually reads; the score is only sort order (design
 * §9).
 */
export function summarizeEvidence(evidence: EdgeEvidence): string {
  switch (evidence.kind) {
    case 'entity':
      return summarizeEntityEvidence(evidence);
    case 'artifact':
      return summarizeArtifactEvidence(evidence);
    case 'recommendation':
      return summarizeRecommendationEvidence(evidence);
    case 'colleague':
      return summarizeColleagueEvidence(evidence);
  }
}

/**
 * One or more lines for a single edge: the primary evidence line, prefixed
 * with who-to-who, followed by one brief additional line per corroborating
 * overlap (design §8.1) — the MBA cohort that corroborates the shared
 * Stripe stint, not just its strongest overlap.
 */
export function renderEdge(edge: Edge, names: NameLookup): string[] {
  const fromName = displayName(edge.fromPersonId, names);
  const toName = displayName(edge.toPersonId, names);
  const lines = [`${fromName} → ${toName}: ${summarizeEvidence(edge.evidence)}`];
  for (const corroborating of edge.corroborating ?? []) {
    lines.push(`    + also: ${summarizeEvidence(corroborating.evidence)}`);
  }
  return lines;
}

/**
 * The full rendering of one path: a header line with its score and the
 * chain of names, followed by each edge's evidence, indented.
 */
export function renderPath(path: Path, names: NameLookup): string {
  const ids = [path.edges[0]!.fromPersonId, ...path.edges.map((e) => e.toPersonId)];
  const chain = ids.map((id) => displayName(id, names)).join(' → ');
  const header = `${path.score.toFixed(2)}  ${chain}`;
  const body = path.edges.flatMap((edge) => renderEdge(edge, names).map((line) => `  ${line}`));
  return [header, ...body].join('\n');
}

/**
 * The whole rendered result: leads with the champion count, because
 * plurality of askers is the product's actual strength (design §8.1), then
 * every shown path, then the collapsed below-floor groups with their
 * counts. An empty result says plainly that there is no strong path,
 * rather than returning nothing or something misleadingly thin (design §9).
 */
export function renderResult(result: RankedResult, names: NameLookup): string {
  if (result.shown.length === 0) {
    return 'No strong path into this account.';
  }

  const lines: string[] = [];
  lines.push(`${result.championCount} champion${result.championCount === 1 ? '' : 's'} can help.`);
  lines.push('');

  for (const path of result.shown) {
    lines.push(renderPath(path, names));
    lines.push('');
  }

  if (result.collapsed.length > 0) {
    lines.push('Also, below the display floor:');
    for (const group of result.collapsed) {
      lines.push(`  ${group.count} weak match${group.count === 1 ? '' : 'es'} via ${group.entityName}`);
    }
  }

  return lines.join('\n').trimEnd();
}
