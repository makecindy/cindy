/**
 * csvParser — RFC 4180 single-pass delimited text parser for CSV / TSV preview.
 *
 * Aligns with `packages/lizi-mcps/src/cindy-docs/csv.ts`:
 *   - Strips leading UTF-8 BOM (`\uFEFF`)
 *   - Quoted fields may contain delimiters, embedded newlines (CRLF/LF/CR), and
 *     escaped quotes (`""` → `"`)
 *   - Quotes only start a quoted field at field position 0 (`a"b` preserved as-is)
 *   - Trailing newline does not emit a phantom empty row
 *   - Unclosed quote at EOF closes gracefully without throwing
 *   - Bounds retained row/column counts and cell text without changing the source
 */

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
  const delimiter = options.delimiter ?? ',';
  const maxRows = Math.max(1, Math.trunc(options.maxRows ?? SPREADSHEET_PREVIEW_MAX_ROWS));
  const maxColumns = Math.max(1, Math.trunc(options.maxColumns ?? SPREADSHEET_PREVIEW_MAX_COLUMNS));
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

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
        // Never leave half of a surrogate pair at the clipping boundary.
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
