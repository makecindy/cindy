import assert from 'node:assert/strict';

export default {
  name: 'remote-file-waiting',
  entry: './preview.tsx',
  viewport: { width: 1280, height: 860 },
  real: 'FileLightbox, VideoLightbox, FileBodyView, MediaPreviewTabBody, RemoteFileWaiting, DownloadMeter, FileTypeTile and PreviewChrome',
  notCovered:
    'Real device transfers and playback: progress events, the video cover and the pending video source are fixture data; cancel, fallback and timing are covered by the targeted vitest',
  stubs: {
    'src/shared/videoCoverUrl':
      'export const videoCoverUrl = () => globalThis.fixtureVideoCover; export const isVideoCoverUrl = () => false;',
  },
  cases: {
    default: { about: 'A remote archive being fetched: file icon, percent, size, speed and time left' },
    video: { about: 'A remote video that has to be downloaded first, shown with its cover and progress' },
    opening: { about: 'A remote video waiting for its first frame, shown with its cover instead of an empty panel' },
    files: { about: 'The file browser streams a video and warns before opening an older local copy' },
    sidebar: { about: 'A remote video in the sidebar viewer that could not start playing and is downloaded instead' },
    narrow: { about: 'The video download in a small window', viewport: { width: 640, height: 520 } },
  },
  async ready(page) {
    await page.waitForFunction(() => {
      const waiting = document.querySelector('[data-remote-file-waiting]');
      return waiting && (['opening', 'files'].includes(document.body.dataset.fixtureCase)
        ? waiting.querySelector('[role=status]')
        : waiting.querySelector('[role=progressbar][aria-valuenow="38"]'));
    });
    await page.waitForTimeout(400);
  },
  async check(page, ui) {
    const waiting = page.locator('[data-remote-file-waiting]');
    assert.equal(await waiting.count(), 1);
    const inside = await waiting.evaluate((el) => {
      const outer = el.getBoundingClientRect();
      return [...el.querySelectorAll('img, svg, [role=status]')].every((child) => {
        const r = child.getBoundingClientRect();
        return r.top >= outer.top && r.bottom <= outer.bottom && r.left >= outer.left && r.right <= outer.right;
      });
    });
    assert(inside, 'cover and progress must stay inside the preview');
    assert.equal(await waiting.locator('img').count(), ui.case === 'default' ? 0 : 1);
    if (ui.case === 'opening') return;
    if (ui.case === 'files') {
      await ui.capture('opening');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture:send-video')));
      await waiting.waitFor({ state: 'detached' });
      const video = page.locator('aside video');
      assert(await video.evaluate((el) => el.readyState >= 2 && el.videoWidth > 0 && getComputedStyle(el).opacity === '1'));
      await ui.capture('playing');
      await page.locator('aside').getByRole('button').first().click();
      await page.getByRole('alertdialog').waitFor();
      await ui.capture('stale-copy');
      return;
    }
    const text = await waiting.innerText();
    for (const part of ['38%', '24 MB', '64 MB', '4.0 MB/s']) assert(text.includes(part), `${part} missing in ${text}`);
  },
};
