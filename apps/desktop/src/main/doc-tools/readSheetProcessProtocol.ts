import type { SheetCell, SheetRead } from '@cindy/mcps';

export interface ReadSheetProcessRequest {
  id: number;
  archive: Uint8Array;
  jszipPath: string;
  exceljsPath: string;
  sheetSelector?: string | number;
  startRow: number;
  maxRows: number;
  startColumn: number;
  maxColumns: number;
}

export interface ReadSheetProcessFailure {
  code?: string;
  message: string;
  hint?: string;
  available?: string[];
}

export type ReadSheetProcessResponse =
  | { id: number; ok: true; result: SheetRead }
  | { id: number; ok: false; error: ReadSheetProcessFailure };

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isPositiveInteger(value: unknown): value is number {
  return isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return isSafeInteger(value) && value >= 0;
}

function isSheetCell(value: unknown): value is SheetCell {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function readSheetProcessRequestId(value: unknown): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { id } = value as { id?: unknown };
  return isNonNegativeInteger(id) ? id : null;
}

export function parseReadSheetProcessRequest(value: unknown): ReadSheetProcessRequest | null {
  if (readSheetProcessRequestId(value) === null) return null;
  const request = value as Partial<ReadSheetProcessRequest>;
  if (!(request.archive instanceof Uint8Array) || request.archive.byteLength === 0) return null;
  if (typeof request.jszipPath !== 'string' || request.jszipPath.length === 0) return null;
  if (typeof request.exceljsPath !== 'string' || request.exceljsPath.length === 0) return null;
  if (
    !isPositiveInteger(request.startRow) ||
    !isPositiveInteger(request.maxRows) ||
    !isPositiveInteger(request.startColumn) ||
    !isPositiveInteger(request.maxColumns)
  ) {
    return null;
  }
  if (
    request.sheetSelector !== undefined &&
    typeof request.sheetSelector !== 'string' &&
    !isPositiveInteger(request.sheetSelector)
  ) {
    return null;
  }
  return request as ReadSheetProcessRequest;
}

export function parseReadSheetProcessResponse(value: unknown): ReadSheetProcessResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const response = value as {
    id?: unknown;
    ok?: unknown;
    result?: unknown;
    error?: unknown;
  };
  if (!isSafeInteger(response.id)) return null;
  if (response.ok === false) {
    const error = response.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
    const failure = error as Partial<ReadSheetProcessFailure>;
    if (typeof failure.message !== 'string') return null;
    if (failure.code !== undefined && typeof failure.code !== 'string') return null;
    if (failure.hint !== undefined && typeof failure.hint !== 'string') return null;
    if (
      failure.available !== undefined &&
      (!Array.isArray(failure.available) || !failure.available.every((name) => typeof name === 'string'))
    ) {
      return null;
    }
    return { id: response.id, ok: false, error: failure as ReadSheetProcessFailure };
  }
  if (response.ok !== true) return null;
  const result = response.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const sheet = result as Partial<SheetRead>;
  if (!Array.isArray(sheet.rows)) return null;
  if (!sheet.rows.every((row) => Array.isArray(row) && row.every(isSheetCell))) return null;
  if (!isNonNegativeInteger(sheet.totalRows) || !isNonNegativeInteger(sheet.totalColumns)) return null;
  if (!isPositiveInteger(sheet.startColumn) || !isNonNegativeInteger(sheet.endColumn)) return null;
  if (sheet.sheetName !== undefined && typeof sheet.sheetName !== 'string') return null;
  if (
    sheet.sheetNames !== undefined &&
    (!Array.isArray(sheet.sheetNames) || !sheet.sheetNames.every((name) => typeof name === 'string'))
  ) {
    return null;
  }
  if (sheet.unavailableFormulaCells !== undefined && !isNonNegativeInteger(sheet.unavailableFormulaCells)) {
    return null;
  }
  return { id: response.id, ok: true, result: sheet as SheetRead };
}
