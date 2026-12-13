import assert from 'node:assert/strict';

export default {
  name: 'sidebar-tabs',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 280 },
  real: 'TabStrip, tab context menu, sorting, wheel handling and local pin storage',
  notCovered: 'Task IPC, application shortcuts and individual tab contents',
  cases: {
    default: { about: 'Pin a tab and navigate an overflowing strip' },
    'restore-last': { about: 'Restore the last active tab after overflow arrows appear' },
  },
  async check(page, ui) {
    const strip = page.getByTestId('right-sidebar-tab-strip');
    const file = strip.locator('[data-tab-pill="file-browser"]');
    const browser = strip.locator('[data-tab-pill="web-browser"]');
    const right = strip.getByRole('button', { name: await ui.t('rightSidebar.tabs.scrollRight') });
    const left = strip.getByRole('button', { name: await ui.t('rightSidebar.tabs.scrollLeft') });
    if (ui.case === 'restore-last') {
      const active = strip.locator('[data-tab-pill="orca-workers"]');
      await right.waitFor();
      await page.waitForFunction(() => {
        const pill = document.querySelector('[data-tab-pill="orca-workers"]');
        const row = pill.closest('.overflow-x-auto').getBoundingClientRect();
        const tab = pill.getBoundingClientRect();
        return tab.left >= row.left - 1 && tab.right <= row.right + 1;
      });
      assert.equal(await right.isDisabled(), true);
      await ui.capture('restored');
      const end = (await active.boundingBox()).x;
      await left.click();
      await page.waitForFunction((x) =>
        document.querySelector('[data-tab-pill="orca-workers"]').getBoundingClientRect().x > x + 50, end);
      return;
    }
    await file.click({ button: 'right' });
    await page.getByRole('menuitem', { name: await ui.t('rightSidebar.tabs.pin') }).click();
    const fixed = page.getByTestId('right-sidebar-fixed-tabs');
    await fixed.waitFor();
    await file.click({ button: 'middle' });
    assert.equal(await fixed.locator('[data-tab-pill]').count(), 1);
    const origin = (await file.boundingBox()).x;
    const start = (await browser.boundingBox()).x;
    const width = await browser.evaluate((pill) => pill.closest('.overflow-x-auto').clientWidth);
    const step = Math.max(48, width * 0.8);
    await browser.hover();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction((x) =>
      Math.abs(document.querySelector('[data-tab-pill="web-browser"]').getBoundingClientRect().x - x) <= 1, start - 120);
    assert.equal((await file.boundingBox()).x, origin);
    for (let remaining = 120; remaining > 0; remaining -= step) {
      await left.click();
      await page.waitForFunction((x) =>
        Math.abs(document.querySelector('[data-tab-pill="web-browser"]').getBoundingClientRect().x - x) <= 1,
      start - Math.max(0, remaining - step));
    }
    await page.waitForFunction((x) =>
      document.querySelector('[data-tab-pill="web-browser"]').getBoundingClientRect().x >= x - 1, start);
    await right.click();
    await page.waitForFunction((x) =>
      document.querySelector('[data-tab-pill="web-browser"]').getBoundingClientRect().x < x - 50, start);
    assert.equal((await file.boundingBox()).x, origin);
    await page.mouse.move(8, 8);
    await ui.capture('pinned-scroll');
    await fixed.getByRole('button', { name: await ui.t('rightSidebar.tabs.unpin') }).click();
    await fixed.waitFor({ state: 'detached' });
    assert.equal(await file.count(), 1);
  },
};
