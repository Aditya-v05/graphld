import { normalizeEntityName } from '../entities.js';

/**
 * Accelerators, incubators and founder programmes.
 *
 * These arrive in a profile's *education* section as often as its experience
 * section, which is how "Y Combinator" was being resolved as a `school` and
 * scored with the lowest base rate in the config — below a shared university,
 * for what is one of the strongest signals available.
 *
 * `alumniSizeEst` is the whole alumni body, and it is deliberately large.
 * "We both did YC" is close to worthless: YC has funded several thousand
 * companies and its alumni number in the tens of thousands, so the pair has no
 * more likely met than two people who both went to a big state university. It is
 * the *batch* that carries the signal, and the batch is a separate, much smaller
 * entity — see `parseBatchLabel`. Giving the parent a real (large) size is what
 * makes the bare-accelerator edge score low instead of falling into the neutral
 * unknown-size bucket and scoring like a mid-sized company.
 */
export interface AcceleratorInfo {
  /** Display name, normalized across the spellings profiles actually use. */
  name: string;
  alumniSizeEst: number;
  /**
   * People in ONE batch — the number that actually decides these edges, since
   * `self_dated_kinds` makes size the only discriminating factor for a cohort.
   *
   * Counted in founders rather than companies: a YC batch of roughly 200-400
   * companies is some hundreds of founders who shared office hours, group
   * dinners and a Demo Day. Against `alumniSizeEst` in the tens of thousands,
   * that ratio is exactly what separates "same batch" from "both did YC".
   */
  batchSizeEst: number;
}

const ACCELERATORS: ReadonlyArray<readonly [string, AcceleratorInfo]> = [
  ['y combinator', { name: 'Y Combinator', alumniSizeEst: 12000 , batchSizeEst: 500 }],
  ['ycombinator', { name: 'Y Combinator', alumniSizeEst: 12000 , batchSizeEst: 500 }],
  ['yc', { name: 'Y Combinator', alumniSizeEst: 12000 , batchSizeEst: 500 }],
  ['techstars', { name: 'Techstars', alumniSizeEst: 9000 , batchSizeEst: 25 }],
  ['500 startups', { name: '500 Global', alumniSizeEst: 6000 , batchSizeEst: 60 }],
  ['500 global', { name: '500 Global', alumniSizeEst: 6000 , batchSizeEst: 60 }],
  ['antler', { name: 'Antler', alumniSizeEst: 4000 , batchSizeEst: 70 }],
  ['entrepreneur first', { name: 'Entrepreneur First', alumniSizeEst: 3000 , batchSizeEst: 100 }],
  ['ef', { name: 'Entrepreneur First', alumniSizeEst: 3000 , batchSizeEst: 100 }],
  ['alchemist accelerator', { name: 'Alchemist Accelerator', alumniSizeEst: 1500 , batchSizeEst: 40 }],
  ['seedcamp', { name: 'Seedcamp', alumniSizeEst: 1500 , batchSizeEst: 30 }],
  ['plug and play tech center', { name: 'Plug and Play', alumniSizeEst: 3000 , batchSizeEst: 60 }],
  ['plug and play', { name: 'Plug and Play', alumniSizeEst: 3000 , batchSizeEst: 60 }],
  ['angelpad', { name: 'AngelPad', alumniSizeEst: 800 , batchSizeEst: 25 }],
  ['startx', { name: 'StartX', alumniSizeEst: 1500 , batchSizeEst: 60 }],
  ['sosv', { name: 'SOSV', alumniSizeEst: 2000 , batchSizeEst: 40 }],
  ['indiebio', { name: 'IndieBio', alumniSizeEst: 600 , batchSizeEst: 25 }],
  ['hax', { name: 'HAX', alumniSizeEst: 600 , batchSizeEst: 20 }],
  ['masschallenge', { name: 'MassChallenge', alumniSizeEst: 2500 , batchSizeEst: 100 }],
  ['betaworks', { name: 'Betaworks', alumniSizeEst: 600 , batchSizeEst: 15 }],
  ['dreamit ventures', { name: 'Dreamit', alumniSizeEst: 800 , batchSizeEst: 20 }],
  ['on deck', { name: 'On Deck', alumniSizeEst: 5000 , batchSizeEst: 250 }],
  ['south park commons', { name: 'South Park Commons', alumniSizeEst: 800 , batchSizeEst: 60 }],
  ['neo', { name: 'Neo', alumniSizeEst: 600 , batchSizeEst: 40 }],
  ['pear vc', { name: 'Pear VC', alumniSizeEst: 700 , batchSizeEst: 30 }],
  ['afore capital', { name: 'Afore Capital', alumniSizeEst: 400 , batchSizeEst: 25 }],
];

const BY_NAME = new Map<string, AcceleratorInfo>(ACCELERATORS);

/**
 * An accelerator, or null. Matched on the exact normalized name so that a
 * company merely containing one of these words is unaffected — "Antler
 * Engineering" is not Antler, and the two-letter keys (`yc`, `ef`) would
 * otherwise match aggressively as substrings.
 */
export function matchAccelerator(raw: string | null | undefined): AcceleratorInfo | null {
  if (!raw) return null;
  return BY_NAME.get(normalizeEntityName(raw)) ?? null;
}

/**
 * A batch label from any of the strings a profile might carry it in — the school
 * name itself, a degree, a field of study, or a position title.
 *
 * This is the entity that actually matters. A YC batch is a few hundred founders
 * who spent three months in the same room, did office hours with the same
 * partners, and stood on the same Demo Day stage; they know each other. The
 * alumni body around them does not.
 *
 * Returns a canonical uppercase label so `w21`, `W 21` and `Winter 2021` all
 * become the same entity, since they name the same batch.
 */
export function parseBatchLabel(...texts: Array<string | null | undefined>): string | null {
  for (const raw of texts) {
    if (!raw) continue;
    const s = raw.trim();

    // YC's own form: W21, S22, W2021, and the spaced/punctuated variants.
    const yc = /(?:^|[^a-z0-9])([WS])\s*[-']?\s*((?:19|20)?\d{2})(?![0-9])/i.exec(s);
    if (yc) {
      const season = yc[1]!.toUpperCase();
      const digits = yc[2]!;
      // Two-digit form is canonical: W2021 and W21 are one batch.
      const yy = digits.length === 4 ? digits.slice(2) : digits.padStart(2, '0');
      return `${season}${yy}`;
    }

    // "Winter 2021", "Summer 22", "Fall 2019".
    const season = /\b(winter|summer|spring|fall|autumn)\s+((?:19|20)?\d{2})\b/i.exec(s);
    if (season) {
      const letter = season[1]!.toLowerCase().startsWith('w')
        ? 'W'
        : season[1]!.toLowerCase().startsWith('s') && season[1]!.toLowerCase() !== 'spring'
          ? 'S'
          : season[1]!.toLowerCase().startsWith('sp')
            ? 'SP'
            : 'F';
      const digits = season[2]!;
      const yy = digits.length === 4 ? digits.slice(2) : digits.padStart(2, '0');
      return `${letter}${yy}`;
    }

    // Generic programmes: "Batch 12", "Cohort 5", "Class of 2019".
    const batch = /\b(?:batch|cohort)\s+#?([a-z0-9]{1,6})\b/i.exec(s);
    if (batch) return `BATCH ${batch[1]!.toUpperCase()}`;
  }
  return null;
}
