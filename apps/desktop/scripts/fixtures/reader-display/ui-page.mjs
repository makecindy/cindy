import assert from 'node:assert/strict';

export default {
  name: 'reader-display',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 760 },
  real: 'ReaderDisplayMenu, FileBodyView, TextLightbox, CodeMirror themes, product typography, themes and translations',
  notCovered: 'Filesystem/IPC and the full sidebar shell',
  cases: {
    default: { about: 'Markdown in the sidebar reader: size, spacing and background apply while reading' },
    code: { about: 'Code keeps readable syntax colors on every reading background' },
    lightbox: { about: 'Markdown opened from chat uses the same options', viewport: { width: 1000, height: 800 } },
  },
  async check(page, ui) {
    const lightbox = ui.case === 'lightbox';
    const surface = page.locator('[data-text-lightbox-search-root], .cm-editor').first();
    await surface.waitFor();
    const text = lightbox ? surface.locator('p').first() : surface.locator('.cm-line').nth(2);
    const fontSize = () => text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    const background = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-reader-palette]:not(.reader-swatch)');
        return el ? getComputedStyle(el).backgroundColor : null;
      });
    const before = await fontSize();
    await page.getByTestId('reader-display-trigger').click();
    const larger = page.getByRole('button', { name: await ui.t('readerDisplay.larger'), exact: true });
    await larger.waitFor();
    await ui.capture('menu');
    await larger.click();
    await larger.click();
    assert.ok(Math.abs((await fontSize()) / before - 1.3) < 0.02, 'Text must grow with the chosen size');
    await page.getByRole('radio', { name: await ui.t('readerDisplay.spacing.relaxed'), exact: true }).click();
    assert.equal(await background(), null);
    for (const palette of ['white', 'sepia', 'green', 'night']) {
      await page.getByRole('button', { name: await ui.t(`readerDisplay.palette.${palette}`) }).click();
      assert.notEqual(await background(), null);
      await ui.capture(palette);
    }
    await page.keyboard.press('Escape');
    await larger.waitFor({ state: 'detached' });
    assert.equal(await surface.isVisible(), true, 'Escape closes only the options');
    if (ui.case === 'default') {
      await page.locator('.cm-scroller').evaluate((el) => { el.scrollTop = 1400; });
      await page.waitForTimeout(200);
      const top = () =>
        page.locator('.cm-scroller').evaluate((el) => {
          const y = el.getBoundingClientRect().top;
          const line = [...el.querySelectorAll('.cm-line')].find((node) => node.getBoundingClientRect().bottom > y + 1);
          return line?.textContent;
        });
      const reading = await top();
      await page.getByTestId('reader-display-trigger').click();
      await larger.click();
      await page.waitForTimeout(200);
      assert.equal(await top(), reading, 'The line being read stays at the top');
      await page.keyboard.press('Escape');
    }
  },
};
