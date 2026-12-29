export interface ReviewPdfTextProcessResult {
  sections: string[];
  pagesInspected: number;
  numPages: number;
  clipped: boolean;
}

export interface ReviewPdfPageInspection {
  page: number;
  width: number;
  height: number;
  rotation: number;
  textChars: number;
  textPreview: string;
  drawOps: number | null;
  imageOps: number | null;
  blank: boolean;
  visibilityUnverified: boolean;
  textError?: string;
}

export interface ReviewPdfInspectProcessResult {
  numPages: number;
  pagesInspected: number;
  pages: ReviewPdfPageInspection[];
}

export interface ReviewPdfExtractUtilityRequest {
  kind: 'extract';
  id: string;
  data: Uint8Array;
  maxInputBytes: number;
  maxChars: number;
  maxPages: number;
}

export interface ReviewPdfInspectUtilityRequest {
  kind: 'inspect';
  id: string;
  data: Uint8Array;
  maxInputBytes: number;
  pages: number[];
  maxPages: number;
  previewChars: number;
}

export type ReviewPdfUtilityRequest =
  | ReviewPdfExtractUtilityRequest
  | ReviewPdfInspectUtilityRequest;

export type ReviewPdfUtilityResponse =
  | {
      kind: 'result';
      id: string;
      ok: true;
      result: ReviewPdfTextProcessResult | ReviewPdfInspectProcessResult;
    }
  | { kind: 'result'; id: string; ok: false; error: string };

export function isReviewPdfTextProcessResult(
  value: unknown,
  maxChars: number,
  maxPages: number,
): value is ReviewPdfTextProcessResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Array.isArray(record.sections) &&
    record.sections.every((section) => typeof section === 'string') &&
    record.sections.join('\n\n').length <= maxChars &&
    Number.isSafeInteger(record.pagesInspected) &&
    Number(record.pagesInspected) >= 0 &&
    Number(record.pagesInspected) <= maxPages &&
    Number.isSafeInteger(record.numPages) &&
    Number(record.numPages) >= Number(record.pagesInspected) &&
    typeof record.clipped === 'boolean'
  );
}

function isReviewPdfPageInspection(
  value: unknown,
  maxPages: number,
): value is ReviewPdfPageInspection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  const nullableCount = (v: unknown) =>
    v === null || (Number.isSafeInteger(v) && Number(v) >= 0);
  return (
    Number.isSafeInteger(page.page) &&
    Number(page.page) >= 1 &&
    typeof page.width === 'number' &&
    Number.isFinite(page.width) &&
    typeof page.height === 'number' &&
    Number.isFinite(page.height) &&
    Number.isSafeInteger(page.rotation) &&
    Number.isSafeInteger(page.textChars) &&
    Number(page.textChars) >= 0 &&
    typeof page.textPreview === 'string' &&
    nullableCount(page.drawOps) &&
    nullableCount(page.imageOps) &&
    typeof page.blank === 'boolean' &&
    typeof page.visibilityUnverified === 'boolean' &&
    (page.textError === undefined || typeof page.textError === 'string') &&
    maxPages > 0
  );
}

export function isReviewPdfInspectProcessResult(
  value: unknown,
  maxPages: number,
): value is ReviewPdfInspectProcessResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(record.numPages) &&
    Number(record.numPages) >= 0 &&
    Number.isSafeInteger(record.pagesInspected) &&
    Number(record.pagesInspected) >= 0 &&
    Number(record.pagesInspected) <= maxPages &&
    Array.isArray(record.pages) &&
    record.pages.length === Number(record.pagesInspected) &&
    record.pages.every((page) => isReviewPdfPageInspection(page, maxPages))
  );
}
