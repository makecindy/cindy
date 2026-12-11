import './pdfNodeDomPolyfills.ts';

import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

import type {
  ReviewPdfInspectProcessResult,
  ReviewPdfPageInspection,
  ReviewPdfTextProcessResult,
  ReviewPdfUtilityRequest,
  ReviewPdfUtilityResponse,
} from './reviewPdfProcessProtocol.js';

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

function hasValidEnvelope(request: Partial<ReviewPdfUtilityRequest>): boolean {
  return (
    typeof request.id === 'string' &&
    request.id.length > 0 &&
    request.data instanceof Uint8Array &&
    Number.isSafeInteger(request.maxInputBytes) &&
    Number(request.maxInputBytes) > 0 &&
    request.data.byteLength <= Number(request.maxInputBytes) &&
    Number.isSafeInteger(request.maxPages) &&
    Number(request.maxPages) > 0
  );
}

function parseRequest(value: unknown): ReviewPdfUtilityRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Partial<ReviewPdfUtilityRequest>;
  if (!hasValidEnvelope(request)) return null;

  if (request.kind === 'extract') {
    const maxChars = (request as { maxChars?: unknown }).maxChars;
    if (!Number.isSafeInteger(maxChars) || Number(maxChars) <= 0) return null;
    return request as ReviewPdfUtilityRequest;
  }

  if (request.kind === 'inspect') {
    const inspect = request as { pages?: unknown; previewChars?: unknown };
    if (!Number.isSafeInteger(inspect.previewChars) || Number(inspect.previewChars) < 0) {
      return null;
    }
    if (
      !Array.isArray(inspect.pages) ||
      !inspect.pages.every((page) => Number.isSafeInteger(page) && Number(page) >= 1)
    ) {
      return null;
    }
    return request as ReviewPdfUtilityRequest;
  }

  return null;
}

export async function extractReviewPdfText(
  data: Uint8Array,
  maxChars: number,
  maxPages: number,
): Promise<ReviewPdfTextProcessResult> {
  const loadingTask = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    useWasm: false,
    stopAtErrors: true,
    maxImageSize: 1,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableFontFace: true,
    enableXfa: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    verbosity: 0,
  });
  let document: Awaited<typeof loadingTask.promise> | null = null;
  try {
    document = await loadingTask.promise;
    const pageLimit = Math.min(document.numPages, maxPages);
    const sections: string[] = [];
    let totalChars = 0;
    let pagesInspected = 0;
    let clipped = false;
    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const textContent = await page.getTextContent();
      pagesInspected = pageNumber;
      const parts: string[] = [];
      for (const item of textContent.items) {
        if (!item || typeof item !== 'object' || !('str' in item)) continue;
        if (typeof item.str !== 'string') continue;
        parts.push(item.str, item.hasEOL ? '\n' : ' ');
      }
      const text = parts
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
      if (!text) continue;
      const section = `--- 第 ${pageNumber} 页 ---\n${text}`;
      const separatorChars = sections.length > 0 ? 2 : 0;
      const remaining = maxChars - totalChars - separatorChars;
      if (section.length > remaining) {
        if (remaining > 0) sections.push(section.slice(0, remaining));
        clipped = true;
        break;
      }
      sections.push(section);
      totalChars += separatorChars + section.length;
    }
    return { sections, pagesInspected, numPages: document.numPages, clipped };
  } finally {
    if (document) await document.destroy().catch(() => undefined);
    else await loadingTask.destroy().catch(() => undefined);
  }
}

const IMAGE_OPS: readonly number[] = [
  pdfjs.OPS.paintImageXObject,
  pdfjs.OPS.paintInlineImageXObject,
  pdfjs.OPS.paintImageMaskXObject,
  pdfjs.OPS.paintImageMaskXObjectGroup,
  pdfjs.OPS.paintInlineImageXObjectGroup,
  pdfjs.OPS.paintImageXObjectRepeat,
  pdfjs.OPS.paintImageMaskXObjectRepeat,
  pdfjs.OPS.paintSolidColorImageMask,
].filter((op): op is number => typeof op === 'number');

