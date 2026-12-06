import assert from 'node:assert/strict';
export default {
  name: 'issue6796-preview',
  entry: './preview.tsx',
  viewport: { width: 720, height: 1100 },
  real: 'UserMessage, BotGroupMessageAttachments, ChatImageView, ChatLoadingImage and ImageLightbox; no fixture CSS overrides',
  notCovered:
    'Live sending/storage, remote media transport, native copy/reveal, mobile and Windows',
  cases: {
    default: { about: 'Companion mixed and image-only long attachments' },
    boundaries: { about: 'Ratio above/equal 3, portrait, landscape and unchanged tool output' },
    shared: { about: 'Task and group attachment, including 180px container' },
    strip: { about: 'One, two, three and five user attachments, top crop, banner and small icon' },
    replacement: { about: 'Replace long image with ordinary portrait after loading' },
  },
  async ready(page) {
    await page.waitForFunction(
      () =>
        document.querySelectorAll('img[data-gallery-src]').length > 0 &&
        [...document.querySelectorAll('img[data-gallery-src]')].every(
          (i) => i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().height > 0,
        ),
    );
  },
  async check(page, ui) {
    const imgs = page.locator('img[data-gallery-src]');
    for (const image of await imgs.all()) {
      const data = await image.evaluate((i) => ({
        w: i.getBoundingClientRect().width,
        h: i.getBoundingClientRect().height,
        nw: i.naturalWidth,
        nh: i.naturalHeight,
        fit: getComputedStyle(i).objectFit,
        hint: i.getAttribute('aria-describedby'),
        alt: i.alt,
        tile: i.closest('[data-user-image-tile]') !== null,
      }));
      const long = data.nh / data.nw > 3 && data.alt !== 'tool.png';
      assert.equal(Boolean(data.hint), long);
      if (data.tile) {
        assert.equal(data.fit, data.nw === 18 ? 'scale-down' : 'cover');
        if (ui.case !== 'strip') assert.equal(data.h, 176);
      } else if (long) {
        assert.equal(data.fit, 'cover');
        assert(data.w <= 240);
        assert(Math.abs(data.w - data.h) < 1);
      } else assert.equal(data.fit, 'contain');
    }
    if (ui.case === 'strip') {
      const strips = page.locator('[data-user-image-strip]');
      for (const [index, height] of [176, 132, 104, 104].entries()) {
        const boxes = await strips.nth(index).locator('[data-user-image-tile]').evaluateAll(tiles =>
          tiles.map(tile => ({ top: tile.offsetTop, height: tile.offsetHeight })));
        assert.equal(boxes.length, [1, 2, 3, 5][index]);
        assert(boxes.every(box => box.height === height && box.top === boxes[0].top));
      }
      const crowded = strips.last();
      await page.keyboard.press('Tab');
      await imgs.first().focus();
      const focusRing = await imgs.first().evaluate(image =>
        getComputedStyle(image.parentElement, '::after').boxShadow);
      assert.match(focusRing, /inset/);
      const overflow = await crowded.evaluate(el => el.scrollWidth - el.clientWidth);
      assert(overflow > 0);
      await crowded.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      await page.waitForFunction(() => document.querySelector('[data-user-image-strip].user-image-strip--fade-left'));
      assert(!await crowded.evaluate(el => el.classList.contains('user-image-strip--fade-right')));
      assert.match(await crowded.evaluate(el => getComputedStyle(el).maskImage), /linear-gradient/);
      const share = page.getByRole('button', { name: 'Preview share clone' });
      await share.click();
      const exported = page.locator('[data-preview-share] [data-user-image-strip]');
      const allVisible = await exported.evaluate(el => {
        const root = el.closest('[data-preview-share]');
        const first = el.firstElementChild.getBoundingClientRect();
        const last = el.lastElementChild.getBoundingClientRect();
        const left = root.getBoundingClientRect().left;
        return first.left >= left - 1 && last.right <= left + root.scrollWidth + 1;
      });
      assert(allVisible, 'export includes both ends of the scrollable strip');
      // Match the chat stream's scrolling pane; the application shell locks window scrolling.
      const stream = page.locator('[data-ui-page-subject]');
      await stream.evaluate(el => { el.style.height = '420px'; el.style.overflowY = 'auto'; });
      await crowded.scrollIntoViewIfNeeded();
      await crowded.hover();
      const before = await stream.evaluate(el => el.scrollTop);
      const x = await crowded.evaluate(el => el.scrollLeft);
      await page.mouse.wheel(0, -110);
      await page.waitForFunction(y => document.querySelector('[data-ui-page-subject]').scrollTop < y, before);
      assert.equal(await crowded.evaluate(el => el.scrollLeft), x);
      return;
    }
    if (ui.case === 'replacement') {
      await page.getByRole('button', { name: 'Switch sample' }).click();
      await page.waitForFunction(
        () => document.querySelector('img[data-gallery-src]').naturalHeight === 2400,
      );
      assert.equal(await imgs.first().getAttribute('aria-describedby'), null);
      await ui.capture('ordinary-replacement');
      return;
    }
    if (ui.case !== 'default') return;
    const trigger = imgs.first();
    const src = await trigger.getAttribute('src');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() =>
      [...document.querySelectorAll('img:not([data-gallery-src])')].some(
        (i) => i.naturalHeight === 6000,
      ),
    );
    const original = page.locator('img:not([data-gallery-src])').filter({ visible: true }).first();
    assert.equal(await original.getAttribute('src'), src);
    assert.equal(await original.evaluate((i) => i.naturalHeight), 6000);
    await ui.capture('full-original');
    await page.keyboard.press('+');
    await page.waitForFunction(() =>
      [...document.querySelectorAll('img:not([data-gallery-src])')].some(
        (i) =>
          i.parentElement.style.transform.includes('scale(') &&
          !i.parentElement.style.transform.includes('scale(1)'),
      ),
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.hasAttribute('data-gallery-src'));
  },
};
