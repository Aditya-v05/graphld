import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bandFor, type BandThresholds } from '../../src/score/band.js';
import { loadAppConfig } from '../../src/config.js';

/**
 * The thresholds this replaces lived as a ternary at scripts/run-batch.ts:412 and
 * nowhere else. The web payload would have been their third reader, and two components
 * with two opinions about one number is exactly how the CSV exporter ended up flagging
 * rows the scorer considered fine.
 */
const T: BandThresholds = { veryStrong: 0.6, strong: 0.4, medium: 0.25 };

describe('bandFor', () => {
  it('reproduces the ternary it replaces, boundaries included', () => {
    expect(bandFor(1, T)).toBe('very strong');
    expect(bandFor(0.71, T)).toBe('very strong');
    expect(bandFor(0.6, T)).toBe('very strong');
    expect(bandFor(0.5999, T)).toBe('strong');
    expect(bandFor(0.4, T)).toBe('strong');
    expect(bandFor(0.3999, T)).toBe('medium');
    expect(bandFor(0.25, T)).toBe('medium');
    expect(bandFor(0.2499, T)).toBe('weak');
    expect(bandFor(0, T)).toBe('weak');
  });

  it('treats each cutoff as inclusive of its own band', () => {
    for (const [cut, want] of [
      [T.veryStrong, 'very strong'],
      [T.strong, 'strong'],
      [T.medium, 'medium'],
    ] as const) {
      expect(bandFor(cut, T)).toBe(want);
      expect(bandFor(cut - 1e-9, T)).not.toBe(want);
    }
  });
});

describe('app config bands', () => {
  const app = loadAppConfig();

  it('supplies a band triple', () => {
    expect(app.bands).toBeDefined();
    for (const v of Object.values(app.bands)) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  /**
   * Not pinned to today's values, deliberately — retuning a presentational cutoff should
   * not have to be done in two places, which is the whole point of the move. What must
   * hold is the ordering, because a non-descending triple silently makes a band
   * unreachable rather than failing.
   */
  it('is strictly descending, so every band is reachable', () => {
    expect(app.bands.veryStrong).toBeGreaterThan(app.bands.strong);
    expect(app.bands.strong).toBeGreaterThan(app.bands.medium);
  });

  it('places the display floor at or below the lowest cutoff', () => {
    expect(app.displayFloor).toBeLessThanOrEqual(app.bands.medium);
  });

  /**
   * The ordering rule is enforced at load rather than left to the reader, because getting
   * it wrong produces no error anywhere — `bandFor` returns the first band that matches
   * and one of the three silently stops being reachable. A config mistake that yields
   * plausible output is the failure mode this codebase keeps having to design against.
   */
  it('refuses a non-descending triple at load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'graphld-bands-'));
    const path = join(dir, 'app.toml');
    const good = readFileSync('config/app.toml', 'utf8');

    // strong (0.4) now exceeds very_strong (0.3), so nothing could ever be "very strong"
    writeFileSync(path, good.replace('very_strong = 0.6', 'very_strong = 0.3'));

    expect(() => loadAppConfig(path)).toThrow(/descending/);
  });
});