const VISIBLE_PAINT_OPS: readonly number[] = [
  pdfjs.OPS.stroke,
  pdfjs.OPS.closeStroke,
  pdfjs.OPS.fill,
  pdfjs.OPS.eoFill,
  pdfjs.OPS.fillStroke,
  pdfjs.OPS.eoFillStroke,
  pdfjs.OPS.closeFillStroke,
  pdfjs.OPS.closeEOFillStroke,
  pdfjs.OPS.shadingFill,
  pdfjs.OPS.showText,
  pdfjs.OPS.showSpacedText,
  pdfjs.OPS.nextLineShowText,
  pdfjs.OPS.nextLineSetSpacingShowText,
  ...IMAGE_OPS,
].filter((op): op is number => typeof op === 'number');

export function pageVisibilityUnverified(
  textChars: number,
  drawOps: number | null,
  imageOps: number | null,
  textFailed = false,
): boolean {
  void textChars;
  return textFailed || drawOps === null || imageOps === null;
}

export function selectPdfPageNumbers(
  numPages: number,
  requestedPages: readonly number[],
  maxPages: number,
): number[] {
  if (requestedPages.length > 0) {
    return [...new Set(requestedPages)]
      .filter((page) => page >= 1 && page <= numPages)
      .sort((left, right) => left - right)
      .slice(0, maxPages);
  }

  const count = Math.max(0, Math.min(numPages, maxPages));
  return Array.from({ length: count }, (_, index) => index + 1);
}

export async function inspectPdfPages(
  data: Uint8Array,
  requestedPages: readonly number[],
  maxPages: number,
  previewChars: number,
): Promise<ReviewPdfInspectProcessResult> {
  const loadingTask = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    useWasm: false,
    stopAtErrors: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableFontFace: true,
    enableXfa: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    verbosity: 0,
  });
  let document: Awaited<typeof loadingTask.promise> | null = null;
  try {
    document = await loadingTask.promise;
    const numPages = document.numPages;

    const selected = selectPdfPageNumbers(numPages, requestedPages, maxPages);

    const pages: ReviewPdfPageInspection[] = [];
    for (const pageNumber of selected) {
      const page = await document.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });

      let text = '';
      let textError: string | undefined;
      try {
        const textContent = await page.getTextContent();
        const parts: string[] = [];
        for (const item of textContent.items) {
          if (!item || typeof item !== 'object' || !('str' in item)) continue;
          if (typeof item.str !== 'string') continue;
          parts.push(item.str, item.hasEOL ? '\n' : ' ');
        }
        text = parts.join('').replace(/\s+/g, ' ').trim();
      } catch (error) {
        textError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      }

      let drawOps: number | null = null;
      let imageOps: number | null = null;
      try {
        const operatorList = await page.getOperatorList();
        const fnArray = operatorList.fnArray;
        let images = 0;
        let visiblePaints = 0;
        for (const fn of fnArray) {
          if (IMAGE_OPS.includes(fn)) images += 1;
          if (VISIBLE_PAINT_OPS.includes(fn)) visiblePaints += 1;
        }
        drawOps = visiblePaints;
        imageOps = images;
      } catch {
        drawOps = null;
        imageOps = null;
      }

      pages.push({
        page: pageNumber,
        width: Math.round(viewport.width * 100) / 100,
        height: Math.round(viewport.height * 100) / 100,
        rotation: viewport.rotation,
        textChars: text.length,
        textPreview: previewChars > 0 ? text.slice(0, previewChars) : '',
        drawOps,
        imageOps,
        blank: textError === undefined && text.length === 0 && drawOps === 0 && imageOps === 0,
        visibilityUnverified: pageVisibilityUnverified(
          text.length,
          drawOps,
          imageOps,
          textError !== undefined,
        ),
        ...(textError !== undefined ? { textError } : {}),
      });
    }
    return { numPages, pagesInspected: pages.length, pages };
  } finally {
    if (document) await document.destroy().catch(() => undefined);
    else await loadingTask.destroy().catch(() => undefined);
  }
}

if (parentPort) {
  let started = false;
  parentPort.on('message', (event) => {
    if (started) return;
    const request = parseRequest(event.data);
    if (!request) return;
    started = true;
    const job =
      request.kind === 'extract'
        ? extractReviewPdfText(request.data, request.maxChars, request.maxPages)
        : inspectPdfPages(
            request.data,
            request.pages,
            request.maxPages,
            request.previewChars,
          );
    void job
      .then<ReviewPdfUtilityResponse, ReviewPdfUtilityResponse>(
        (result) => ({ kind: 'result', id: request.id, ok: true, result }),
        (error) => ({
          kind: 'result',
          id: request.id,
          ok: false,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 8_000),
        }),
      )
      .then((response) => parentPort.postMessage(response));
  });
}
