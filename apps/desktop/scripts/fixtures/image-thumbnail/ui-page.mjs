import assert from 'node:assert/strict';

const painted = (selector) => [...document.querySelectorAll(selector)].some(
  (image) => image.complete && image.naturalWidth > 0 && getComputedStyle(image).visibility === 'visible',
);

export default {
  name: 'image-thumbnail',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'ChatImageView, ImageLightbox, FileLightbox, RemoteFileWaiting, MediaPreviewTabBody, FileBodyView and useImageThumbnail with real image decoding',
  notCovered: 'Remote transfer, the thumbnail renderer and native media protocols; the fixture supplies both image sizes and decides when the full image arrives.',
  cases: {
    default: { about: 'Open a remote chat image: the thumbnail fills the final frame, then the full image replaces it in place' },
    sidebar: { about: 'The sidebar viewer shows the same thumbnail until the full image arrives' },
    files: { about: 'The file browser shows the small picture above the download progress, then the full picture in the same place' },
    download: { about: 'A picture opened from a file link shows its small version with the download progress, then opens in the viewer' },
  },
  async ready(page) {
    await page.waitForFunction(painted, 'main img, aside img, [data-remote-file-waiting] img');
  },
  async check(page, ui) {
    if (ui.case === 'files' || ui.case === 'download') {
      const waiting = ui.case === 'files' ? 'aside img' : '[data-remote-file-waiting] img';
      const opened = ui.case === 'files' ? 'aside img[alt="plan.png"]' : '[data-lightbox-layer] img:not([data-image-thumbnail])';
      await page.waitForTimeout(400);
      assert.ok((await page.locator(waiting).evaluate((image) => image.naturalWidth)) <= 1024);
      const before = await page.locator(waiting).boundingBox();
      await ui.capture('thumbnail');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture:send-full-image')));
      await page.waitForFunction(painted, opened);
      const after = await page.locator(opened).boundingBox();
      assert.equal(await page.locator(opened).evaluate((image) => image.naturalWidth), 2400);
      if (ui.case === 'files')
        for (const key of ['x', 'y', 'width', 'height'])
          assert.ok(Math.abs(before[key] - after[key]) < 1, `${key} moved from ${before[key]} to ${after[key]}`);
      await ui.capture('full');
      return;
    }
    const scope = ui.case === 'sidebar' ? 'aside' : '[data-lightbox-layer]';
    if (ui.case !== 'sidebar') await page.locator('main img').click();
    const thumbnail = `${scope} img[data-image-thumbnail]`;
    const full = `${scope} img:not([data-image-thumbnail])`;
    await page.waitForFunction(painted, thumbnail);
    await page.waitForTimeout(300);
    const before = await page.locator(thumbnail).boundingBox();
    await ui.capture('thumbnail');
    await page.evaluate(() => window.dispatchEvent(new Event('fixture:send-full-image')));
    await page.waitForFunction(painted, full);
    assert.equal(await page.locator(thumbnail).count(), 0);
    const after = await page.locator(full).boundingBox();
    for (const key of ['x', 'y', 'width', 'height'])
      assert.ok(Math.abs(before[key] - after[key]) < 1, `${key} moved from ${before[key]} to ${after[key]}`);
    assert.equal(await page.locator(full).evaluate((image) => image.naturalWidth), 2400);
    await ui.capture('full');
  },
};
