import assert from 'node:assert/strict';

export default {
  name: 'usage-fireworks',
  entry: './usage-fireworks-fixture.tsx',
  viewport: { width: 820, height: 460 },
  real: 'Desktop fireworks and reduced-motion notification',
  notCovered: 'Live usage retrieval and the full desktop window',
  cases: {
    default: { about: 'Fireworks appear and disappear behind a conversation' },
    'reduced-motion': { about: 'A static surprise notification appears without animation' },
  },
  async ready(page) {
    await page.locator('[data-fixture-chat]').waitFor();
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => window.__uiPage.emit('usageChanged', {}));
    const fireworks = page.locator('[data-confetti-preset="firework"] canvas');
    const surprise = page.getByText(await ui.t('usageFireworks.surprise'), { exact: true });
    if (ui.case === 'reduced-motion') {
      await surprise.waitFor();
      assert.equal(await fireworks.count(), 0);
      await ui.capture('surprise');
    } else {
      await fireworks.nth(2).waitFor();
      assert.equal(await surprise.count(), 0);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await ui.capture('fireworks');
      await fireworks.first().waitFor({ state: 'detached' });
    }
  },
};
