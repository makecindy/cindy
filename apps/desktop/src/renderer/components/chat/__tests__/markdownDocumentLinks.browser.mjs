import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseOptions, variantsFor } from '../../../../../scripts/ui-page/options.mjs';
import { runPlan } from '../../../../../scripts/ui-page/run.mjs';

const viewportSelector = '[data-text-lightbox-search-root]';
const headingLinks = {
  chinese: ['查看说明', '使用说明'],
  'encoded-chinese': ['查看编码后的说明', '使用说明'],
  english: ['查看英文标题', 'Section'],
  mixed: ['查看 API 说明', '使用 API'],
  line: ['跳到第 61 行', '使用说明'],
};

async function expectHeadingInPreview(page, heading) {
  const preview = page.locator(viewportSelector);
  const target = preview.getByRole('heading', { name: heading, exact: true });
  await target.waitFor();
  try {
    await page.waitForFunction(({ selector, heading }) => {
      const scroller = document.querySelector(selector);
      const target = Array.from(scroller?.querySelectorAll('h3') ?? []).find(el => el.textContent === heading);
      if (!scroller || !target) return false;
      const bounds = scroller.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
    }, { selector: viewportSelector, heading }, { timeout: 4000 });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    const scrollTop = await preview.evaluate(el => el.scrollTop);
    const viewport = await preview.boundingBox();
    const rect = await target.boundingBox();
    assert.fail(`Opened example.md, but preview heading ${heading} is outside its viewport (scrollTop=${scrollTop}, headingTop=${Math.round(rect.y - viewport.y)}, viewportHeight=${Math.round(viewport.height)})`);
  }
}

const definition = {
  name: 'markdown-document-links',
  dir: import.meta.dirname,
  file: import.meta.filename,
  entry: './markdownDocumentLinks.fixture.tsx',
  viewport: { width: 560, height: 420 },
  real: 'Assistant reply, local link resolution in the renderer and document preview scrolling',
  notCovered: 'Native Electron window and filesystem IPC',
  cases: {
    chinese: { about: 'A Chinese fragment opens the document and reveals its heading at click time' },
    'encoded-chinese': { about: 'A percent-encoded Chinese fragment reveals the same heading' },
    english: { about: 'An English fragment reveals the heading in the preview with the same heading in the assistant reply' },
    mixed: { about: 'A fragment containing Chinese and English reveals its heading' },
    line: { about: 'A line anchor scrolls to the requested line' },
    top: { about: 'Plain and unknown fragments open at the top and a link within the document can still scroll' },
    hash: { about: 'A literal hash in a directory, filename or managed file URL identifies the file' },
  },
  async check(page, ui) {
    const preview = page.locator(viewportSelector);
    const top = preview.getByRole('heading', { name: '示例文档', exact: true });
    const unavailable = page.getByText(await ui.t('chat.markdownRenderer.fileUnavailable'), { exact: true });
    async function open(link, heading = top) {
      await page.getByText(link, { exact: true }).click();
      await heading.waitFor();
      assert.equal(await unavailable.count(), 0);
    }
    async function close() {
      await page.keyboard.press('Escape');
      await preview.waitFor({ state: 'hidden' });
    }

    const anchor = headingLinks[ui.case];
    if (anchor) {
      const [link, heading] = anchor;
      await open(link);
      await expectHeadingInPreview(page, heading);
      return;
    }
    if (ui.case === 'hash') {
      for (const [link, title] of [
        ['打开 C# 笔记', 'C# 笔记'],
        ['打开井号草稿', '文件名包含井号的草稿'],
        ['打开附件草稿', '文件名包含井号的草稿'],
      ]) {
        await open(link, preview.getByRole('heading', { name: title, exact: true }));
        await close();
      }
      return;
    }
    for (const link of ['查看不存在的章节', '打开文档']) {
      await open(link);
      assert.equal(await preview.evaluate(el => el.scrollTop), 0, link);
      if (link === '打开文档') {
        await preview.getByRole('link', { name: '文内章节', exact: true }).click();
        await expectHeadingInPreview(page, 'Details');
      }
      await close();
    }
  },
};

test('local Markdown document links from an assistant reply', async (t) => {
  const output = await mkdtemp(path.join(tmpdir(), 'cindy-markdown-document-links-'));
  const options = parseOptions(['--engine', 'chromium', '--case', 'all', '--output', output]);
  const variants = variantsFor(definition, options);
  const summary = await runPlan({ pages: [{ definition, variants }] }, options, t.signal);
  t.diagnostic(`UI evidence: ${summary.evidence}`);
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.variants.length, variants.length);
  for (const variant of summary.variants) {
    await t.test(variant.case, () => {
      assert.equal(variant.status, 'passed', variant.errors.join('\n'));
    });
  }
});
