import assert from 'node:assert/strict';

export default {
  name: 'plugin-publish-confirm',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 680 },
  real: 'PluginPublishDialog, PluginPublisherConfirmHost, AudienceEditor, shared modal scrim/panel and localized strings',
  notCovered: 'Main-process package inspection, upload and submission',
  cases: {
    default: { about: 'The publish confirmation arrives while the user is typing' },
    emails: { about: 'Import, page through and confirm 5,000 visibility emails' },
    visibility: { about: 'Save an agent-prefilled list without publishing' },
    prefilled: { about: 'Cancel a publication with an agent-prefilled list' },
    narrow: { about: 'The publish confirmation at 360px', viewport: { width: 360, height: 640 } },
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
    await page.evaluate(mode => window.deliverPublishConfirm(mode), ui.case);
    const editing = ui.case === 'visibility';
    const team = 'settings.ghosts.contribution.team';
    const dialog = page.getByRole('dialog', { name: editing ? await ui.t(team + '.editAudienceTitle')
      : await ui.t('settings.ghosts.publish.confirmTitle', { name: 'Meeting Notes' }) });
    await dialog.waitFor();
    const dialogFocused = () => dialog.evaluate((el) => el === document.activeElement);
    assert.equal(await dialogFocused(), true);
    if (editing || ui.case === 'prefilled') {
      await dialog.getByText('member0@example.test', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.publishAnswers), []);
      await ui.capture('prefilled');
      const action = editing ? team + '.save' : 'settings.ghosts.publish.cancel';
      await dialog.getByRole('button', { name: await ui.t(action), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => window.publishAnswers), [editing]);
      assert.equal(await page.evaluate(() => window.publishedEmails?.length), editing ? 5000 : undefined);
      return;
    }
    if (ui.case === 'emails') {
      const audience = 'settings.ghosts.audience';
      const picker = audience + '.picker.';
      await dialog.getByRole('radio', { name: await ui.t(audience + '.specified') }).click();
      await page.getByRole('button', { name: await ui.t(picker + 'importEmails') }).click();
      const emails = Array.from({ length: 5000 }, (_, i) => `member${i}@example.test`);
      await page.locator('input[type=file]').setInputFiles({
        name: 'members.csv', mimeType: 'text/csv', buffer: Buffer.from(['email', ...emails].join('\r\n')),
      });
      const add = page.getByRole('button', { name: await ui.t(picker + 'addEmails', { count: emails.length }) });
      await add.waitFor();
      assert.equal(await page.getByText(emails[100], { exact: true }).count(), 0);
      await page.getByRole('button', { name: await ui.t(audience + '.nextPage') }).click();
      await page.getByText(emails[100], { exact: true }).waitFor();
      await ui.capture('preview');
      await add.click();
      await page.getByText(await ui.t(picker + 'selected', { count: emails.length })).waitFor();
      await ui.capture('selection');
      await page.getByRole('button', { name: await ui.t(picker + 'confirm'), exact: true }).click();
      await dialog.getByText(emails[0], { exact: true }).waitFor();
      await ui.capture('summary');
      await dialog.getByRole('button', { name: await ui.t('settings.ghosts.publish.confirm'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => window.publishedEmails), emails);
      return;
    }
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
