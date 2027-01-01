import assert from 'node:assert/strict';

export default {
  name: 'teammate-feishu',
  entry: './teammate-feishu-fixture.tsx',
  viewport: { width: 720, height: 900 },
  real: 'BotChannelsPage add/edit dialogs and group controls, connection removal prompts, shared QR authorization card, Button, SegmentedControl and localized text',
  notCovered: 'Live Feishu/Lark login, application provisioning, external browser navigation, credential persistence and connection handshake; host writes are forbidden, removal failure is simulated, group-edit saves and queries use in-memory fixture state',
  cases: {
    default: { about: 'The connected Lark channel exposes all three app setup links', data: { connected: true } },
    'add-feishu': { about: 'Adding a dedicated Feishu/Lark bot defaults to creating a new QR bot when a personal Feishu bot exists', data: { addFeishu: true, adoptableFeishu: true } },
    'add-feishu-narrow': { about: 'Adding a dedicated Feishu/Lark bot remains usable at 360px', data: { addFeishu: true, adoptableFeishu: true }, viewport: { width: 360, height: 760 } },
    'remove-confirm': { about: 'Cancel removal, then dismiss a simulated removal failure above the connection settings', data: { connected: true, removeFailure: true } },
    'imessage-denied': { about: 'A denied send explains macOS Automation and keeps the delivery check visible', data: { imessage: true, denied: true } },
    'imessage-edit': { about: 'Populated iMessage editor keeps its password write-only', data: { imessage: true } },
    'imessage-narrow': { about: 'iMessage editor remains usable at 320px', data: { imessage: true }, viewport: { width: 320, height: 700 } },
    'imessage-group-add': { about: 'The first group appears immediately after a simulated settings save', data: { imessage: true, groupEdit: 'add' } },
    'imessage-group-replace': { about: 'Editing chat GUIDs removes old group controls and shows new ones', data: { imessage: true, groupEdit: 'replace' } },
  },
  async check(page, ui) {
    if (ui.data.addFeishu) {
      await page.getByRole('button', { name: await ui.t('bots.channels.add.button'), exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('radio', { name: await ui.t('bots.channels.platform.feishu'), exact: true }).click();
      const createNew = dialog.getByRole('radio', { name: await ui.t('bots.channels.add.source.manualFeishu'), exact: true });
      await createNew.waitFor();
      assert.equal(await createNew.getAttribute('aria-checked'), 'true');
      await dialog.getByRole('button', { name: await ui.t('settings.feishuBot.qr.begin'), exact: true }).click();
      await dialog.getByText('FEISHU-DEMO', { exact: true }).waitFor();
      await ui.capture('add-feishu-qr');
      return;
    }
    if (ui.data.removeFailure) {
      const platform = await ui.t('bots.channels.platform.lark');
      const remove = page.getByRole('button', { name: await ui.t('bots.channels.removeAria', { platform }), exact: true });
      const settingsLayer = await page.getByRole('dialog').evaluate(node => Number(getComputedStyle(node).zIndex));
      const prompt = page.getByRole('alertdialog', { name: await ui.t('bots.channels.removeConfirm.title', { platform }) });
      const failure = page.getByRole('alertdialog', { name: await ui.t('bots.channels.removeConfirm.failed') });
      const aboveSettings = async dialog => {
        const layer = await dialog.evaluate(node => Number(getComputedStyle(node.closest('.modal-scrim')).zIndex));
        assert.ok(layer > settingsLayer, `Prompt layer ${layer} must be above connection settings ${settingsLayer}`);
      };
      await remove.click();
      await prompt.waitFor();
      await ui.capture('remove-confirm');
      await aboveSettings(prompt);
      await prompt.getByRole('button', { name: await ui.t('bots.channels.removeConfirm.cancel'), exact: true }).click();
      await remove.click();
      await prompt.getByRole('button', { name: await ui.t('bots.channels.removeConfirm.confirm'), exact: true }).click();
      await aboveSettings(failure);
      await ui.capture('remove-failed');
      await failure.getByRole('button', { name: await ui.t('bots.channels.removeConfirm.ok'), exact: true }).click();
      await remove.waitFor();
      return;
    }
    if (ui.data.connected) {
      for (const key of ['permission', 'callback', 'version']) {
        await page.getByRole('button', { name: await ui.t(`settings.feishuBot.cardSetup.${key}`) }).waitFor();
      }
      await page.getByText(await ui.t('settings.feishuBot.cardSetup.guide'), { exact: true }).click();
      await page.getByRole('button', { name: await ui.t('settings.feishuBot.cardSetup.copyJson') }).waitFor();
      await ui.capture('companion-card-setup');
      return;
    }
    if (ui.data.denied) {
      await page.getByRole('button', { name: new RegExp(`^${await ui.t('bots.channels.platform.imessage')}`) }).click();
      await page.getByText(await ui.t('bots.channels.add.imessage.automationDenied'), { exact: true }).waitFor();
      await ui.capture('imessage-send-permission');
      return;
    }
    if (ui.data.imessage) {
      await page.getByRole('button', { name: new RegExp(`^${await ui.t('bots.channels.platform.imessage')}`) }).click();
      if (ui.data.groupEdit === 'replace') await page.getByText('Old group', { exact: true }).waitFor();
      await page.getByRole('button', { name: await ui.t('bots.channels.edit.button'), exact: true }).click();
      const dialog = page.getByRole('dialog');
      assert.equal(await dialog.getByLabel(await ui.t('bots.channels.add.imessage.passwordLabel'), { exact: true }).inputValue(), '');
      assert.equal(await dialog.getByRole('button', { name: await ui.t('bots.channels.edit.save'), exact: true }).isEnabled(), true);
      await ui.capture('imessage-edit');
      if (ui.data.groupEdit) {
        await dialog.getByLabel(await ui.t('bots.channels.add.imessage.chatGuidsLabel'), { exact: true }).fill('any;-;owner@example.test, any;+;new-group');
        await dialog.getByRole('button', { name: await ui.t('bots.channels.edit.save'), exact: true }).click();
        await page.getByText('New group', { exact: true }).waitFor();
        assert.equal(await page.getByText('Old group', { exact: true }).count(), 0);
        await page.getByRole('button', { name: await ui.t('settings.imBot.chats.expandAria', { name: 'New group' }), exact: true }).click();
        await page.getByRole('radio', { name: await ui.t('settings.imBot.chats.groupActivation.always'), exact: true }).waitFor({ state: 'visible' });
        await ui.capture('groups-refreshed');
      }
    }
  },
};
