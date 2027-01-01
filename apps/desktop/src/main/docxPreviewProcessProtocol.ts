import {
  DOCX_PREVIEW_MAX_TABLE_COLUMNS,
  type DocxPreviewBlock,
  type DocxPreviewData,
} from '../shared/docxPreview.js';

export interface DocxPreviewProcessRequest {
  id: number;
  archive: Uint8Array;
}

export type DocxPreviewInflateErrorCode = 'Z_DATA_ERROR' | 'Z_BUF_ERROR' | 'UNKNOWN';

export interface DocxPreviewProcessErrorDiagnostic {
  stage: 'inflate';
  code: DocxPreviewInflateErrorCode;
}

export interface DocxPreviewProcessError {
  code: string;
  message: string;
  diagnostic?: DocxPreviewProcessErrorDiagnostic;
}

export interface DocxPreviewProcessResponse {
  id: number;
  data?: DocxPreviewData;
  diagnostic?: DocxPreviewProcessErrorDiagnostic;
  error?: DocxPreviewProcessError;
}

function normalizeDocxPreviewInflateErrorCode(value: unknown): DocxPreviewInflateErrorCode {
  return value === 'Z_DATA_ERROR' || value === 'Z_BUF_ERROR' ? value : 'UNKNOWN';
}

export function createDocxPreviewInflateDiagnostic(
  code: unknown,
): DocxPreviewProcessErrorDiagnostic {
  return { stage: 'inflate', code: normalizeDocxPreviewInflateErrorCode(code) };
}

export function parseDocxPreviewErrorDiagnostic(
  value: unknown,
): DocxPreviewProcessErrorDiagnostic | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const diagnostic = value as Record<string, unknown>;
  if (diagnostic.stage !== 'inflate') return null;
  return createDocxPreviewInflateDiagnostic(diagnostic.code);
}

export function parseDocxPreviewRequest(value: unknown): DocxPreviewProcessRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Partial<DocxPreviewProcessRequest>;
  if (
    !Number.isSafeInteger(request.id) ||
    Number(request.id) < 0 ||
    !(request.archive instanceof Uint8Array)
  ) {
    return null;
  }
  return request as DocxPreviewProcessRequest;
}

function isDocxPreviewBlock(value: unknown): value is DocxPreviewBlock {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const block = value as Record<string, unknown>;
  switch (block.kind) {
    case 'heading':
      return (
        typeof block.level === 'number' &&
        Number.isSafeInteger(block.level) &&
        block.level >= 1 &&
        block.level <= 6 &&
        typeof block.text === 'string'
      );
    case 'paragraph':
      return typeof block.text === 'string';
    case 'listItem':
      return (
        typeof block.ordered === 'boolean' &&
        typeof block.level === 'number' &&
        Number.isSafeInteger(block.level) &&
        block.level >= 0 &&
        block.level <= 8 &&
        typeof block.text === 'string' &&
        (block.marker === undefined || (typeof block.marker === 'string' && block.marker.length <= 64))
      );
    case 'table': {
      const rows = block.rows;
      if (
        !Array.isArray(rows) ||
        !rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'))
      ) {
        return false;
      }
      if (block.columnSpans === undefined) return true;
      const columnSpans = block.columnSpans;
      return (
        Array.isArray(columnSpans) &&
        columnSpans.length === rows.length &&
        columnSpans.every((row, rowIndex) => {
          const rowCells = rows[rowIndex];
          return (
            Array.isArray(row) &&
            Array.isArray(rowCells) &&
            row.length === rowCells.length &&
            row.every(
              (span) =>
                typeof span === 'number' &&
                Number.isSafeInteger(span) &&
                span >= 1 &&
                span <= DOCX_PREVIEW_MAX_TABLE_COLUMNS,
            )
          );
        })
      );
    }
    default:
      return false;
  }
}

export function isDocxPreviewData(value: unknown): value is DocxPreviewData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Partial<DocxPreviewData>;
  return (
    Array.isArray(data.blocks) &&
    data.blocks.every(isDocxPreviewBlock) &&
    typeof data.truncated === 'boolean' &&
    (data.numberingIncomplete === undefined || typeof data.numberingIncomplete === 'boolean')
  );
}
