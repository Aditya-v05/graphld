/**
 * Parchment. A warm paper ground with muted pastel nodes.
 *
 * Not a recoloured dark theme, and the difference is structural rather than cosmetic. Glow
 * is additive, and additive blending only reads against darkness — on paper a halo lightens
 * the ground toward white and the node LOSES contrast exactly where it was meant to gain it.
 *
 * So: no bloom pass anywhere, depth reads as opacity and size rather than brightness, far
 * nodes fade toward the paper instead of toward black (which is what the scene fog does),
 * and every link is drawn darker than the ground.
 */
export const PAPER = {
  base: '#f3ebd9',
  panel: '#faf5ea',
  edge: '#d6c7a8',
  ink: '#3e3527',
  ink2: '#6e6252',
  ink3: '#9a8d77',
} as const;

export const COLOR = {
  champion: '#5f8c7d', // sage
  bridge: '#93809f',   // lilac
  entity: '#a89675',   // taupe
  target: '#c97f4e',   // terracotta
  dust: '#cfc0a0',     // pale sand
  link: '#96825f',     // warm grey, darker than paper — never additive
} as const;

export const BAND_COLOR = {
  'very strong': '#3f7a68',
  strong: '#7b9455',
  medium: '#bc8e3e',
  weak: '#9a8d77',
} as const;

export const SIZE = { champion: 2.6, bridge: 2.8, entity: 3.4, target: 2.3 } as const;

/** Extra radius per additional lead through a node, so a hub employer reads as one. */
export const SIZE_PER_LEAD = 0.28;
export const SIZE_MAX = 9;
