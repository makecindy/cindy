import assert from 'node:assert/strict';

export default {
  name: 'companion-im-plugin',
  entry: './fixture.tsx',
  viewport: { width: 700, height: 820 },
  real: 'BotChannelsPage, plugin binding and removal confirmation, platform status, existing session disclosure and localized copy',
  notCovered: 'External platform authentication, live host persistence, plugin enablement and uninstall, and agent execution',
  cases: {
    default: { about: 'Explicitly connect an installed IM plugin and discover its session', data: {} },
    narrow: { about: 'Paired private access inputs at 320px', data: {}, viewport: { width: 320, height: 700 } },
    disabled: { about: 'A disabled plugin keeps its connection and session history visible', data: { bound: true, availability: 'disabled' } },
    uninstalled: { about: 'An uninstalled plugin exposes its recovery path and previous sessions', data: { bound: true, availability: 'uninstalled' } },
    unbind: { about: 'Cancel or confirm removing an uninstalled plugin and return to the empty state', data: { bound: true, availability: 'uninstalled', unbind: true } },
    edit: { about: 'Review and clear private chat access on an existing connection', data: { bound: true, edit: true } },
  },
  async check(page, ui) {
    const t = ui.t;
    if (ui.data.edit) {
      await page.getByText(await t('bots.channels.plugin.privateChatConfigured'), { exact: true }).waitFor();
      await page.getByRole('button', { name: await t('bots.channels.plugin.edit.title', { platform: 'Acme Chat' }) }).click();
      const dialog = page.getByRole('dialog');
      const account = dialog.getByLabel(await t('bots.channels.plugin.bind.senderLabel'));
      const chat = dialog.getByLabel(await t('bots.channels.plugin.bind.routeLabel'));
      assert.equal(await account.inputValue(), 'sender-42');
      assert.equal(await chat.inputValue(), 'account:direct:42');
      await dialog.getByRole('button', { name: await t('bots.channels.plugin.bind.openSettings'), exact: true }).waitFor();
      await ui.capture('edit');
      await account.clear();
      await chat.clear();
      await dialog.getByRole('button', { name: await t('bots.channels.plugin.edit.action'), exact: true }).click();
      await page.getByText(await t('bots.channels.plugin.privateChatUnconfigured'), { exact: true }).waitFor();
    } else if (ui.data.bound) {
      await page.getByText(await t(`bots.channels.plugin.${ui.data.availability}`), { exact: true }).waitFor();
      const action = ui.data.availability === 'disabled' ? 'settings' : 'find';
      await page.getByRole('button', { name: await t(`bots.channels.plugin.${action}`), exact: true }).waitFor();
    } else {
      await page.getByRole('button', { name: await t('bots.channels.add.button'), exact: true }).click();
      const picker = page.getByRole('dialog');
      const plugins = picker.getByRole('region', { name: await t('bots.channels.plugin.platforms') });
      await plugins.getByRole('button', { name: 'Acme Chat', exact: true }).waitFor();
      await ui.capture('platforms');
      await plugins.getByRole('button', { name: 'Acme Chat', exact: true }).click();
      const dialog = page.getByRole('dialog');
      const submit = dialog.getByRole('button', { name: await t('bots.channels.plugin.bind.action'), exact: true });
      await dialog.getByLabel(await t('bots.channels.plugin.bind.senderLabel')).fill('sender-42');
      assert.equal(await submit.isEnabled(), false);
      await dialog.getByLabel(await t('bots.channels.plugin.bind.routeLabel')).fill('account:direct:42');
      assert.equal(await submit.isEnabled(), true);
      await ui.capture('bind');
      await submit.click();
      await page.getByText(await t('bots.channels.status.connected'), { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: await t('bots.channels.lanes.expand', { platform: 'Acme Chat' }) }).click();
    const session = page.getByRole('button', { name: /^Design room/ });
    await session.waitFor();
    await ui.capture('sessions');
    if (ui.data.unbind) {
      const remove = page.getByRole('button', { name: await t('bots.channels.removeAria', { platform: 'Acme Chat' }), exact: true });
      const dialog = page.getByRole('alertdialog', {
        name: await t('bots.channels.removeConfirm.title', { platform: 'Acme Chat' }),
        exact: true,
      });
      await remove.click();
      await dialog.getByText(await t('bots.channels.plugin.removeDescription', { name: 'Mia' }), { exact: true }).waitFor();
      await ui.capture('remove-confirmation');
      await dialog.getByRole('button', { name: await t('bots.channels.removeConfirm.cancel'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await session.isVisible(), true);

      await remove.click();
      await dialog.getByRole('button', { name: await t('bots.channels.removeConfirm.confirm'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText(await t('bots.channels.empty', { name: 'Mia' }), { exact: true }).waitFor();
      assert.equal(await session.count(), 0);
      assert.equal(await remove.count(), 0);
      await ui.capture('after-unbind');
    }
  },
};
