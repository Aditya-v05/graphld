import { describe, it, expect } from 'vitest';
import { parseCsv, readTargets, sampleAcrossCompanies, type TargetRow } from '../../src/pipeline/targets-csv.js';

describe('parseCsv', () => {
  it('handles quoted fields containing commas and newlines', () => {
    // The real file contains `"San Francisco, CA, \n United States"`. A naive split(',')
    // turns that into three columns and shifts every field after it.
    const rows = parseCsv('a,b\n1,"San Francisco, CA,\n United States"\n');
    expect(rows).toEqual([['a', 'b'], ['1', 'San Francisco, CA,\n United States']]);
  });

  it('treats a doubled quote as an escaped quote', () => {
    expect(parseCsv('a\n"say ""hi"""\n')).toEqual([['a'], ['say "hi"']]);
  });

  it('does not emit a phantom row for a trailing newline', () => {
    expect(parseCsv('a,b\n1,2\n')).toHaveLength(2);
  });
});

describe('readTargets', () => {
  const csv = [
    'First name,Last name,Email,Company,Domain,Headcount,Job title,LinkedIn',
    'Andy,Chow,andy.chow@airwallex.com,Airwallex,http://www.airwallex.com,2100,Engineering Director,https://www.linkedin.com/in/andychow/',
    'No,Url,no@x.com,Acme,acme.com,50,Director,',
  ].join('\n');

  it('reads the columns it needs', () => {
    const { rows } = readTargets(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      linkedinUrl: 'https://www.linkedin.com/in/andychow/',
      name: 'Andy Chow',
      company: 'Airwallex',
      domain: 'airwallex.com',
      headcount: 2100,
      jobTitle: 'Engineering Director',
    });
  });

  it('never surfaces the email column', () => {
    // graphld pays for the no-email provider tier on purpose. A target list that happens
    // to carry addresses is not a reason to start holding them.
    const { rows } = readTargets(csv);
    expect(JSON.stringify(rows)).not.toContain('airwallex.com/andy');
    expect(JSON.stringify(rows)).not.toContain('andy.chow@');
    expect(Object.keys(rows[0]!)).not.toContain('email');
  });

  it('skips and counts rows with no LinkedIn url', () => {
    // The url is how a profile is fetched and how a person is identified across
    // providers. Matching a target by name would risk a wrong warm intro.
    expect(readTargets(csv).skippedNoUrl).toBe(1);
  });

  it('strips scheme, www and path from the domain', () => {
    const { rows } = readTargets(csv);
    expect(rows[0]!.domain).toBe('airwallex.com');
  });
});

describe('sampleAcrossCompanies', () => {
  function rows(spec: Record<string, number>): TargetRow[] {
    const out: TargetRow[] = [];
    for (const [company, n] of Object.entries(spec)) {
      for (let i = 0; i < n; i += 1) {
        out.push({
          linkedinUrl: `https://www.linkedin.com/in/${company}-${i}/`,
          name: `${company} ${i}`, company, domain: `${company}.com`, headcount: 1000,
          jobTitle: 'Director',
        });
      }
    }
    return out;
  }

  it('covers every company before taking a second from any', () => {
    // The point of the whole sampler. RBC is 785 of 4,426 rows, so a uniform draw of 500
    // returns ~89 RBC people and says nothing about the other 280 accounts.
    const sample = sampleAcrossCompanies(rows({ rbc: 785, ey: 780, tiny: 1 }), 3);
    expect(new Set(sample.map((r) => r.company))).toEqual(new Set(['rbc', 'ey', 'tiny']));
  });

  it('is deterministic for a given seed, so two runs are comparable', () => {
    const input = rows({ a: 10, b: 10, c: 10 });
    const one = sampleAcrossCompanies(input, 7, 42).map((r) => r.linkedinUrl);
    expect(sampleAcrossCompanies(input, 7, 42).map((r) => r.linkedinUrl)).toEqual(one);
  });

  it('varies with the seed', () => {
    const input = rows({ a: 10, b: 10, c: 10 });
    expect(sampleAcrossCompanies(input, 9, 1).map((r) => r.linkedinUrl))
      .not.toEqual(sampleAcrossCompanies(input, 9, 2).map((r) => r.linkedinUrl));
  });

  it('returns everything and stops when asked for more than exists', () => {
    expect(sampleAcrossCompanies(rows({ a: 2, b: 1 }), 500)).toHaveLength(3);
  });

  it('keeps drawing from big companies once small ones are exhausted', () => {
    const sample = sampleAcrossCompanies(rows({ big: 100, tiny: 1 }), 10);
    expect(sample).toHaveLength(10);
    expect(sample.filter((r) => r.company === 'tiny')).toHaveLength(1);
    expect(sample.filter((r) => r.company === 'big')).toHaveLength(9);
  });

  it('never returns the same person twice', () => {
    const sample = sampleAcrossCompanies(rows({ a: 5, b: 5, c: 5 }), 15);
    expect(new Set(sample.map((r) => r.linkedinUrl)).size).toBe(15);
  });
});
