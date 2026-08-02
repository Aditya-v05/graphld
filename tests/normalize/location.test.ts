import { describe, it, expect } from 'vitest';
import { cityTokens, locationRelation, parseLocation } from '../../src/normalize/location.js';

describe('parseLocation — one city, many spellings', () => {
  // Measured in the cache: "Toronto, Ontario, Canada" 5,352 times, "Toronto, Canada Area"
  // 2,248, "Greater Toronto Area, Canada" 2,020. A naive compare makes those three places.
  it.each([
    'Toronto, Ontario, Canada', 'Toronto, Canada Area', 'Greater Toronto Area, Canada',
  ])('%s -> toronto', (raw) => {
    expect(parseLocation(raw)?.city).toBe('toronto');
  });

  it.each([
    ['New York City Metropolitan Area', 'new york'],
    ['Greater New York City Area', 'new york'],
    ['New York, New York, United States', 'new york'],
    ['San Francisco Bay Area', 'san francisco'],
    ['Bengaluru, Karnataka, India', 'bengaluru'],
    ['Bangalore, India', 'bengaluru'],
    ['London Area, United Kingdom', 'london'],
    ['Dublin, County Dublin, Ireland', 'dublin'],
  ])('%s -> %s', (raw, city) => {
    expect(parseLocation(raw)?.city).toBe(city);
  });
});

describe('parseLocation — a country is not a city', () => {
  // "United States" appears 1,184 times and "India" 887. Treating either as a city would
  // match every American to every other American.
  it.each(['United States', 'India', 'United Kingdom', 'Remote', 'EMEA', ''])(
    '%s yields no city', (raw) => {
      expect(parseLocation(raw)).toBeNull();
    });

  it('handles null and undefined', () => {
    expect(parseLocation(null)).toBeNull();
    expect(parseLocation(undefined)).toBeNull();
  });
});

describe('cityTokens — a distributed role names two places', () => {
  it('splits "San Francisco, CA - Boston, MA" into both', () => {
    // A real value on one of James Anderson's Salesforce positions.
    expect(cityTokens('San Francisco, CA - Boston, MA')).toEqual(new Set(['san francisco', 'boston']));
  });

  it('does not split the comma between a city and its region', () => {
    expect(cityTokens('Toronto, Ontario, Canada')).toEqual(new Set(['toronto']));
  });
});

describe('locationRelation', () => {
  it('matches two spellings of one city', () => {
    expect(locationRelation('Greater Toronto Area, Canada', 'Toronto, Ontario, Canada')).toBe('same_city');
  });

  it('separates the case that motivated this', () => {
    // James Anderson sat in San Francisco and Boston; Stuart Meagher sat in Dublin. Both were
    // "at Salesforce", and nothing in the model could tell them apart.
    expect(locationRelation('San Francisco, CA - Boston, MA', 'Dublin, County Dublin, Ireland'))
      .toBe('different_city');
  });

  it('matches when a distributed role overlaps on either city', () => {
    expect(locationRelation('San Francisco, CA - Boston, MA', 'Boston, Massachusetts')).toBe('same_city');
  });

  it('is UNKNOWN, never a mismatch, when either side is silent', () => {
    // The common case. Penalising it would charge people for the provider's silence.
    expect(locationRelation(null, 'Dublin')).toBe('unknown');
    expect(locationRelation('United States', 'Dublin')).toBe('unknown');
    expect(locationRelation('Remote', 'Boston')).toBe('unknown');
  });
});
