import assert from 'node:assert/strict';

export default {
  name: 'official-taptap-card',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 760 },
  real: 'HookConnectionsSection official TapTap card: link code, the account check before linking, ImChannelSettingsCard, Button, Switch and translated status text',
  notCovered:
    'Workspace preference editor (stubbed), live hook IPC, binding requests and clipboard (renderer unit tests); attempt and account checks before a confirmation is sent have main-process unit tests',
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
    default: { about: 'Not linked yet: one button to start', data: { kind: 'none' } },
    pending: { about: 'Waiting for the forum mention: the public code with copy and cancel', data: { kind: 'pending' } },
    'pending-narrow': { about: 'Waiting for the forum mention at 360px: code, guidance and actions wrap', viewport: { width: 360, height: 900 }, data: { kind: 'pending' } },
    awaiting: { about: 'An account posted the code: check nickname and ID, then link or cancel', data: { kind: 'awaiting', nickname: 'Player One' } },
    'awaiting-id-only': { about: 'The account has no nickname: the TapTap ID stands alone', data: { kind: 'awaiting' } },
    'awaiting-narrow': { about: 'A long nickname at 360px wraps next to its ID', viewport: { width: 360, height: 900 }, data: { kind: 'awaiting', nickname: 'ExampleForumMemberWithAnUnusuallyLongNickname' } },
    confirmed: { about: 'Linked: where results appear, unlink is the only action', data: { kind: 'confirmed', nickname: 'Player One' } },
    contested: { about: 'Two accounts posted the same code: reason and retry', data: { kind: 'contested' } },
    disabled: { about: 'Endpoint configured but switched off: hint to turn it on', data: { kind: 'disabled' } },
    unavailable: { about: 'Server has not enabled provider:taptap yet', data: { kind: 'unavailable' } },
  },
  async ready(page) {
    await page.locator('#cindy-im-taptap-panel').waitFor();
  },
  async check(page, ui) {
    const card = page.locator('#cindy-im-taptap-panel');
    const row = page.locator('#cindy-im-taptap');
    const text = async (key) => card.getByText(await ui.t(`settings.remoteControl.hook.taptap.${key}`), { exact: true });
    const button = async (key) =>
      card.getByRole('button', { name: await ui.t(`settings.remoteControl.hook.taptap.${key}`), exact: true });
    const { kind, nickname } = ui.data;
    assert.equal(await (await button('account.confirm')).count(), kind === 'awaiting' ? 1 : 0);
    assert.equal(await card.getByText('K7Q4-M2XD', { exact: true }).count(), kind === 'pending' ? 1 : 0);
    if (kind === 'none') assert.ok(await (await button('connect')).isVisible());
    if (kind === 'pending') {
      assert.ok(await (await button('bindCode.copy')).isVisible());
      assert.ok(await (await button('cancel')).isVisible());
      assert.ok(await (await text('bindCode.hint')).isVisible());
    }
    if (kind === 'awaiting') {
      if (nickname) assert.ok(await card.getByText(nickname, { exact: true }).isVisible());
      assert.ok(await card.getByText('100200300', { exact: true }).isVisible());
      assert.ok(await (await text('account.hint')).isVisible());
      assert.ok(await (await button('cancel')).isVisible());
      const box = await card.boundingBox();
      const id = await card.getByText('100200300', { exact: true }).boundingBox();
      assert.ok(id.x + id.width <= box.x + box.width, 'the TapTap ID stays inside the card');
    }
    if (kind === 'confirmed') {
      assert.ok((await row.textContent())?.includes(nickname));
      assert.ok(await (await text('linkedHint')).isVisible());
      assert.ok(await (await button('unlink')).isVisible());
    }
    if (kind === 'contested') {
      assert.ok(await (await text('status.codeContested')).first().isVisible());
      assert.ok(await (await button('retry')).isVisible());
    }
    if (kind === 'disabled') {
      assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'false');
      assert.ok(await (await text('disabledHint')).isVisible());
    }
    if (kind === 'unavailable') {
      assert.equal(await row.getByRole('status').textContent(), await ui.t('settings.remoteControl.hook.taptap.status.unavailable'));
    }
  },
};
