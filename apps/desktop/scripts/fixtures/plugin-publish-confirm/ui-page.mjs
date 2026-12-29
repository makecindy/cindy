import assert from 'node:assert/strict';

export default {
  name: 'plugin-publish-confirm',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 680 },
  real: 'PluginPublishDialog, PluginPublisherConfirmHost, AudienceEditor, shared modal scrim/panel and localized strings',
  notCovered: 'Main-process package inspection, upload and submission',
  cases: {
    default: { about: 'The publish confirmation arrives while the user is typing' },
    narrow: { about: 'The publish confirmation at 360px', viewport: { width: 360, height: 640 } },
    'legacy-publish-server': { about: 'A server without audience revisions still asks on every publish' },
    'team-publish': { about: 'Selecting a team plugin exposes an explicit publish action' },
  },
  async ready(page) {
    await page.locator('textarea[aria-label="Describe a task"]').waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'team-publish') {
      const button = page.getByRole('dialog').getByRole('button', { name: await ui.t('settings.ghosts.publish.confirm'), exact: true });
      await button.waitFor();
      assert.equal(await button.isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => window.publishAnswers), []);
      await ui.capture('publish');
      await button.click();
      assert.deepEqual(await page.evaluate(() => window.publishAnswers), [true]);
      return;
    }
    const composer = page.getByRole('textbox', { name: 'Describe a task' });
    await composer.click();
    await page.keyboard.type('ni');
    await page.evaluate(() => window.deliverPublishConfirm());
    const dialog = page.getByRole('dialog', { name: await ui.t('settings.ghosts.publish.confirmTitle', { name: 'Meeting Notes' }) });
    await dialog.waitFor();
    const notice = await ui.t('settings.ghosts.audience.reuseNotice');
    assert.equal(await dialog.getByText(notice, { exact: true }).count(), ui.case === 'legacy-publish-server' ? 0 : 1);
    const dialogFocused = () => dialog.evaluate((el) => el === document.activeElement);
    assert.equal(await dialogFocused(), true);
    await ui.capture('confirm');
    await page.keyboard.press('Space');
    await page.keyboard.press('Enter');
    assert.equal(await dialogFocused(), true);
    assert.deepEqual(await page.evaluate(() => window.publishAnswers), []);
    const publish = dialog.getByRole('button', { name: await ui.t('settings.ghosts.publish.confirm'), exact: true });
    for (let step = 0; step < 10 && !await publish.evaluate((el) => el === document.activeElement); step += 1) {
      await page.keyboard.press('Tab');
    }
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.publishAnswers), [true]);
  },
};
