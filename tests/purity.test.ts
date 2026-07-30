import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PURE_DIRS = ['src/match', 'src/score', 'src/path'];

const FORBIDDEN: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /from\s+['"].*providers\//, why: 'imports the network side' },
  { pattern: /\bfetch\s*\(/, why: 'performs network I/O' },
  { pattern: /process\.env\b/, why: 'reads environment' },
  { pattern: /\bDate\.now\s*\(/, why: 'reads the clock; accept an injected `now` instead' },
  { pattern: /new\s+Date\s*\(\s*\)/, why: 'reads the clock; accept an injected `now` instead' },
];

function tsFiles(dir: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) out = out.concat(tsFiles(full));
    else if (e.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('pure side stays pure', () => {
  it('has no forbidden constructs under src/match, src/score, src/path', () => {
    const violations: string[] = [];
    for (const dir of PURE_DIRS) {
      for (const file of tsFiles(dir)) {
        const src = readFileSync(file, 'utf8');
        for (const { pattern, why } of FORBIDDEN) {
          if (pattern.test(src)) violations.push(`${file}: ${why}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
