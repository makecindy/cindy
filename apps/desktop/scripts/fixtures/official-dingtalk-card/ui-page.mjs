import assert from 'node:assert/strict';

export default {
  name: 'official-dingtalk-card',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 760 },
  real: 'HookConnectionsSection official DingTalk (organization) card, its DingTalk plugin row, ImChannelSettingsCard, Button, Switch and translated status text',
  notCovered:
    'Workspace preference editor (stubbed), live hook IPC, binding requests, clipboard and the plugin row navigation (renderer unit tests); bind-code-only binding, link-action stripping and dispatch checks have main-process unit tests',
  stubs: {
    'src/renderer/components/settings/HookWorkspacePrefsEditor': `
      export const useHookWorkspacePrefs = () => ({
        reloadImDefaults: async () => {}, prefsFor: () => null, providerSourceFor: () => null,
        agentDeviceFor: () => null, applyProviderSource: () => {}, editable: false, pendingWs: null,
        hint: null, retry: null, imDefaults: null, applyPatch: () => {},
      });
      export const WorkspacePrefsEditor = () => null;
    `,
  },
  cases: {
    default: { about: 'Pending link: the one-time code with copy and cancel, no link buttons', data: { kind: 'pending' } },
    narrow: { about: 'Pending link at 360px: code, guidance and actions wrap', viewport: { width: 360, height: 900 }, data: { kind: 'pending' } },
    awaiting: { about: 'The code was claimed: confirm inside DingTalk or cancel', data: { kind: 'awaiting' } },
    confirmed: { about: 'Linked: DingTalk member in the summary, unlink is the only action', data: { kind: 'confirmed' } },
    'bot-not-configured': { about: 'Server says the organization has no DingTalk bot: actionable reason and retry', data: { kind: 'bot-not-configured' } },
    disabled: { about: 'Endpoint configured but switched off: hint to turn it on', data: { kind: 'disabled' } },
    unavailable: { about: 'Server has not enabled provider:dingtalk yet', data: { kind: 'unavailable' } },
  },
  async ready(page) {
    await page.locator('#cindy-im-dingtalk-panel').waitFor();
  },
  async check(page, ui) {
    const card = page.locator('#cindy-im-dingtalk-panel');
    const row = page.locator('#cindy-im-dingtalk');
    const button = async (key) =>
      card.getByRole('button', { name: await ui.t(`settings.remoteControl.hook.dingtalk.${key}`), exact: true });
    assert.equal(await card.getByRole('button', { name: await ui.t('settings.remoteControl.hook.binding.copyLink'), exact: true }).count(), 0);
    assert.ok(await card.getByText(await ui.t('settings.remoteControl.hook.dingtalk.pluginLabel'), { exact: true }).isVisible());
    assert.ok(await (await button('pluginOpen')).isVisible());
    if (ui.data.kind === 'pending') {
      assert.ok(await card.getByText('K7Q4-M2XD', { exact: true }).isVisible());
      assert.ok(await (await button('bindCode.copy')).isVisible());
      assert.ok(await (await button('cancel')).isVisible());
      assert.ok(await card.getByText(await ui.t('settings.remoteControl.hook.dingtalk.bindCode.hint'), { exact: true }).isVisible());
    }
    if (ui.data.kind === 'awaiting') {
      assert.equal(await card.getByText('K7Q4-M2XD', { exact: true }).count(), 0);
      assert.ok(await (await button('cancel')).isVisible());
    }
    if (ui.data.kind === 'confirmed') {
      assert.ok((await row.textContent())?.includes('demo-user'));
      assert.ok(await (await button('unlink')).isVisible());
      assert.equal(await card.getByText('K7Q4-M2XD', { exact: true }).count(), 0);
    }
    if (ui.data.kind === 'bot-not-configured') {
      assert.ok(await card.getByText(await ui.t('settings.remoteControl.hook.dingtalk.status.botNotConfigured'), { exact: true }).first().isVisible());
      assert.ok(await (await button('retry')).isVisible());
    }
    if (ui.data.kind === 'disabled') {
      assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'false');
      assert.ok(await card.getByText(await ui.t('settings.remoteControl.hook.dingtalk.disabledHint'), { exact: true }).isVisible());
    }
    if (ui.data.kind === 'unavailable') {
      assert.equal(await row.getByRole('status').textContent(), await ui.t('settings.remoteControl.hook.dingtalk.status.unavailable'));
    }
  },
};
