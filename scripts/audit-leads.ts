/**
 * Top leads with an automatic red-flag audit of their PRIMARY evidence.
 *
 * Written because four separate top-ranked leads in one session turned out to be size
 * artifacts — a fabricated cohort, a flat intern hint, an unsized bank, and an acquired
 * company aged into a seven-person shell. The pattern is consistent: the largest scoring
 * factors come from the smallest claimed entities, and small numbers are where the estimates
 * are least reliable. So the top of a run is the part most likely to be wrong, and it should
 * be checked first rather than trusted.
 *
 * Usage: npx tsx scripts/audit-leads.ts <by-target.md> [bridges.md] [n]
 */
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2).filter((a) => a.endsWith('.md'));
const topN = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 24);

interface Lead { score: number; target: string; company: string; chain: string; primary: string }
const leads: Lead[] = [];

for (const file of files) {
  for (const blk of readFileSync(file, 'utf8').split('\n## ').slice(1)) {
    const head = blk.split('\n')[0]!.trim();
    const parts = blk.split(/\n\s*- \*\*/).slice(1);
    let best: Lead | null = null;
    for (const part of parts.length > 0 ? parts : [blk]) {
      const m = /^(\d\.\d+)/.exec(part) ?? /^\s+(\d\.\d+)\s/m.exec(part);
      if (m === null) continue;
      const score = Number(m[1]);
      if (best !== null && score <= best.score) continue;
      const chain = /^\s*\d\.\d+\s+(.+)$/m.exec(part)?.[1]?.trim() ?? '';
      // The PRIMARY line is the first hop's strongest evidence — the one that sets the score.
      const primary = part.split('\n').map((l) => l.trim())
        .find((l) => /^[^:]+ → [^:]+: (Both at|Colleagues at)/.test(l)) ?? '';
      best = {
        score, chain, primary,
        target: head.split(' — ')[0] ?? head,
        company: head.split('@').pop()?.trim() ?? '',
      };
    }
    if (best !== null) leads.push(best);
  }
}
const byTarget = new Map<string, Lead>();
for (const l of leads) if ((byTarget.get(l.target)?.score ?? 0) < l.score) byTarget.set(l.target, l);

/** The specific failure modes seen this session, each checkable from the rendered evidence. */
function flags(l: Lead): string[] {
  const out: string[] = [];
  const p = l.primary;
  const size = /~(\d+) people/.exec(p);
  const n = size === null ? null : Number(size[1]);
  const months = /\((\d+) months? overlap\)/.exec(p);
  const m = months === null ? null : Number(months[1]);

  if (/size unknown/.test(p)) out.push('SIZE UNKNOWN — falls back to a prior');
  if (/\bkind_prior\b/.test(p) && n !== null && n <= 60) out.push(`GUESSED tiny entity (~${n}, kind_prior)`);
  if (/\btitle_cohort\b/.test(p) && /investors and board/i.test(p)) out.push('investor cohort — reach depends on the counterparty');
  if (/\bheadcount_aged\b/.test(p)) out.push('AGED headcount — the model that failed on Twitter and NuView');
  if (/\b(acquired|acquisition|now part of|a division of)\b/i.test(p)) out.push('ABSORBED company');
  if (/sequential, not simultaneous/.test(p)) out.push('NO OVERLAP — they never coincided');
  if (m !== null && m <= 6) out.push(`short overlap (${m}mo)`);
  if (/low-confidence dates/.test(p)) out.push('low-confidence dates');
  if (n !== null && n >= 20000) out.push(`huge shared entity (~${n})`);
  return out;
}

let i = 0;
for (const l of [...byTarget.values()].sort((a, b) => b.score - a.score).slice(0, topN)) {
  i += 1;
  const f = flags(l);
  const verdict = f.length === 0 ? 'CLEAN' : f.length === 1 ? 'CHECK' : 'SUSPECT';
  console.log(`\n${i}. ${l.score.toFixed(2)}  [${verdict}]  ${l.target} @ ${l.company.slice(0, 40)}`);
  console.log(`    ${l.chain}`);
  const ev = l.primary.replace(/^[^:]+: /, '');
  console.log(`    ${ev.slice(0, 155)}`);
  for (const x of f) console.log(`      ! ${x}`);
}
