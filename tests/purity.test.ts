import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PURE_DIRS = ['src/match', 'src/score', 'src/path'];

export const FORBIDDEN: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /from\s+['"].*providers\//, why: 'imports the network side' },
  { pattern: /\bimport\s*\(\s*['"].*providers\//, why: 'dynamically imports the network side' },
  { pattern: /\bfetch\s*\(/, why: 'performs network I/O' },
  { pattern: /process\b[\s\S]{0,20}?(\.\s*env\b|\[\s*['"]env)/, why: 'reads environment' },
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

describe('the purity guard itself', () => {
  const cases: Array<{ label: string; src: string }> = [
    { label: 'static provider import', src: `import { x } from '../providers/apollo.js';` },
    { label: 'dynamic provider import', src: `const m = await import('../providers/apollo.js');` },
    { label: 'fetch call', src: `await fetch('https://example.com');` },
    { label: 'dot env access', src: `const k = process.env.SECRET;` },
    { label: 'bracket env access', src: `const k = (process as any)['env']['SECRET'];` },
    { label: 'Date.now', src: `const t = Date.now();` },
    { label: 'argless new Date', src: `const d = new Date();` },
  ];

  it.each(cases)('flags $label', ({ src }) => {
    expect(FORBIDDEN.some((f) => f.pattern.test(src))).toBe(true);
  });

  it('permits an injected now and a dated Date construction', () => {
    const ok = `function f(now: YearMonth) { return new Date('2026-07-30').getTime(); }`;
    expect(FORBIDDEN.some((f) => f.pattern.test(ok))).toBe(false);
  });

  it('permits importing a sibling pure module', () => {
    const ok = `import { overlapMonths } from '../interval.js';`;
    expect(FORBIDDEN.some((f) => f.pattern.test(ok))).toBe(false);
  });
});
