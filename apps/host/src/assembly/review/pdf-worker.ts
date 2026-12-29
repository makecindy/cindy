import { parentPort, workerData } from 'node:worker_threads';
import { extractReviewPdfText, inspectPdfPages } from '../../../../desktop/src/main/reviewer/reviewPdfUtilityProcess.ts';
import type { ReviewPdfUtilityRequest } from '../../../../desktop/src/main/reviewer/reviewPdfProcessProtocol.js';

async function run(request: ReviewPdfUtilityRequest) {
  try {
    if (!request || typeof request !== 'object' || !(request.data instanceof Uint8Array)) {
      throw new Error('Invalid PDF input');
    }
    if (request.kind === 'extract') {
      if (
        request.data.byteLength > 20 * 1024 * 1024 ||
        !Number.isSafeInteger(request.maxPages) ||
        request.maxPages < 1 ||
        request.maxPages > 40 ||
        !Number.isSafeInteger(request.maxChars) ||
        request.maxChars < 1 ||
        request.maxChars > 24_000
      ) throw new Error('Invalid PDF input');
      const result = await extractReviewPdfText(request.data, request.maxChars, request.maxPages);
      parentPort!.postMessage({ id: request.id, ok: true, result });
      return;
    }
    if (request.kind === 'inspect') {
      if (
        request.data.byteLength > 64 * 1024 * 1024 ||
        !Number.isSafeInteger(request.maxPages) ||
        request.maxPages < 1 ||
        request.maxPages > 200 ||
        !Number.isSafeInteger(request.previewChars) ||
        request.previewChars < 0 ||
        request.previewChars > 4_000 ||
        !Array.isArray(request.pages) ||
        !request.pages.every((page) => Number.isSafeInteger(page) && page >= 1)
      ) throw new Error('Invalid PDF input');
      const result = await inspectPdfPages(request.data, request.pages, request.maxPages, request.previewChars);
      parentPort!.postMessage({ id: request.id, ok: true, result });
      return;
    }
    throw new Error('Invalid PDF input');
  } catch (error) {
    const password = error instanceof Error && /password/i.test(error.message);
    parentPort!.postMessage({ id: request?.id, ok: false, error: password ? 'PDF password required' : 'PDF processing failed' });
  }
}

await run(workerData);
