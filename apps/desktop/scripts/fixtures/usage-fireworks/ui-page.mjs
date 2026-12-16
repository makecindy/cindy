import assert from 'node:assert/strict';

export default {
  name: 'usage-fireworks',
  entry: './usage-fireworks-fixture.tsx',
  viewport: { width: 820, height: 460 },
  real: 'Desktop milestones, chat fireworks, and reduced-motion notification',
  notCovered: 'Live usage retrieval and the full desktop window',
  cases: {
    default: { about: 'Fireworks appear and disappear against an opaque chat background' },
    milestones: { about: 'Historical milestones show unlock dates and progress' },
    'reduced-motion': { about: 'A static surprise notification appears without animation' },
  },
  async ready(page) {
    await page.locator('[data-fixture-chat]').or(page.getByRole('progressbar')).waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'milestones') {
      assert.equal(await page.locator('time[datetime="2026-05-02"]').count(), 2);
      assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '230000000');
      assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuemax'), '500000000');
      await ui.capture('milestones');
      return;
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => window.__uiPage.emit('usageChanged', {}));
    const fireworks = page.locator('[data-confetti-preset="firework"] canvas');
    const surprise = page.getByText(await ui.t('usageHistory.achievements.unlocked', { tokens: '5,000,000,000' }), { exact: true });
    if (ui.case === 'reduced-motion') {
      await surprise.waitFor();
      assert.equal(await fireworks.count(), 0);
      await ui.capture('surprise');
    } else {
      await fireworks.nth(2).waitFor();
      assert.equal(await surprise.count(), 0);
      const layering = await fireworks.first().evaluate((canvas) => {
        const section = canvas.closest('section');
        const surface = canvas.closest('.usage-fireworks');
        return {
          background: getComputedStyle(section).backgroundColor,
          isolation: getComputedStyle(section).isolation,
          effectZ: getComputedStyle(surface).zIndex,
          pointerEvents: getComputedStyle(surface).pointerEvents,
        };
      });
      assert.notEqual(layering.background, 'rgba(0, 0, 0, 0)');
      assert.equal(layering.isolation, 'isolate');
      assert.equal(layering.effectZ, '-1');
      assert.equal(layering.pointerEvents, 'none');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await ui.capture('fireworks');
      await fireworks.first().waitFor({ state: 'detached' });
    }
  },
};
