import type { SpreadsheetPreviewData } from '../shared/spreadsheetPreview.js';

export interface SpreadsheetPreviewProcessRequest {
  id: number;
  archive: Uint8Array;
  sheetIndex: number;
  maxRows: number;
  maxColumns: number;
}

export interface SpreadsheetPreviewProcessError {
  code: string;
  message: string;
}

export interface SpreadsheetPreviewProcessResponse {
  id: number;
  data?: SpreadsheetPreviewData;
  error?: SpreadsheetPreviewProcessError;
}

export function parseSpreadsheetPreviewRequest(value: unknown): SpreadsheetPreviewProcessRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Partial<SpreadsheetPreviewProcessRequest>;
  if (
    !Number.isSafeInteger(request.id) ||
    Number(request.id) < 0 ||
    !(request.archive instanceof Uint8Array) ||
    !Number.isSafeInteger(request.sheetIndex) ||
    Number(request.sheetIndex) < 0 ||
    !Number.isSafeInteger(request.maxRows) ||
    Number(request.maxRows) <= 0 ||
    !Number.isSafeInteger(request.maxColumns) ||
    Number(request.maxColumns) <= 0
  ) {
    return null;
  }
  return request as SpreadsheetPreviewProcessRequest;
}

export function isSpreadsheetPreviewData(value: unknown): value is SpreadsheetPreviewData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Partial<SpreadsheetPreviewData>;
  if (
    !Array.isArray(data.sheetNames) ||
    !data.sheetNames.every((name) => typeof name === 'string') ||
    !Number.isSafeInteger(data.sheetIndex) ||
    Number(data.sheetIndex) < 0 ||
    typeof data.sheetName !== 'string' ||
    !Array.isArray(data.rows) ||
    !Number.isSafeInteger(data.totalRows) ||
    Number(data.totalRows) < 0 ||
    !Number.isSafeInteger(data.totalColumns) ||
    Number(data.totalColumns) < 0 ||
    typeof data.truncatedRows !== 'boolean' ||
    typeof data.truncatedColumns !== 'boolean'
  ) {
    return false;
  }
  if (data.sheetNames.length === 0) {
    return data.sheetIndex === 0 && data.rows.length === 0;
  }
  if (Number(data.sheetIndex) >= data.sheetNames.length) return false;
  return data.rows.every(
    (row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'),
  );
}
