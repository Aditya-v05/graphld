import { describe, it, expect } from 'vitest';
import type { RankedResult } from '../../src/path/rank.js';
import {
  formatMonths,
  renderEdge,
  renderPath,
  renderResult,
  summarizeEvidence,
} from '../../src/path/render.js';
import { artifactEvidence, colleagueEvidence, edge, entityEvidence } from './fixtures.js';

describe('formatMonths', () => {
  it('spells out the unit, singular and plural', () => {
    expect(formatMonths(1)).toBe('1 month');
    expect(formatMonths(26)).toBe('26 months');
    expect(formatMonths(0)).toBe('0 months');
  });
});

describe('summarizeEvidence — the window is the overlap, not two start years', () => {
  // `fromYear`/`toYear` are each PERSON's own start year, two unrelated numbers. Joining them
  // with an en dash produced output that read as a date range and was not one: "2015–2007",
  // "2026–2003", and a genuine 138-month overlap rendered as "2008–2009 (138 months
  // overlap)". The arithmetic was right every time; only the label lied.
  it('never prints a backwards range when the two joined in different orders', () => {
    const line = summarizeEvidence(entityEvidence({
      fromYear: 2015, toYear: 2007, months: 63,
      overlapFrom: { year: 2015, month: 3 }, overlapTo: { year: 2020, month: 6 },
    }));
    expect(line).not.toContain('2015–2007');
    expect(line).toContain('2015–2020');
    expect(line).toContain('63 months');
  });

  it('states a long overlap with a window that can contain it', () => {
    const line = summarizeEvidence(entityEvidence({
      fromYear: 2008, toYear: 2009, months: 138,
      overlapFrom: { year: 2009, month: 11 }, overlapTo: { year: 2021, month: 5 },
    }));
    expect(line).toContain('2009–2021');
    expect(line).toContain('138 months');
    expect(line).not.toContain('2008–2009');
  });

  it('omits the window rather than inventing one when there is no overlap', () => {
    const line = summarizeEvidence(entityEvidence({
      months: 0, gapMonths: 64, fromYear: 2013, toYear: 2007,
      overlapFrom: null, overlapTo: null,
    }));
    expect(line).toContain('sequential');
    expect(line).toContain('64 months apart');
    expect(line).not.toContain('2013–2007');
  });
});

describe('summarizeEvidence — entity variant', () => {
  it('shows raw roles, size, and the SHARED WINDOW with month count for a real overlap', () => {
    const line = summarizeEvidence(entityEvidence());
    expect(line).toContain('Acme Corp');
    expect(line).toContain('~45 people');
    expect(line).toContain('2018–2020');
    expect(line).toContain('26 months');
    expect(line).toContain('Senior Engineer');
    expect(line).toContain('Engineering Manager');
  });

  it('marks a sequential (non-overlapping) pair and its gap, distinct from a simultaneous one', () => {
    const sequential = summarizeEvidence(entityEvidence({ months: 0, gapMonths: 14 }));
    expect(sequential.toLowerCase()).toContain('sequential');
    expect(sequential).toContain('14 months');

    const simultaneous = summarizeEvidence(entityEvidence({ months: 12, gapMonths: 0 }));
    expect(simultaneous.toLowerCase()).not.toContain('sequential');
  });

  it('marks an untimed affiliation rather than fabricating a date range', () => {
    const line = summarizeEvidence(entityEvidence({ months: 0, gapMonths: 0, fromYear: null, toYear: null }));
    expect(line.toLowerCase()).toContain('untimed');
  });

  it('flags low interval confidence', () => {
    const confident = summarizeEvidence(entityEvidence({ intervalConfidence: 1 }));
    expect(confident.toLowerCase()).not.toContain('low-confidence');

    const unsure = summarizeEvidence(entityEvidence({ intervalConfidence: 0.4 }));
    expect(unsure.toLowerCase()).toContain('low-confidence');
  });

  it('surfaces sizeBasis so a cohort-derived size reads differently from an aged-headcount one', () => {
    const cohort = summarizeEvidence(entityEvidence({ sizeBasis: 'title_cohort' }));
    expect(cohort).toContain('title_cohort');

    const aged = summarizeEvidence(entityEvidence({ sizeBasis: 'headcount_aged' }));
    expect(aged).toContain('headcount_aged');
  });
});

describe('summarizeEvidence — artifact variant', () => {
  it('names the artifact kind and entity', () => {
    const patent = summarizeEvidence(artifactEvidence({ artifactKind: 'patent' }));
    expect(patent).toContain('Co-inventors');
    expect(patent).toContain('US Patent 1,234,567');

    const pub = summarizeEvidence(artifactEvidence({ artifactKind: 'publication', entityName: 'A Paper' }));
    expect(pub).toContain('Co-authors');
    expect(pub).toContain('A Paper');
  });
});

