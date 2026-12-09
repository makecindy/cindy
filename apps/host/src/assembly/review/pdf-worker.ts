import { extractReviewPdfText } from '../../../../desktop/src/main/reviewer/reviewPdfUtilityProcess.ts';
import type { ReviewPdfExtractUtilityRequest } from '../../../../desktop/src/main/reviewer/reviewPdfProcessProtocol.js';

process.once('message', async (request: ReviewPdfExtractUtilityRequest) => {
  try {
    if (request.kind !== 'extract' || !(request.data instanceof Uint8Array) ||
        request.data.byteLength > 20 * 1024 * 1024 || !Number.isSafeInteger(request.maxPages) ||
        request.maxPages < 1 || request.maxPages > 40 || !Number.isSafeInteger(request.maxChars) ||
        request.maxChars < 1 || request.maxChars > 24_000) throw new Error('Invalid PDF input');
    const result = await extractReviewPdfText(request.data, request.maxChars, request.maxPages);
    process.send?.({ id: request.id, ok: true, result });
  } catch (error) {
    const password = error instanceof Error && /password/i.test(error.message);
    process.send?.({ id: request?.id, ok: false, error: password ? 'PDF password required' : 'PDF text extraction failed' });
  }
});
