export const READ_SPREADSHEET_PREVIEW_CHANNEL = 'read-spreadsheet-preview';

export const SPREADSHEET_PREVIEW_MAX_ROWS = 2000;
export const SPREADSHEET_PREVIEW_HARD_MAX_ROWS = 5000;
export const SPREADSHEET_PREVIEW_MAX_COLUMNS = 100;
export const SPREADSHEET_PREVIEW_HARD_MAX_COLUMNS = 256;

export interface ReadSpreadsheetPreviewParams {
  filePath: string;
  sheetIndex?: number;
  maxRows?: number;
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
