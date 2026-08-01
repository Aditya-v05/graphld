import { describe, it, expect } from 'vitest';
import { apolloDepartment, teamQueries } from '../../src/pipeline/team-slice.js';

describe('teamQueries', () => {
  it('extracts the team phrase from a long enterprise title', () => {
    // The whole point: Citi is 139,754 people in Apollo, and the department filter only gets
    // that to 20,196. The title phrase gets it to 407.
    expect(teamQueries('Director Global Head of Data Engineering Core Banking Technology')[0])
      .toBe('data engineering core');
  });

  it('offers progressively shorter fallbacks, most specific first', () => {
    const q = teamQueries('Director - IT Service Management');
    expect(q[0]).toBe('it service');
    expect(q[q.length - 1]).toBe('it');
  });

  it('strips rank words but keeps the domain', () => {
    expect(teamQueries('Senior Vice President of Engineering')).toEqual(['engineering']);
  });

  it('returns nothing for a title that is pure rank', () => {
    // The caller must not fall back to fetching the whole company: there is no team here.
    expect(teamQueries('Vice President')).toEqual([]);
    expect(teamQueries('Managing Director')).toEqual([]);
  });

  it('keeps short abbreviations that name real units', () => {
    // A naive two-character filter throws away the entire meaning of "IT Audit".
    expect(teamQueries('Director Information Technology Audit')[0]).toContain('information');
    expect(teamQueries('Head of AI')).toEqual(['ai']);
    expect(teamQueries('IT Audit Director')[0]).toBe('it audit');
  });

  it('splits on separators that join independent descriptions', () => {
    // "Principal Architect | IT Director | Cloud Development" is three titles in one field.
    expect(teamQueries('Principal Architect | IT Director | Cloud Development')[0])
      .toBe('architect it cloud');
  });

  it('deduplicates repeated words', () => {
    expect(teamQueries('Director, Engineering, Transformation')).toEqual(['engineering transformation', 'engineering']);
  });
});

describe('apolloDepartment', () => {
  it('maps to Apollo\'s own identifiers, which are not guessable', () => {
    // Verified live: `engineering` returns ZERO results, master_engineering_technical
    // returns 20,196 for Citi, information_technology returns 2,484.
    expect(apolloDepartment('VP of Engineering')).toBe('master_engineering_technical');
    expect(apolloDepartment('Director Information Technology Audit')).toBe('information_technology');
  });

  it('returns null when nothing maps, rather than guessing', () => {
    expect(apolloDepartment('Vice President')).toBeNull();
  });
});
