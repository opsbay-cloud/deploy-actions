// Bulk redirects for a deploy, from `.opsbay/redirects.yaml` or a `.csv` sibling.
//
// An omitted list preserves CI-managed redirects. Only an explicit empty YAML list clears them.
import { ConfigError, parseYamlDocument } from './config.ts';
import { record } from './api.ts';

export type Redirect = { from: string; to: string; [key: string]: unknown };
export interface RedirectsFile { entries: Redirect[]; source: string }
export interface RedirectFs { exists(path: string): Promise<boolean>; read(path: string): Promise<string> }

export const CLEAR_HINT = 'to clear CI-managed redirects, set `redirects: []` in the YAML redirects file';
export const KEEP_LINE = 'Deploy stopped before any redirect changes were submitted.';

/** A ConfigError that knows which redirects file it came from. */
export class RedirectsError extends ConfigError {
  readonly source: string;
  constructor(error: ConfigError, source: string) {
    super(error.message, error.hintLines);
    this.name = 'RedirectsError';
    this.source = source;
  }
}

/** The configured file, or its .csv sibling; null when neither exists. */
export async function loadRedirects(configuredPath: string, fs: RedirectFs): Promise<RedirectsFile | null> {
  let source: string | null = null;
  if (await fs.exists(configuredPath)) source = configuredPath;
  else {
    const sibling = configuredPath.replace(/\.ya?ml$/, '.csv');
    if (sibling !== configuredPath && (await fs.exists(sibling))) source = sibling;
  }
  if (source === null) return null;
  const text = await fs.read(source);
  try {
    const entries = source.endsWith('.csv') ? parseRedirectsCsv(text) : parseRedirectsYaml(text, source);
    return { entries, source };
  } catch (error) {
    if (error instanceof ConfigError) throw new RedirectsError(error, source);
    throw error;
  }
}

/** A top-level `redirects:` list of `{from, to, status?}` entries. */
export function parseRedirectsYaml(text: string, source: string): Redirect[] {
  const doc = parseYamlDocument(text, source);
  if (!record(doc) || !Array.isArray(doc.redirects)) {
    throw new ConfigError(`Unexpected structure in ${source}: expected a top-level redirects: list`, ['Expected: a top-level \'redirects:\' list of {from, to, status} entries.']);
  }
  return doc.redirects.map((entry, index) => {
    if (!record(entry) || typeof entry.from !== 'string' || typeof entry.to !== 'string') {
      throw new ConfigError(`Unexpected structure in ${source}: entry ${index + 1} needs from: and to:`, ['Expected: a top-level \'redirects:\' list of {from, to, status} entries.']);
    }
    return entry as Redirect;
  });
}

const SEPARATORS = [',', ';', '\t'] as const;

/** Rows of a CSV text, RFC 4180 quoting, with the physical line number where each row ends. */
function csvRows(text: string, separator: string): Array<{ cells: string[]; line: number }> {
  const rows: Array<{ cells: string[]; line: number }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === separator) { cells.push(cell); cell = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { cells.push(cell); rows.push({ cells, line }); cells = []; cell = ''; line++; continue; }
    cell += ch;
  }
  if (quoted) throw new ConfigError(`line ${line}: unterminated quoted field`);
  if (cell !== '' || cells.length > 0) { cells.push(cell); rows.push({ cells, line }); }
  return rows;
}

function detectSeparator(text: string): string {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const first = lines[0] ?? '';
  const present = SEPARATORS.filter((s) => first.includes(s));
  if (present.length === 1) return present[0]!;
  // Several candidates in the header: the one that gives every sampled row the same column count.
  const sample = lines.slice(0, 20);
  const consistent = present.filter((s) => {
    const count = (l: string) => l.split(s).length;
    return sample.every((l) => count(l) === count(first));
  });
  if (consistent.length === 1) return consistent[0]!;
  throw new ConfigError('cannot detect the column separator — use comma, semicolon or tab, with a header row: from,to,status');
}

/** Header row with from, to and optional status (case-insensitive); one redirect per non-blank row. */
export function parseRedirectsCsv(text: string): Redirect[] {
  const body = text.replace(/^﻿/, '');
  if (body.trim() === '') throw new ConfigError(`the file is empty — ${CLEAR_HINT}`);
  const rows = csvRows(body, detectSeparator(body));
  const headerIndex = rows.findIndex((row) => row.cells.some((c) => c.trim() !== ''));
  if (headerIndex < 0) throw new ConfigError(`no header row — ${CLEAR_HINT}`);
  const header = rows[headerIndex]!.cells;
  const columns = header.map((h) => h.trim().toLowerCase());
  if (!columns.includes('from') || !columns.includes('to')) {
    const found = header.map((h) => h.trim()).filter((h) => h !== '').join(', ') || 'nothing';
    throw new ConfigError(`the header row needs 'from' and 'to' columns (found: ${found})`);
  }
  const iFrom = columns.indexOf('from');
  const iTo = columns.indexOf('to');
  const iStatus = columns.indexOf('status');
  const cell = (row: string[], i: number): string => (i >= 0 && i < row.length ? (row[i] ?? '').trim() : '');
  const out: Redirect[] = [];
  for (const { cells, line } of rows.slice(headerIndex + 1)) {
    if (cells.every((c) => c.trim() === '')) continue;
    const from = cell(cells, iFrom);
    const to = cell(cells, iTo);
    const status = cell(cells, iStatus);
    if (from === '' || to === '') throw new ConfigError(`line ${line}: every row needs both 'from' and 'to' (got from=${JSON.stringify(from)}, to=${JSON.stringify(to)})`);
    let code = 301;
    if (status !== '') {
      if (!['301', '302', '307', '308'].includes(status)) throw new ConfigError(`line ${line}: status must be 301, 302, 307 or 308 (got ${JSON.stringify(status)})`);
      code = Number(status);
    }
    out.push({ from, to, status: code });
  }
  if (out.length === 0) throw new ConfigError(`no redirect rows — ${CLEAR_HINT}`);
  return out;
}
