import assert from 'node:assert/strict';

const MARGIN = 40;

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
    image: { about: 'An image in the same floating panel' },
    changed: { about: 'Refresh changed document with a delayed Git diff and show the updated result' },
    stale: { about: 'A remote file whose refetch only reached a cached copy, marked 「历史副本」 in the header' },
    'cindy-package': { about: 'A Cindy package shows the Cindy install action instead of system preview' },
  },
  async ready(page) {
    await page.waitForFunction(
      () =>
        document.querySelector('[data-preview-scrim]') &&
        ([...document.querySelectorAll('img')].some((i) => i.complete && i.naturalWidth === 1600) ||
          document.body.innerText.includes('核对步骤') ||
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
    if (ui.case === 'stale') {
      const stale = page.getByText(await ui.t('chat.remoteFile.staleBadge'));
      assert.equal(await stale.count(), 1);
    }
    if (ui.case === 'changed') {
      const badge = page.getByRole('button', { name: await ui.t('chat.filePreview.changed') });
      assert.equal(await badge.count(), 1);
      const header = page.locator('header').filter({ has: badge });
      assert.equal(await header.count(), 1);
      await page.getByRole('button', { name: await ui.t('attachmentPreview.more') }).click();
      await page.getByRole('menuitem', { name: await ui.t('chat.agentActionRow.verb.gitDiff') }).click();
      const previous = page.getByText('已核对两张发票', { exact: true });
      await previous.waitFor();
      await badge.click();
      const loading = page.getByText(await ui.t('rightSidebar.review.loadingTitle'), { exact: true });
      const readingFile = page.locator('body[data-reading="file"]');
      await readingFile.waitFor();
      if (ui.role === 'after') {
        await loading.waitFor();
        assert(await previous.isVisible());
      }
      await ui.capture('reading-file');
      await readingFile.dispatchEvent('fixture-read-ready');
      const readingDiff = page.locator('body[data-reading="diff"]');
      await readingDiff.waitFor();
      await badge.waitFor({ state: 'hidden' });
      if (ui.role === 'after') {
        await loading.waitFor();
        assert(await previous.isVisible());
      }
      await ui.capture('reading-changes');
      await readingDiff.dispatchEvent('fixture-read-ready');
      await page.getByText('已核对三张发票', { exact: true }).waitFor();
      assert.equal(await loading.count(), 0);
      assert.equal(await previous.count(), 0);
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
