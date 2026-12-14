import assert from 'node:assert/strict';
import test from 'node:test';
import { extractReviewArtifactContent } from '../../../../desktop/src/main/reviewer/reviewArtifactContent.js';
import { reviewPdfFixture } from '../../../scripts/host-package-pdf.js';
import { createHostReviewPdf } from './pdf.js';

test('review presents bounded text and coverage warnings from the standalone PDF parser', async () => {
  const pool = createHostReviewPdf();
  const extract = pool.extractor(new AbortController().signal);
  const content = (data: Uint8Array, maxChars: number) =>
    extractReviewArtifactContent({ category: 'pdf', label: 'sample.pdf', data, maxChars }, extract);
  try {
    const complete = await content(reviewPdfFixture(), 500);
    assert.equal(complete.excerpt?.content, '--- 第 1 页 ---\nHost PDF package');
    const clipped = await content(reviewPdfFixture(), 10);
    assert.equal(clipped.excerpt?.content, complete.excerpt.content.slice(0, 10));
    assert.ok(clipped.warnings.some(warning => warning.message.includes('有界摘录')));
    const invalid = await content(Buffer.from('incomplete PDF'), 500);
    assert.equal(invalid.excerpt, null);
    assert.ok(invalid.warnings.some(warning => warning.message.includes('PDF 文字提取失败')));
  } finally { await pool.dispose(); }
});