describe('summarizeEvidence — colleague variant', () => {
  it('shows headcount and both raw roles', () => {
    const line = summarizeEvidence(colleagueEvidence());
    expect(line).toContain('Target Co');
    expect(line).toContain('500 people');
    expect(line).toContain('VP Marketing');
    expect(line).toContain('VP Sales');
  });

  it('surfaces stale roster data with its fetch date', () => {
    const fresh = summarizeEvidence(colleagueEvidence({ stale: false }));
    expect(fresh.toLowerCase()).not.toContain('stale');
    expect(fresh).toContain('2026-07-20');

    const stale = summarizeEvidence(colleagueEvidence({ stale: true }));
    expect(stale.toLowerCase()).toContain('stale');
    expect(stale).toContain('2026-07-20');
  });
});

describe('renderEdge — corroboration', () => {
  it('adds a brief additional line per corroborating overlap', () => {
    const corroborating = edge({
      probability: 0.4,
      evidence: entityEvidence({ entityId: 'school:mit', entityName: 'MIT MBA 2016', entityKind: 'program' }),
    });
    const primary = edge({ probability: 0.75, corroborating: [corroborating] });
    const lines = renderEdge(primary, new Map());
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('MIT MBA 2016');
  });

  it('emits a single line for an edge with no corroboration', () => {
    const lines = renderEdge(edge(), new Map());
    expect(lines).toHaveLength(1);
  });

  it('uses the name lookup, falling back to the id when absent', () => {
    const names = new Map([['from', 'Dev Sharma'], ['to', 'Priya Nair']]);
    const lines = renderEdge(edge({ fromPersonId: 'from', toPersonId: 'to' }), names);
    expect(lines[0]).toContain('Dev Sharma');
    expect(lines[0]).toContain('Priya Nair');

    const fallback = renderEdge(edge({ fromPersonId: 'unknown-id', toPersonId: 'to' }), names);
    expect(fallback[0]).toContain('unknown-id');
  });
});

describe('renderPath and renderResult — determinism', () => {
  const names = new Map([
    ['our-1', 'Dev Sharma'],
    ['colleague-1', 'Priya Nair'],
    ['target', 'Sarah Chen'],
  ]);

  const path = {
    score: 0.61,
    edges: [
      edge({ fromPersonId: 'our-1', toPersonId: 'colleague-1', probability: 0.75 }),
      edge({
        fromPersonId: 'colleague-1',
        toPersonId: 'target',
        probability: 0.81,
        evidence: colleagueEvidence(),
        kind: 'colleague',
      }),
    ],
  };

  it('renders identical output across repeated calls', () => {
    const a = renderPath(path, names);
    const b = renderPath(path, names);
    expect(a).toBe(b);
  });

  it('includes the score and the name chain', () => {
    const rendered = renderPath(path, names);
    expect(rendered).toContain('0.61');
    expect(rendered).toContain('Dev Sharma');
    expect(rendered).toContain('Priya Nair');
    expect(rendered).toContain('Sarah Chen');
  });
});

describe('renderResult', () => {
  const names = new Map([['champ-1', 'Dev Sharma'], ['champ-2', 'Alex Kim'], ['target', 'Sarah Chen']]);

  it('leads with the champion count', () => {
    const result: RankedResult = {
      shown: [
        { score: 0.7, edges: [edge({ fromPersonId: 'champ-1', toPersonId: 'target' })] },
        { score: 0.6, edges: [edge({ fromPersonId: 'champ-2', toPersonId: 'target' })] },
      ],
      collapsed: [],
      totalConsidered: 2,
      championCount: 2,
    };
    const rendered = renderResult(result, names);
    expect(rendered.startsWith('2 champions')).toBe(true);
  });

  it('lists collapsed groups with their counts', () => {
    const result: RankedResult = {
      shown: [{ score: 0.7, edges: [edge({ fromPersonId: 'champ-1', toPersonId: 'target' })] }],
      collapsed: [{ entityId: 'company:domain:accenture.com', entityName: 'Accenture', count: 40, topScore: 0.1 }],
      totalConsidered: 41,
      championCount: 1,
    };
    const rendered = renderResult(result, names);
    expect(rendered).toContain('40');
    expect(rendered).toContain('Accenture');
  });

  it('says plainly there is no strong path when nothing is shown', () => {
    const result: RankedResult = { shown: [], collapsed: [], totalConsidered: 0, championCount: 0 };
    const rendered = renderResult(result, names);
    expect(rendered.toLowerCase()).toContain('no strong path');
  });

  it('is deterministic across repeated calls', () => {
    const result: RankedResult = {
      shown: [{ score: 0.7, edges: [edge({ fromPersonId: 'champ-1', toPersonId: 'target' })] }],
      collapsed: [],
      totalConsidered: 1,
      championCount: 1,
    };
    expect(renderResult(result, names)).toBe(renderResult(result, names));
  });
});
