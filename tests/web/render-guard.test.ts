import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Hover must never trigger a geometry rebuild.
 *
 * The design named this the 60fps-or-unusable line, and the library makes it easy to get
 * wrong: `3d-force-graph` redraws by rebuilding, so dimming through a colour accessor plus
 * `refresh()` would tear down and recreate 158 sprites and 128 lines on every pointer move.
 *
 * Rather than measure it, the renderer makes it impossible — it retains its own sprites and
 * draws all links as one `LineSegments`, so emphasis is a write into buffers that already
 * exist. This test guards that structure, in the same spirit as tests/purity.test.ts:
 * source-level, because the property is architectural and there is no WebGL context here to
 * observe it in.
 */
const SRC = 'web/src/graph/Constellation.ts';

describe('renderer never rebuilds on hover', () => {
  const src = readFileSync(SRC, 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('never calls refresh()', () => {
    expect(code).not.toMatch(/\.refresh\s*\(/);
  });

  /**
   * These accessors only take effect on a rebuild, so reaching for one to express hover
   * state is the exact mistake this guard exists to catch. Static configuration is fine;
   * none of them appear at all today.
   */
  it('does not express emphasis through rebuild-only accessors', () => {
    for (const accessor of ['nodeColor', 'nodeOpacity', 'nodeVal', 'linkColor', 'linkOpacity']) {
      expect(code, accessor).not.toMatch(new RegExp(`\\.${accessor}\\s*\\(`));
    }
  });

  it('keeps drawing links itself, which is what makes the above possible', () => {
    expect(code).toMatch(/new THREE\.LineSegments/);
    expect(code).toMatch(/links:\s*\[\]/);
  });

  /**
   * Owning link rendering has a cost the library would otherwise absorb: a dragged node
   * slides out from under its own edges unless something rewrites their vertices. The
   * library's answer is a rebuild, which is what this whole file exists to prevent, so the
   * drag handlers and their index have to stay.
   */
  it('follows a dragged node without rebuilding', () => {
    expect(code, 'drag must be handled').toMatch(/onNodeDrag\s*\(/);
    expect(code, 'and on release').toMatch(/onNodeDragEnd\s*\(/);
    expect(code, 'via a per-node link index').toMatch(/linksByNode/);
    const start = code.indexOf('moveNode(n: NodeDatum)');
    expect(start).toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf('\n  }', start));
    expect(body, 'and by writing buffers, not rebuilding').not.toMatch(/refresh|new THREE\./);
  });

  it('allocates no colour or vector objects inside the emphasis pass', () => {
    const start = code.indexOf('applyEmphasis');
    expect(start).toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf('\n  }', start));
    expect(body).not.toMatch(/new THREE\./);
  });
});
