import assert from 'node:assert/strict';
export default {
  name: 'year-recap',
  entry: './year-recap.tsx',
  viewport: { width: 1180, height: 820 },
  real: 'Desktop recap dialog, theme rendering, chapter controls and translated labels',
  notCovered: 'Production analytics, peer refresh, native clipboard and video download',
  cases: {
    workbench: {
      about: 'Yearly model providers and active computers',
    },
    consent: { about: 'Selected computers, optional consent, and the privacy notice' },
    growth: { about: 'Model 1 doubles its usage while its share falls from 80% to 40%' },
    entry: { about: 'An eligible invitation and the permanent one-day shortcut in a narrow window' },
    default: { about: 'Scroll rankings, inspect a date and keep it when switching themes' },
    'first-day': { about: 'One active day, one long model name, no timeline or empty slots' },
    'three-days': { about: 'Three dates months apart, two models and no empty days' },
    'dates-only': { about: 'Only daily totals without model names' },
    summary: { about: 'Partial history without daily model breakdown and a landscape poster' },
  },
  async ready(page) {
    if (await page.locator('[data-recap-entries]').count()) return;
    await page.locator('button[aria-haspopup="dialog"] , button[data-settings-search-action]').click();
    await page.getByRole('dialog').waitFor();
  },
  async check(page, ui) {
    const dialog = page.getByRole('dialog');
    if (ui.case === 'entry') {
      const triggers = page.locator('button[aria-haspopup="dialog"]');
      assert.equal(await triggers.count(), 2);
      await ui.capture('tickets');
      for (const trigger of await triggers.all()) {
        assert.ok(
          await trigger.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return (
              el.scrollWidth <= el.clientWidth + 1 &&
              rect.left >= 0 &&
              rect.right <= globalThis.innerWidth
            );
          }),
        );
        await trigger.focus();
        await page.keyboard.press('Enter');
        await dialog.waitFor();
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
      return;
    }
    if (ui.case === 'consent') {
      await dialog.getByRole('checkbox', { name: 'Notebook' }).waitFor();
      assert.equal(await dialog.getByRole('checkbox').count(), 2);
      await ui.capture('consent');
      const notice = await ui.t('usageHistory.recap.consent.notice');
      await dialog.getByRole('button', { name: notice, exact: true }).press('Enter');
      const heading = dialog.getByRole('heading', { name: 'Year in Review Privacy Notice', exact: true });
      await heading.waitFor();
      assert.equal(await heading.getAttribute('lang'), 'en');
      assert.match(await dialog.innerText(), /privacy@cindy.app/);
      assert.doesNotMatch(await dialog.innerText(), /privacy@cindy.cn/);
      await ui.capture('privacy');
      await dialog.getByRole('button', { name: await ui.t('usageHistory.recap.consent.back'), exact: true }).click();
      await dialog.getByRole('button', { name: await ui.t('usageHistory.recap.consent.later'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      return;
    }
    const key = async (name) =>
      dialog.getByRole('button', { name: await ui.t('usageHistory.recap.' + name), exact: true });
    const ready = async () => {
      await dialog
        .locator('button:enabled')
        .filter({ hasText: await ui.t('usageHistory.recap.save') })
        .first()
        .waitFor();
    };
    const chapter = (n) => dialog.locator('button[aria-label^="' + n + ' · "]');
    await ready();
    if (ui.case === 'workbench') {
      const setup = dialog.locator(
        'button[aria-label$=" · ' + (await ui.t('usageHistory.recap.setup')) + '"]',
      );
      await setup.click();
      assert.equal(await setup.getAttribute('aria-current'), 'step');
      await ui.capture('workbench');
      await (await key('landscape')).click();
      await ready();
      await ui.capture('landscape');
      return;
    }
    if (ui.case === 'growth') {
      await chapter(3).click();
      const date = dialog.getByRole('slider');
      await date.press('End');
      const last = await date.getAttribute('aria-valuetext');
      assert.match(last, /2026-07-11/);
      await ui.capture('tokens');
      await (await key('landscape')).click();
      await ready();
      await ui.capture('landscape');
      await (await key('mountains')).click();
      await ready();
      assert.equal(await date.getAttribute('aria-valuetext'), last);
      await ui.capture('mountains');
      return;
    }
    await ui.capture('cover');
    if (ui.case === 'first-day') {
      await chapter(2).click();
      await ui.capture('solo');
      assert.equal(await dialog.getByRole('slider').count(), 0);
      await (await key('details')).click();
      const model = page.getByRole('listitem');
      await model.waitFor();
      assert.match(await model.innerText(), /Example Multilingual Long Context Pro 12.4/);
      await page.keyboard.press('Escape');
      await model.waitFor({ state: 'hidden' });
      await (await key('vinyl')).click();
      await ready();
      await ui.capture('album');
      await chapter(3).click();
      assert.equal(await chapter(3).getAttribute('aria-current'), 'step');
      await dialog.getByRole('button', { name: await ui.t('titleBar.close'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('button[data-settings-search-action]').click();
      await ready();
      assert.equal(await chapter(1).getAttribute('aria-current'), 'step');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      return;
    }
    if (ui.case === 'three-days' || ui.case === 'dates-only') {
      const summary = ui.case === 'dates-only';
      await chapter(summary ? 2 : 3).click();
      const dates = dialog.getByRole('slider');
      assert.equal(await dates.getAttribute('aria-valuemax'), '2');
      await dates.press('Home');
      assert.match(await dates.getAttribute('aria-valuetext'), /2026-01-01/);
      await dates.press('ArrowRight');
      assert.match(await dates.getAttribute('aria-valuetext'), /2026-05-02/);
      await (await key('train')).click();
      await ready();
      await ui.capture('stamps');
      const frame = dialog.getByRole('group').locator('canvas');
      const box = await frame.boundingBox();
      await frame.click({ position: { x: box.width * 0.8, y: box.height * 0.64 } });
      assert.match(await dates.getAttribute('aria-valuetext'), /2026-09-03/);
      if (summary) assert.equal(await (await key('details')).count(), 0);
      else {
        await (await key('details')).click();
        const rows = page.getByRole('listitem');
        await rows.first().waitFor();
        assert.equal(await rows.count(), 2);
        await page.keyboard.press('Escape');
      }
      await (await key('landscape')).click();
      await ready();
      await chapter(summary ? 3 : 4).click();
      await ui.capture('keepsake');
      return;
    }
    if (ui.case === 'summary') {
      await (await key('landscape')).click();
      await chapter(5).click();
      await ready();
      assert.equal(await dialog.getByRole('slider').count(), 0);
      await ui.capture('summary');
      return;
    }
    await chapter(2).click();
    const date = dialog.getByRole('slider');
    await date.press('End');
    await ui.capture('ranking');
    await (await key('details')).click();
    const rows = page.getByRole('listitem');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 13);
    await ui.capture('data');
    await rows.first().getByRole('button').click();
    assert.equal(await date.getAttribute('aria-valuenow'), '0');
    await chapter(3).click();
    await date.press('Home');
    await date.press('ArrowRight');
    const prev = await date.getAttribute('aria-valuetext');
    await (await key('train')).click();
    await ready();
    assert.ok(prev);
    assert.equal(await date.getAttribute('aria-valuetext'), prev);
    await ui.capture('timeline');
    await (await key('details')).click();
    await rows.first().waitFor();
    assert.equal(await rows.count(), 3);
    await page.keyboard.press('Escape');
    await rows.first().waitFor({ state: 'hidden' });
    assert.equal(await date.getAttribute('aria-valuetext'), prev);
    const frame = dialog.getByRole('group').locator('canvas');
    const box = await frame.boundingBox();
    assert.ok(box);
    await frame.click({ position: { x: box.width * 0.91, y: box.height * 0.6 } });
    assert.notEqual(await date.getAttribute('aria-valuetext'), prev);
    await date.press('Home');
    await date.press('ArrowRight');
    const enlarge = dialog.getByRole('button', { name: await ui.t('titleBar.maximize'), exact: true });
    await enlarge.click();
    await dialog.getByRole('button', { name: await ui.t('titleBar.restore'), exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await enlarge.waitFor();
    assert.equal(await date.getAttribute('aria-valuetext'), prev);

    await (await key('landscape')).click();
    await ready();
    assert.equal(await date.getAttribute('aria-valuetext'), prev);
    assert.equal(await frame.getAttribute('width'), '1280');
    assert.equal(await frame.getAttribute('height'), '800');
  },
};
