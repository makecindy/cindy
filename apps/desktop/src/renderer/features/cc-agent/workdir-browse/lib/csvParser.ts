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
 *   - Bounded row/column window prevents huge files from freezing the renderer
 */

import {
  SPREADSHEET_PREVIEW_MAX_COLUMNS,
  SPREADSHEET_PREVIEW_MAX_ROWS,
} from '../../../../../shared/spreadsheetPreview';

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
  let inQuotes = false;
  let recordStarted = false;
  let atFieldStart = true;

  const endField = (): void => {
    if (rows.length < maxRows && rowColCount < maxColumns) {
      row.push(field);
    }
    rowColCount += 1;
    field = '';
    atFieldStart = true;
  };

  const endRow = (): void => {
    endField();
    if (rowColCount > totalColumns) totalColumns = rowColCount;
    totalRows += 1;
    if (rows.length < maxRows) {
      rows.push(row);
    }
    row = [];
    rowColCount = 0;
    recordStarted = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          if (rows.length < maxRows && rowColCount < maxColumns) field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (rows.length < maxRows && rowColCount < maxColumns) {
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
    if (rows.length < maxRows && rowColCount < maxColumns) {
      field += ch;
    }
    atFieldStart = false;
    recordStarted = true;
  }

  if (inQuotes || field.length > 0 || rowColCount > 0 || recordStarted) {
    endRow();
  }

  return {
    rows,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > maxRows,
    truncatedColumns: totalColumns > maxColumns,
  };
}
