export interface ParseDelimitedOptions {
  delimiter: string;
}

export interface ParseDelimitedWindowOptions extends ParseDelimitedOptions {
  startRow: number;
  maxRows: number;
  includeTotalColumns?: boolean;
}

export interface ParseDelimitedWindowResult {
  rows: string[][];
  totalRows: number;
  totalColumns?: number;
}

export function parseDelimited(text: string, opts: ParseDelimitedOptions): string[][] {
  return parseDelimitedWindow(text, {
    ...opts,
    startRow: 1,
    maxRows: Number.MAX_SAFE_INTEGER,
  }).rows;
}

export function parseDelimitedWindow(
  text: string,
  opts: ParseDelimitedWindowOptions,
): ParseDelimitedWindowResult {
  const delimiter = opts.delimiter.length > 0 ? opts.delimiter[0]! : ',';
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const rows: string[][] = [];
  const firstRow = Math.max(1, Math.trunc(opts.startRow));
  const maxRows = Math.max(0, Math.trunc(opts.maxRows));
  const lastRow = Math.min(Number.MAX_SAFE_INTEGER, firstRow + maxRows - 1);
  let totalRows = 0;
  let totalColumns = 0;
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let recordStarted = false;
  let atFieldStart = true;

  const endField = (): void => {
    row.push(field);
    field = '';
    atFieldStart = true;
  };
  const endRow = (): void => {
    endField();
    totalColumns = Math.max(totalColumns, row.length);
    totalRows += 1;
    if (totalRows >= firstRow && totalRows <= lastRow) rows.push(row);
    row = [];
    recordStarted = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      recordStarted = true;
      continue;
    }
    if (ch === delimiter) {
      recordStarted = true;
      endField();
      continue;
    }
    if (ch === '\r') {
      if (src[i + 1] === '\n') i += 1;
      endRow();
      continue;
    }
    if (ch === '\n') {
      endRow();
      continue;
    }
    field += ch;
    atFieldStart = false;
    recordStarted = true;
  }

  if (inQuotes || field.length > 0 || row.length > 0 || recordStarted) {
    endRow();
  }

  return {
    rows,
    totalRows,
    ...(opts.includeTotalColumns ? { totalColumns } : {}),
  };
}

export function delimiterForExtension(ext: string): string {
  const normalized = ext.toLowerCase();
  if (normalized === '.tsv' || normalized === '.tab') return '\t';
  return ',';
}
