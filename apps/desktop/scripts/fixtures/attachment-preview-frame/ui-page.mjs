import assert from 'node:assert/strict';

const MARGIN = 40;

export default {
  name: 'attachment-preview-frame',
  entry: './preview.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'TextLightbox, FileLightbox, FileBodyView, UnrenderablePlaceholder, OpenInSystemActions, ImageLightbox, PreviewChrome (floating panel, scrim, header), imagePreviewWindow (non-modal image window geometry) and MarkdownRenderer',
  notCovered:
    'Native traffic lights and Electron drag regions (geometry only), real file reads, Windows window controls, video/model/Mermaid viewers and Mobile; dock labels are inline English defaults pending LQA; file stat, document text and image bytes are fixture data; the 「文件已变更」 state is fixture data (its detection and refresh are covered by the targeted vitest); the remote stale copy is fixture data (the refresh outcome handling is covered by the targeted vitest)',
  stubs: {
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview':
      'export function PdfPreview() { throw new Error("PDF is outside this fixture"); }',
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview':
      'export function DrawioPreview() { throw new Error("draw.io is outside this fixture"); }',
  },
  cases: {
    default: { about: 'An archive that cannot be previewed opens in a compact centered panel over the dimmed conversation' },
    markdown: { about: 'A Markdown document in the same floating panel' },
    image: { about: 'An image opens as a right-docked non-modal floating window with the conversation still visible' },
    'image-narrow': {
      about: 'A 320px-wide viewport degrades the image window without horizontal overflow',
      viewport: { width: 320, height: 600 },
    },
    changed: { about: 'The same document panel with the 「文件已变更」 hint at the top right' },
    stale: { about: 'A remote file whose refetch only reached a cached copy, marked 「历史副本」 in the header' },
    'cindy-package': { about: 'A Cindy package shows the Cindy install action instead of system preview' },
  },
  async ready(page) {
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-preview-scrim]') || document.querySelector('[data-lightbox-layer]')) &&
        ([...document.querySelectorAll('img')].some((i) => i.complete && i.naturalWidth === 1600) ||
          document.body.innerText.includes('核对步骤') ||
          document.querySelector('[role=dialog]')?.innerText.includes('59.7 KB')),
    );
    await page.waitForTimeout(300);
  },
  async check(page, ui) {
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const scrim = page.locator('[data-preview-scrim]');
    const isImage = ui.case === 'image' || ui.case === 'image-narrow';

    if (isImage) {
      assert.equal(await scrim.count(), 0, 'image preview must not dim or block the conversation');
      const panel = page.locator('[data-lightbox-layer]');
      assert.equal(await panel.count(), 1);
      const rect = () => panel.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          radius: getComputedStyle(el).borderTopLeftRadius,
        };
      });
      const initial = await rect();
      assert.equal(initial.radius, '12px');
      assert(initial.left >= 0 && initial.right <= viewport.width, 'image window stays inside the viewport horizontally');
      assert(initial.top >= MARGIN - 1 && initial.bottom <= viewport.height, 'image window keeps the title-bar safe area');
      if (viewport.width >= 800) {
        assert(initial.left >= viewport.width * 0.45, 'right dock leaves the left conversation readable');
      }

      const selected = await page.evaluate(() => {
        const node = document.querySelector('[data-conversation-copy]');
        if (!node) return '';
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        return selection?.toString() ?? '';
      });
      assert(selected.includes('已整理完成'), 'conversation text can still be selected and copied');

      const scroll = await page.evaluate(() => {
        const el = document.querySelector('[data-scroll-container]');
        if (!el) return { overflowY: 'missing', changed: false, scrollable: false };
        const overflowY = getComputedStyle(el).overflowY;
        const before = el.scrollTop;
        el.scrollTop = before + 80;
        const after = el.scrollTop;
        el.scrollTop = before;
        return { overflowY, changed: after > before, scrollable: el.scrollHeight > el.clientHeight };
      });
      assert.notEqual(scroll.overflowY, 'hidden');
      if (scroll.scrollable) assert(scroll.changed, 'conversation scroller still responds behind the preview');

      const header = page.locator('[data-preview-drag-handle]');
      const headerBox = await header.boundingBox();
      assert(headerBox, 'image preview has a drag handle');
      const startX = headerBox.x + 12;
      const startY = headerBox.y + headerBox.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(
        Math.max(2, startX - 120),
        Math.min(viewport.height - 8, startY + 80),
        { steps: 6 },
      );
      await page.mouse.up();
      assert.equal(await panel.count(), 1, 'dragging the header does not close the preview');
      const dragged = await rect();
      assert(
        Math.abs(dragged.left - initial.left) > 8 || Math.abs(dragged.top - initial.top) > 8,
        'dragging the header moves the whole preview window',
      );
      assert(dragged.left >= 0 && dragged.right <= viewport.width, 'dragged window stays inside the viewport');
      assert(dragged.top >= MARGIN - 1 && dragged.bottom <= viewport.height, 'dragged window stays below the title bar');

      await page.getByRole('button', { name: 'Dock preview left' }).click();
      const docked = await rect();
      assert(docked.left <= 20, 'dock-left shortcut moves the window to the left edge');
      assert.equal(
        await page.getByRole('button', { name: await ui.t('chat.lightbox.close') }).count(),
        1,
        'close button remains available',
      );

      const resize = page.locator('[data-preview-resize-handle="se"]');
      const resizeBox = await resize.boundingBox();
      assert(resizeBox, 'image preview has a resize handle');
      const beforeResize = await rect();
      await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + resizeBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(Math.max(8, resizeBox.x - 70), Math.max(MARGIN, resizeBox.y - 50), { steps: 6 });
      await page.mouse.up();
      const afterResize = await rect();
      assert(
        afterResize.width < beforeResize.width || afterResize.height < beforeResize.height,
        'resize handle changes the preview window size',
      );
      assert(afterResize.right <= viewport.width && afterResize.bottom <= viewport.height);
      return;
    }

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
