export const READ_SPREADSHEET_PREVIEW_CHANNEL = 'read-spreadsheet-preview';

export const SPREADSHEET_PREVIEW_MAX_ROWS = 2000;
export const SPREADSHEET_PREVIEW_HARD_MAX_ROWS = 5000;
export const SPREADSHEET_PREVIEW_MAX_COLUMNS = 100;
export const SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS = 256;

export interface ReadSpreadsheetPreviewParams {
  filePath: string;
  /** 0-based worksheet index. Defaults to 0 (first sheet). */
  sheetIndex?: number;
  /** Max rows to return for the selected sheet (clamped to HARD_MAX_ROWS). */
  maxRows?: number;
  /** Max columns to return for the selected sheet (clamped to HARD_MAX_COLUMNS). */
  maxColumns?: number;
}

export interface SpreadsheetPreviewData {
  sheetNames: string[];
  sheetIndex: number;
  sheetName: string;
  rows: string[][];
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
}
