/**
 * The strongest leads from a batch run, with a LinkedIn url for every person on the path.
 *
 * Usage: npx tsx scripts/top-leads.ts <db> <by-target.md> <bridges.md> [n]
 */
import { readFileSync } from 'node:fs';
import { openDb } from '../src/store/db.js';
import { loadPeople } from '../src/store/people.js';

const db = openDb(process.argv[2]!);
const topN = Number(process.argv[5] ?? 6);

const urlOf = new Map<string, string>();
const roleOf = new Map<string, string>();
for (const p of [...loadPeople(db, 'internal'), ...loadPeople(db, 'external')]) {
  const u = p.linkedinUrlRaw ?? (p.linkedinSlug === null ? null : `https://www.linkedin.com/in/${p.linkedinSlug}/`);
  if (u !== null && !urlOf.has(p.name)) urlOf.set(p.name, u);
  const cur = p.affiliations.find((a) => a.entityKind === 'company' && a.interval.end.kind === 'current');
  if (cur !== undefined && !roleOf.has(p.name)) roleOf.set(p.name, `${cur.roleRaw} @ ${cur.entityNameRaw}`);
}

interface Lead { score: number; head: string; url: string; chain: string; proof: string[] }
const leads: Lead[] = [];
for (const file of [process.argv[3]!, process.argv[4]!]) {
  for (const blk of readFileSync(file, 'utf8').split('\n## ').slice(1)) {
    const lines = blk.split('\n');
    const head = lines[0]!.trim();
    const url = (lines[1] ?? '').trim();
    // A target block holds one sub-block per champion; only the strongest is a lead.
    const parts = blk.split(/\n\s*- \*\*/).slice(1);
    let best: Lead | null = null;
    for (const part of parts.length > 0 ? parts : [blk]) {
      const m = /^(\d\.\d+)/.exec(part) ?? /^\s+(\d\.\d+)\s/m.exec(part);
      if (m === null) continue;
      const score = Number(m[1]);
      if (best !== null && score <= best.score) continue;
      const chain = /^\s*(\d\.\d+)\s+(.+)$/m.exec(part)?.[2]?.trim() ?? '';
      // Only the hops belonging to THIS chain, so a target reached by several champions does
      // not print everybody else's evidence too.
      const want = new Set<string>();
      const people = chain.split('→').map((s) => s.trim());
      for (let i = 0; i + 1 < people.length; i += 1) want.add(`${people[i]!} → ${people[i + 1]!}:`);
      const proof: string[] = [];
      let keep = false;
      for (const raw of part.split('\n')) {
        const l = raw.trim();
        if ([...want].some((w) => l.startsWith(w))) { keep = true; proof.push(l); continue; }
        if (/^[^:]+ → [^:]+: /.test(l)) { keep = false; continue; }
        if (keep && l.startsWith('+ also:')) proof.push(l);
      }
      best = { score, head, url, chain, proof };
    }
    if (best !== null) leads.push(best);
  }
}

const byUrl = new Map<string, Lead>();
for (const l of leads) if ((byUrl.get(l.url)?.score ?? 0) < l.score) byUrl.set(l.url, l);

let n = 0;
for (const l of [...byUrl.values()].sort((a, b) => b.score - a.score).slice(0, topN)) {
  n += 1;
  console.log(`\n${'='.repeat(92)}`);
  console.log(`#${n}   score ${l.score.toFixed(2)}   ${l.head}`);
  const people = l.chain.split('→').map((s) => s.trim()).filter((s) => s !== '');
  console.log('\nROUTE');
  people.forEach((p, i) => {
    const last = i === people.length - 1;
    const tag = i === 0 ? 'YOUR PERSON' : last ? 'TARGET' : 'BRIDGE';
    console.log(`  ${i + 1}. ${p}   [${tag}]`);
    console.log(`     ${last ? l.url : (urlOf.get(p) ?? '(url not held)')}`);
    if (roleOf.has(p)) console.log(`     ${roleOf.get(p)}`);
  });
  console.log('\nPROOF');
  for (const pr of l.proof) console.log(`  ${pr.startsWith('+ also:') ? '   ' : ''}${pr}`);
}
