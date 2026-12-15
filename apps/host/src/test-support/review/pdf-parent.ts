import { pathToFileURL } from 'node:url';
import { createHostReviewPdf } from '../../assembly/review/pdf.js';

const pool = createHostReviewPdf(pathToFileURL(process.argv[2]!));
process.send?.({ ready: true });
await pool.extractor(new AbortController().signal)(async () => Buffer.from('orphan'), 100, {
  maxInputBytes: 1000, maxPages: 1, timeoutMs: 5000,
});
