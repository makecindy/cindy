import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const position = 2.75;

async function checkFrame(page, selector) {
  await page.waitForFunction(selector => {
    const player = document.querySelector(selector);
    return player?.readyState >= 2 && !player.seeking;
  }, selector);
  const time = await page.locator(selector).evaluate(el => el.currentTime);
  assert.ok(Math.abs(time - position) < 0.01, `${selector} at ${time}s instead of ${position}s`);
}

export default {
  name: 'media-sidebar',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 740 },
  real: 'ChatImageView, ImageLightbox, ChatVideoView, native video playback, TextLightbox, FileLightbox, XlsxPreview, FileBrowserBody, tab store and RightSidebarShell',
  notCovered: 'Conversation layout, input and file reads are fixtures. The local MP4 is served via a seekable Blob. No database, detached window or native media protocols.',
  cases: {
    default: { about: 'Move an image preview into a sidebar tab and keep typing and scrolling' },
    video: { about: 'Open the current frame directly in the sidebar and keep it paused while typing' },
    document: { about: 'Open a Markdown attachment in the sidebar file browser and keep chatting' },
    sheet: { about: 'Move a spreadsheet from the file preview into the sidebar and keep viewing its cells' },
    archive: { about: 'An unsupported binary attachment keeps its download and system actions' },
  },
  async ready(page) {
    await page.waitForFunction(() => Boolean(document.querySelector('[data-attachment]')) ||
      document.querySelector('main img')?.naturalWidth > 0 ||
      document.querySelector('main video')?.readyState >= 2);
  },
  async check(page, ui) {
    const video = ui.case === 'video';
    const note = ui.case === 'document' || ui.case === 'sheet';
    const open = page.getByRole('button', { name: await ui.t('chat.markdownRenderer.openInSidebarBrowser') });
    if (note || ui.case === 'archive') {
      await page.locator('[data-attachment]').click();
      if (ui.case === 'archive') {
        await page.getByText(await ui.t('ccAgent.workdirBrowse.unrenderable.notSupported')).waitFor();
        assert.equal(await open.count(), 0);
        return;
      }
      if (ui.case === 'sheet') await page.getByRole('cell', { name: '晨光透过窗帘' }).waitFor();
    } else if (video) {
      const clip = await readFile(new URL('../../../src/renderer/assets/wallpapers/cindy-studio.mp4', import.meta.url));
      await page.locator('main video').evaluate((el, base64) => {
        const src = el.src;
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
        const supplySeekableClip = () => {
          for (const player of document.querySelectorAll('video')) {
            if (player.src === src) player.src = url;
          }
        };
        new MutationObserver(supplySeekableClip).observe(document.body, { childList: true, subtree: true });
        supplySeekableClip();
      }, clip.toString('base64'));
      await page.waitForFunction(() => document.querySelector('main video').readyState >= 2);
      await page.locator('main video').evaluate((el, time) => { el.currentTime = time; }, position);
      await checkFrame(page, 'main video');
    } else {
      await page.locator('main img').click();
    }
    await open.waitFor();
    if (!video) await ui.capture('lightbox');
    await open.click();
    await page.locator('[data-preview-scrim]').waitFor({ state: 'detached' });
    const image = page.locator('aside img[alt="伙伴头像.png"]');
    if (ui.case === 'sheet') {
      await page.locator('aside').getByRole('cell', { name: '晨光透过窗帘' }).waitFor();
    } else if (note) {
      await page.locator('aside').getByText('工作室的早晨', { exact: true }).first().waitFor();
    } else if (video) {
      await checkFrame(page, 'aside video');
    } else {
      await image.waitFor();
      await image.evaluate(el => el.decode());
    }
    const draft = page.locator('main textarea');
    await draft.fill(note ? '第二个镜头可以多停留一秒。' : video ? '这一帧的光线可以再柔和一些。' : '第二排左边这张，背景再亮一点。');
    assert.equal(await draft.evaluate(el => document.activeElement === el), true);
    await ui.capture('side-by-side');
    const chat = page.locator('main [data-scroll-container]');
    await chat.hover();
    await page.mouse.wheel(0, 80);
    await page.waitForFunction(() => document.querySelector('[data-scroll-container]').scrollTop > 0);
    if (note) return;
    if (video) {
      assert.equal(await page.locator('aside video').evaluate(el => el.paused && el.controls), true);
      return;
    }
    await image.click();
    assert.equal(await image.evaluate(el => el.offsetWidth === el.naturalWidth), true);
  },
};
