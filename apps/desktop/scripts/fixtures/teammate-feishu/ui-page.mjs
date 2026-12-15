import assert from 'node:assert/strict';

export default {
  name: 'teammate-feishu',
  entry: './teammate-feishu-fixture.tsx',
  viewport: { width: 720, height: 900 },
  real: 'BotChannelsPage add/edit dialogs and group controls, shared QR authorization card, Button, SegmentedControl and localized text',
  notCovered: 'Live Feishu/Lark login, application provisioning, external browser navigation, credential persistence and connection handshake; host writes are forbidden, group-edit saves and queries use in-memory fixture state',
  cases: {
    default: { about: 'The connected Lark channel exposes all three app setup links', data: { connected: true } },
    'imessage-denied': { about: 'A denied send explains macOS Automation and keeps the delivery check visible', data: { imessage: true, denied: true } },
    'imessage-edit': { about: 'Populated iMessage editor keeps its password write-only', data: { imessage: true } },
    'imessage-narrow': { about: 'iMessage editor remains usable at 320px', data: { imessage: true }, viewport: { width: 320, height: 700 } },
    'imessage-group-add': { about: 'The first group appears immediately after a simulated settings save', data: { imessage: true, groupEdit: 'add' } },
    'imessage-group-replace': { about: 'Editing chat GUIDs removes old group controls and shows new ones', data: { imessage: true, groupEdit: 'replace' } },
  },
  async check(page, ui) {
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
        assert.equal(await page.getByRole('radio', { name: await ui.t('bots.channels.groups.mode.always'), exact: true }).isVisible(), true);
        await ui.capture('groups-refreshed');
      }
    }
  },
};
