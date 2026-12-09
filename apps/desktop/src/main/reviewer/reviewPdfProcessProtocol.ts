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
