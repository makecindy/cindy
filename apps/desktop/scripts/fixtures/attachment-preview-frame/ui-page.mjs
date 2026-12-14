import assert from 'node:assert/strict';

const MARGIN = 40;

const lineDocument = [
  '# HTML 行号核对',
  '',
  '  <div>',
  '    <p>开头正文</p>',
  '    <script>',
  '      window.__htmlExecuted = true;',
  '    </script>',
  '    <details>',
  '      <summary>分节标题</summary>',
  ...Array.from({ length: 32 }, (_, index) => `      <p>上文段落 ${index + 1}</p>`),
  '      <div>',
  '        <p>',
  '          跳转目标：嵌套正文',
  '        </p>',
  '      </div>',
  ...Array.from({ length: 24 }, (_, index) => `      <p>后续段落 ${index + 1}</p>`),
  '    </details>',
  '  </div>',
].join('\n');
const initialLine = lineDocument.split('\n').findIndex(line => line.trim() === '<p>') + 1;

export default {
  name: 'attachment-preview-frame',
  entry: './preview.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'TextLightbox, FileLightbox, FileBodyView, UnrenderablePlaceholder, OpenInSystemActions, ImageLightbox, PreviewChrome (floating panel, scrim, header) and MarkdownRenderer',
  notCovered:
    'Native traffic lights and Electron drag regions (geometry only), real file reads, Windows window controls, video/model/Mermaid viewers and Mobile; file stat, document text and image bytes are fixture data; the 「文件已变更」 state is fixture data (its detection and refresh are covered by the targeted vitest); the remote stale copy is fixture data (the refresh outcome handling is covered by the targeted vitest)',
  stubs: {
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview':
      'export function PdfPreview() { throw new Error("PDF is outside this fixture"); }',
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview':
      'export function DrawioPreview() { throw new Error("draw.io is outside this fixture"); }',
  },
  cases: {
    default: { about: 'An archive that cannot be previewed opens in a compact centered panel over the dimmed conversation' },
    markdown: { about: 'A Markdown document in the same floating panel' },
    'html-content': { about: '#10888: HTML-block text remains readable without executing HTML or loading its resources' },
    'html-lines': {
      about: 'Later nested HTML paragraph opens at its original source line after omitted script content',
      data: { document: lineDocument, initialLine },
    },
    image: { about: 'An image in the same floating panel' },
    changed: { about: 'The same document panel with the 「文件已变更」 hint at the top right' },
    stale: { about: 'A remote file whose refetch only reached a cached copy, marked 「历史副本」 in the header' },
    'cindy-package': { about: 'A Cindy package shows the Cindy install action instead of system preview' },
  },
  async ready(page) {
    await page.waitForFunction(
      () =>
        document.querySelector('[data-preview-scrim]') &&
        ([...document.querySelectorAll('img')].some((i) => i.complete && i.naturalWidth === 1600) ||
          document.body.innerText.includes('核对步骤') ||
          document.body.innerText.includes('HTML 正文核对') ||
          document.body.innerText.includes('HTML 行号核对') ||
          document.querySelector('[role=dialog]')?.innerText.includes('59.7 KB')),
    );
    await page.waitForTimeout(300);
  },
  async check(page, ui) {
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const scrim = page.locator('[data-preview-scrim]');
    assert.equal(await scrim.count(), 1);
    const header = page.locator('header').filter({ has: page.getByRole('button', { name: await ui.t('chat.lightbox.close') }) });
    const panel = await header.evaluate((el) => {
      let node = el.parentElement;
      while (node && getComputedStyle(node).position !== 'fixed') node = node.parentElement;
      const r = node.getBoundingClientRect();
      return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, radius: getComputedStyle(node).borderTopLeftRadius };
    });
    assert.equal(panel.radius, '12px');
    if (ui.case === 'default' || ui.case === 'stale' || ui.case === 'cindy-package') {
      assert.equal(panel.right - panel.left, 480);
      assert.equal(panel.bottom - panel.top, 360);
      assert(Math.abs(panel.left - (viewport.width - panel.right)) <= 1);
      assert(Math.abs(panel.top - (viewport.height - panel.bottom)) <= 1);
    } else {
      assert.equal(panel.top, MARGIN);
      assert.equal(panel.left, MARGIN);
      assert.equal(viewport.width - panel.right, MARGIN);
      assert.equal(viewport.height - panel.bottom, MARGIN);
    }
    if (ui.case === 'html-lines') {
      const body = page.locator('[data-text-lightbox-search-root]');
      const target = body.locator('p').filter({ hasText: '跳转目标：嵌套正文' });
      assert.equal(await target.getAttribute('data-source-line'), String(ui.data.initialLine));
      await page.waitForFunction(() => {
        const scroller = document.querySelector('[data-text-lightbox-search-root]');
        const target = [...scroller.querySelectorAll('p')].find(node => node.textContent.includes('跳转目标：嵌套正文'));
        return scroller.scrollTop > 0 && Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 2;
      });
      assert.equal(await page.evaluate(() => window.__htmlExecuted), undefined);
      await ui.capture('line-jump');
      return;
    }
    if (ui.case === 'html-content') {
      const body = page.locator('[data-text-lightbox-search-root]');
      const text = await body.innerText();
      for (const expected of ['容器正文与嵌套文字', '展开标题', '第一段正文', '第二段正文', '换行内容', '名称 | 数量', '苹果 | 2', '安全正文链接标签正文']) {
        assert(text.includes(expected), `Missing HTML text: ${expected}`);
      }
      assert.equal(await body.locator('details, summary, iframe, object, embed, script, style, img, #html-injection, [onclick], [onerror], a[href^="javascript:"]').count(), 0);
      assert.equal(await page.evaluate(() => window.__htmlExecuted), undefined);
      assert.equal(await body.locator('strong').innerText(), '普通 Markdown');
      assert.equal(await body.locator('pre code').innerText(), '<div><script>literal_code()</script></div>\n');
      const inert = body.locator('p').filter({ hasText: 'cindy://session/abc /tmp/review.txt' });
      assert.equal(await inert.count(), 1);
      assert.equal(await inert.locator('a, button, [role="button"]').count(), 0);
      assert.equal(await body.getByRole('link', { name: '普通链接', exact: true }).getAttribute('href'), 'https://example.com/document');
      await ui.capture('html-text-preserved');
      await page.getByRole('button', { name: await ui.t('attachmentPreview.more'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('attachmentPreview.source'), exact: true }).click();
      await page.waitForSelector('.cm-content');
      assert((await page.locator('.cm-content').innerText()).includes('<details><summary>展开标题</summary>'));
      await page.getByRole('button', { name: await ui.t('attachmentPreview.more'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('attachmentPreview.rendered'), exact: true }).click();
      await page.waitForSelector('[data-text-lightbox-search-root]');
      return;
    }
    if (ui.case === 'stale') {
      const stale = page.getByText(await ui.t('chat.remoteFile.staleBadge'));
      assert.equal(await stale.count(), 1);
    }
    if (ui.case === 'changed') {
      const badge = page.getByRole('button', { name: await ui.t('chat.filePreview.changed') });
      assert.equal(await badge.count(), 1);
      const header = page.locator('header').filter({ has: badge });
      assert.equal(await header.count(), 1);
      await badge.click();
    }
    if (ui.case === 'cindy-package') {
      const dialog = page.getByRole('dialog');
      await dialog.getByText(await ui.t('cindyFiles.packageReadyHint'), { exact: true }).waitFor();
      const install = dialog.getByRole('button', { name: await ui.t('cindyFiles.installInCindy'), exact: true });
      await page.getByRole('button', { name: await ui.t('attachmentPreview.more') }).click();
      assert.equal(await page.getByRole('menuitem', { name: await ui.t('ccAgent.workdirBrowse.systemPreview') }).count(), 0);
      await page.keyboard.press('Escape');
      await install.click();
      await page.waitForFunction(() => !document.querySelector('[data-preview-scrim]') && document.body.dataset.cindyPackageOpened === 'true');
    }
    if (ui.case !== 'default') return;
    const dialog = page.getByRole('dialog');
    assert.equal(await dialog.getByText(/cache-473d6dd49fb70e80510e/).count(), 0);
    assert.equal(await dialog.getByRole('button', { name: await ui.t('ccAgent.workdirBrowse.unrenderable.openInSystem') }).count(), 1);
    await page.getByRole('button', { name: await ui.t('attachmentPreview.more') }).click();
    assert.equal(await page.getByRole('menuitem', { name: await ui.t('ccAgent.workdirBrowse.systemPreview') }).count(), 1);
    await page.getByRole('menuitem', { name: await ui.t('chat.lightbox.openInExplorer') }).click();
    const revealError = await ui.t('ccAgent.common.openFolderFailed');
    await page.getByText(revealError, { exact: true }).waitFor({ state: 'visible', timeout: 3000 });
    await page.mouse.click(viewport.width / 2, viewport.height - 12);
    await page.waitForFunction(() => !document.querySelector('[data-preview-scrim]'));
  },
};
