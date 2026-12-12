import {
  SPREADSHEET_PREVIEW_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_MAX_ROWS,
} from '../../../../../shared/spreadsheetPreview';

const MAX_FIELD_CHARS = 4096;
const MAX_TABLE_CHARS = 512 * 1024;

export interface ParsedDelimitedTable {
  rows: string[][];
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
}

export interface ParseDelimitedPreviewOptions {
  delimiter?: ',' | '\t';
  maxRows?: number;
  maxColumns?: number;
}

export function parseDelimitedPreview(
  text: string,
  options: ParseDelimitedPreviewOptions = {},
): ParsedDelimitedTable {
  const maxRows = Math.max(1, Math.trunc(options.maxRows ?? SPREADSHEET_PREVIEW_MAX_ROWS));
  const maxColumns = Math.max(1, Math.trunc(options.maxColumns ?? SPREADSHEET_PREVIEW_MAX_COLUMNS));
  const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const directive = options.delimiter === '\t' ? null : /^sep=([,;|\t])(?:\r\n?|\n)/i.exec(content);
  let delimiter: string = options.delimiter ?? ',';
  let src = content;
  if (directive) {
    const data = content.slice(directive[0].length);
    if (/[^\r\n]/.test(data)) {
      delimiter = directive[1]!;
      src = data;
    }
  }

  const rows: string[][] = [];
  let totalRows = 0;
  let totalColumns = 0;
  let row: string[] = [];
  let rowColCount = 0;
  let field = '';
  let segmentStart = 0;
  let fieldClipped = false;
  let rowChars = 0;
  let tableChars = 0;
  let retainingRows = true;
  let inQuotes = false;
  let recordStarted = false;
  let atFieldStart = true;

  const append = (source: string, start: number, end: number): void => {
    if (start >= end || !retainingRows || rowColCount >= maxColumns) return;
    const allowed = Math.min(end - start, MAX_FIELD_CHARS - field.length);
    if (allowed > 0) field += source.slice(start, start + allowed);
    if (allowed < end - start) fieldClipped = true;
  };

  const endField = (end: number): void => {
    append(src, segmentStart, end);
    if (retainingRows && rowColCount < maxColumns) {
      if (fieldClipped) {
        field = field.slice(0, MAX_FIELD_CHARS - 1);
        const tail = field.charCodeAt(field.length - 1);
        if (tail >= 0xd800 && tail <= 0xdbff) field = field.slice(0, -1);
        field += '…';
      }
      row.push(field);
      rowChars += field.length;
    }
    rowColCount += 1;
    field = '';
    fieldClipped = false;
    atFieldStart = true;
  };

  const endRow = (end: number): void => {
    endField(end);
    totalColumns = Math.max(totalColumns, rowColCount);
    totalRows += 1;
    if (retainingRows && tableChars + rowChars <= MAX_TABLE_CHARS) {
      rows.push(row);
      tableChars += rowChars;
    } else {
      retainingRows = false;
    }
    if (rows.length >= maxRows) retainingRows = false;
    row = [];
    rowChars = 0;
    rowColCount = 0;
    recordStarted = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;

    if (inQuotes) {
      if (ch === '"') {
        append(src, segmentStart, i);
        if (src[i + 1] === '"') {
          append(src, i, i + 1);
          i += 1;
        } else {
          inQuotes = false;
        }
        segmentStart = i + 1;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      recordStarted = true;
      segmentStart = i + 1;
      continue;
    }
    if (ch === delimiter) {
      recordStarted = true;
      endField(i);
      segmentStart = i + 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRow(i);
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      segmentStart = i + 1;
      continue;
    }
    atFieldStart = false;
    recordStarted = true;
  }

  if (recordStarted) endRow(src.length);

  return {
    rows,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > rows.length,
    truncatedColumns: totalColumns > maxColumns,
  };
}
