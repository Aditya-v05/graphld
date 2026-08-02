import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { previewTargetCsv } from '../../src/web/csv-preview.js';

const REAL = 'devin-factory-users-merged.csv';

describe('previewTargetCsv', () => {
  it('counts data rows, not the header', () => {
    const p = previewTargetCsv('name,linkedin\nA,https://x/a\nB,https://x/b\n');
    expect(p.totalRows).toBe(2);
    expect(p.withLinkedIn).toBe(2);
  });

  it('names the column it matched, so a wrong guess is visible', () => {
    expect(previewTargetCsv('Name,LinkedIn Url\nA,x\n').linkedInColumn).toBe('LinkedIn Url');
    expect(previewTargetCsv('Name,Profile URL\nA,x\n').linkedInColumn).toBe('Profile URL');
  });

  it('separates rows that carry no LinkedIn url — only those can be looked up', () => {
    const p = previewTargetCsv('name,linkedin\nA,https://x/a\nB,\nC,https://x/c\n');
    expect(p.totalRows).toBe(3);
    expect(p.withLinkedIn).toBe(2);
  });

  it('reports a file it cannot use rather than counting zero silently', () => {
    const p = previewTargetCsv('name,company\nA,Acme\n');
    expect(p.malformed).toBe(true);
    expect(p.linkedInColumn).toBeNull();
  });

  it('handles quoted commas without miscounting columns', () => {
    const p = previewTargetCsv('name,title,linkedin\n"Smith, John","VP, Eng",https://x/j\n');
    expect(p.withLinkedIn).toBe(1);
  });

  it('tolerates CRLF, blank lines and a missing trailing newline', () => {
    const p = previewTargetCsv('name,linkedin\r\nA,https://x/a\r\n\r\nB,https://x/b');
    expect(p.totalRows).toBe(2);
  });

  it('is empty rather than broken on an empty file', () => {
    const p = previewTargetCsv('');
    expect(p.totalRows).toBe(0);
    expect(p.malformed).toBe(true);
  });

  /**
   * The point of the module. The gate needs a number; it does not need the people. Anything
   * returned here ends up in browser memory, so it must be integers and column names only.
   */
  it('returns no personal data at all — only counts and column names', () => {
    const p = previewTargetCsv(
      'name,email,linkedin\nAnirudh Kanukuntla,a@goldman.com,https://x/a\n',
    );
    const json = JSON.stringify(p);
    expect(json).not.toContain('Anirudh');
    expect(json).not.toContain('a@goldman.com');
    expect(json).not.toContain('https://x/a');
    expect(p.withLinkedIn).toBe(1);
  });

  it('notices an email column without reading a value from it', () => {
    const p = previewTargetCsv('name,Work Email,linkedin\nA,a@b.com,https://x/a\n');
    expect(p.emailColumns).toEqual(['Work Email']);
    expect(JSON.stringify(p)).not.toContain('a@b.com');
  });
});

describe.runIf(existsSync(REAL))('against the real target list', () => {
  const text = readFileSync(REAL, 'utf8');

  it('agrees with the pipeline about how many rows are usable', () => {
    const p = previewTargetCsv(text);
    // The run reported 4,426 rows with a url and 0 skipped.
    expect(p.totalRows).toBe(4426);
    expect(p.withLinkedIn).toBe(4426);
    expect(p.malformed).toBe(false);
  });

  it('leaks nothing from a file full of real people', () => {
    const p = previewTargetCsv(text);
    const json = JSON.stringify(p);
    expect(json).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(json).not.toContain('linkedin.com/in/');
  });
});
