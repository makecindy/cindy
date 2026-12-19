import assert from 'node:assert/strict';
export default {
  name: 'composer-add-menu', entry: './fixture.tsx', viewport: { width: 720, height: 1000 },
  real: 'ExtraDirsButton, MorphPopover, AtMentionPanel',
  notCovered: 'Live plugin discovery and file selection; entries are scenario data',
  cases: {
    default: { about: '#9573 regression: omitted height cap with a long list on a tall window' },
    'new-task': { about: '240px cap with task directory and project settings at the bottom' },
    short: { about: 'Viewport still limits the default cap', viewport: { width: 720, height: 360 } },
    actions: { about: 'Screenshot entry right after adding files at the top of the menu' },
    plugins: { about: 'Filtered and ordered plugins, bots retained with unified 36px rows', viewport: { width: 520, height: 560 } },
  },
  async check(page, ui) {
    const panel = page.getByRole('group', { name: await ui.t('extraDirs.menuAria') });
    await panel.waitFor();
    const height = (await panel.boundingBox()).height;
    assert.ok(height <= (ui.case === 'new-task' ? 240 : 400) + 1, `Menu height: ${height}`);
    const scroller = page.locator('[data-composer-suggestion-panel] > div');
    if (ui.case === 'plugins') {
      assert.equal(await scroller.getByText('Antigravity').count(), 0);
      assert.equal(await scroller.getByText('剪映与 CapCut').count(), 0);
      assert.ok(await scroller.getByText('小文助手').isVisible());
      const actionHeight = (await scroller.getByRole('button').nth(0).boundingBox()).height;
      const botHeight = (await scroller.getByRole('button', { name: /小文助手/ }).boundingBox()).height;
      assert.equal(actionHeight, 36);
      assert.equal(botHeight, 36);
      await ui.capture('top');
      await scroller.hover();
      await page.mouse.wheel(0, 1200);
      await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel] > div').scrollTop > 0);
      const pluginHeight = (await scroller.getByRole('button', { name: /GitHub/ }).boundingBox()).height;
      assert.equal(pluginHeight, 36);
      await ui.capture('plugins');
      return;
    }
    if (ui.case === 'actions') {
      const rows = scroller.getByRole('button');
      assert.equal(await rows.nth(0).textContent(), await ui.t('extraDirs.addFiles'));
      assert.equal(await rows.nth(1).textContent(), await ui.t('regionScreenshot.composerEntry'));
      assert.equal(await rows.nth(2).textContent(), await ui.t('regionScreenshot.composerHideWindow'));
      assert.ok(await rows.nth(1).locator('svg').isVisible(), 'Screenshot row has an icon');
      await ui.capture('actions');
      return;
    }
    const dimensions = await scroller.evaluate(el => ({ client: el.clientHeight, scroll: el.scrollHeight }));
    assert.ok(dimensions.scroll > dimensions.client, 'Long list must overflow internally');
    await scroller.hover();
    await page.mouse.wheel(0, 2000);
    await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel] > div').scrollTop > 0);
    if (ui.case === 'new-task') {
      const rows = scroller.getByRole('button');
      assert.equal(await rows.last().textContent(), await ui.t('projectSettings.title'));
      assert.equal(await rows.nth(-2).textContent(), await ui.t('extraDirs.add'));
    }
    await ui.capture('scrolled');
    await page.locator('[data-composer-suggestion-search]').fill('notes-23');
    await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel]').getBoundingClientRect().height < 200);
    assert.ok(await page.getByText('notes-23.md', { exact: true }).isVisible());
  },
};
