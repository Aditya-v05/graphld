import { describe, it, expect } from 'vitest';
import { matchAccelerator, parseBatchLabel } from '../../src/normalize/accelerator.js';

describe('matchAccelerator', () => {
  it('recognizes the spellings profiles actually use', () => {
    expect(matchAccelerator('Y Combinator')?.name).toBe('Y Combinator');
    expect(matchAccelerator('YCombinator')?.name).toBe('Y Combinator');
    expect(matchAccelerator('YC')?.name).toBe('Y Combinator');
    expect(matchAccelerator('500 Startups')?.name).toBe('500 Global');
    expect(matchAccelerator('Techstars')?.name).toBe('Techstars');
  });

  it('gives the alumni body a large size, so the bare accelerator scores low', () => {
    // "We both did YC" is close to worthless — tens of thousands of alumni. The
    // size is what makes that edge weak instead of landing in the neutral
    // unknown-size bucket and scoring like a mid-sized company.
    expect(matchAccelerator('Y Combinator')!.alumniSizeEst).toBeGreaterThan(5000);
  });

  it('does not match a company that merely contains the word', () => {
    // The two-letter keys would be dangerous as substrings.
    expect(matchAccelerator('Antler Engineering')).toBeNull();
    expect(matchAccelerator('YC Motors Pvt Ltd')).toBeNull();
    expect(matchAccelerator('Efficient Systems')).toBeNull();
    expect(matchAccelerator('')).toBeNull();
    expect(matchAccelerator(null)).toBeNull();
  });
});

describe('parseBatchLabel', () => {
  it("reads YC's own form", () => {
    expect(parseBatchLabel('W21')).toBe('W21');
    expect(parseBatchLabel('S22')).toBe('S22');
    expect(parseBatchLabel('Founder, W21')).toBe('W21');
    expect(parseBatchLabel('YC W23')).toBe('W23');
  });

  it('canonicalizes two- and four-digit years to one batch', () => {
    // W2021 and W21 name the same batch and must be the same entity.
    expect(parseBatchLabel('W2021')).toBe('W21');
    expect(parseBatchLabel('Winter 2021')).toBe('W21');
    expect(parseBatchLabel('winter 21')).toBe('W21');
  });

  it('reads season-word forms', () => {
    expect(parseBatchLabel('Summer 2022')).toBe('S22');
    expect(parseBatchLabel('Fall 2019')).toBe('F19');
  });

  it('reads generic batch and cohort labels', () => {
    expect(parseBatchLabel('Batch 12')).toBe('BATCH 12');
    expect(parseBatchLabel('Cohort #5')).toBe('BATCH 5');
  });

  it('takes the first field that carries a label', () => {
    expect(parseBatchLabel(null, 'Y Combinator', 'S21')).toBe('S21');
    expect(parseBatchLabel('Y Combinator', null, undefined)).toBeNull();
  });

  it('returns null rather than inventing a batch', () => {
    for (const s of ['Y Combinator', 'Founder', '', null, undefined, 'Techstars Accelerator']) {
      expect(parseBatchLabel(s)).toBeNull();
    }
  });

  it('does not read a stray number as a batch', () => {
    // A four-digit year alone is not a batch label; without a season it says
    // nothing about which cohort.
    expect(parseBatchLabel('2021')).toBeNull();
    expect(parseBatchLabel('Software Engineer 2')).toBeNull();
  });
});
