/**
 * What the estimate gate needs to know about a target list, and nothing more.
 *
 * The gate has one job: show a count, a cost and a duration before anything is spent. It
 * does NOT need the people. So this deliberately never materialises a row — it walks the
 * file, counts, and keeps only integers and column names.
 *
 * That is a real constraint rather than tidiness. The alternative is an array of 4,426
 * strangers' names, titles and LinkedIn urls sitting in a browser tab so that a number can
 * be displayed, and the whole reason graphld chose the no-email profile tier was to avoid
 * holding data it has no use for. The same argument applies here, and
 * `tests/web/csv-preview.test.ts` asserts it.
 *
 * It also reports whether an EMAIL column is present, without reading a single value. The
 * pipeline never reads emails — enforced by `tests/pipeline/targets-csv.test.ts` — and a
 * customer uploading a list that contains them deserves to be told that out loud rather
 * than left to assume the worst.
 */

export interface CsvPreview {
  /** Data rows, excluding the header. */
  totalRows: number;
  /** Rows carrying something in the LinkedIn column. Only these can be looked up. */
  withLinkedIn: number;
  /** The header we matched, so a wrong guess is visible rather than silent. */
  linkedInColumn: string | null;
  /** Present in the file. Never read. */
  emailColumns: string[];
  malformed: boolean;
}

const LINKEDIN_HEADER = /linked\s*in|profile\s*url|^url$/i;
const EMAIL_HEADER = /e-?mail/i;

/**
 * Split one CSV line, honouring quotes. Values are inspected and discarded, never returned.
 */
function splitLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function previewTargetCsv(text: string): CsvPreview {
  const lines = text.split(/\r?\n/);
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() !== '') { headerIndex = i; break; }
  }
  if (headerIndex === -1) {
    return { totalRows: 0, withLinkedIn: 0, linkedInColumn: null, emailColumns: [], malformed: true };
  }

  const header = splitLine(lines[headerIndex] ?? '').map((h) => h.trim().replace(/^"|"$/g, ''));
  const liIndex = header.findIndex((h) => LINKEDIN_HEADER.test(h));
  const emailColumns = header.filter((h) => EMAIL_HEADER.test(h));

  let totalRows = 0;
  let withLinkedIn = 0;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    totalRows += 1;
    if (liIndex === -1) continue;
    // The value is tested for emptiness and then dropped. Nothing is retained.
    const cells = splitLine(line);
    if ((cells[liIndex] ?? '').trim() !== '') withLinkedIn += 1;
  }

  return {
    totalRows,
    withLinkedIn,
    linkedInColumn: liIndex === -1 ? null : (header[liIndex] ?? null),
    emailColumns,
    malformed: liIndex === -1,
  };
}
