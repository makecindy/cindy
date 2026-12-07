import type { InspectPdfFn } from '@cindy/mcps';

import { inspectPdfPagesInChild } from '../reviewer/reviewPdfProcess.js';

const MAX_INPUT_BYTES = 64 * 1024 * 1024;

export const inspectPdf: InspectPdfFn = async (input) => {
  const result = await inspectPdfPagesInChild(input.data, {
    timeoutMs: input.timeoutMs,
    maxPages: input.maxPages,
    maxInputBytes: MAX_INPUT_BYTES,
    previewChars: input.previewChars,
    pages: input.pages,
  });
  return {
    numPages: result.numPages,
    pagesInspected: result.pagesInspected,
    pages: result.pages,
  };
};
