import type { DocxPreviewBlock, DocxPreviewData } from '../shared/docxPreview.js';

export interface DocxPreviewProcessRequest {
  id: number;
  archive: Uint8Array;
}

export interface DocxPreviewProcessError {
  code: string;
  message: string;
}

export interface DocxPreviewProcessResponse {
  id: number;
  data?: DocxPreviewData;
  error?: DocxPreviewProcessError;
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
    case 'table':
      return (
        Array.isArray(block.rows) &&
        block.rows.every(
          (row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'),
        )
      );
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
