import assert from 'node:assert/strict';

const channels = ['discord', 'telegram', 'dingtalk', 'wecom'];
const wecomNotice = '[data-wecom-connection-card] div[role="status"]';
const recoveryNotice = (page, channel) => channel === 'wecom'
  ? page.locator(wecomNotice)
  : page.getByRole('alert');
export default {
  name: 'im-connection-recovery',
  entry: './fixture.tsx',
  viewport: { width: 660, height: 850 },
  real: 'Four bot settings sections, hooks, ErrorNotice, reconnect buttons and translations',
  notCovered: 'Live IM services, credentials and unrelated model/Telegram behavior settings',
  stubs: {
    'src/renderer/components/settings/ImDefaultSettingsSection':
      'export const ImDefaultSettingsSection = () => null; export const ImBotDefaultsField = ({ children }) => children;',
    'src/renderer/components/settings/TelegramBehaviorSettings':
      'export const TelegramBehaviorSettings = () => null; export const TelegramGroupActivationSettings = () => null; export const TelegramPersonaSettings = () => null;',
    'src/renderer/components/settings/TelegramRemoteDevices':
      'export const TelegramRemoteDevices = () => null;',
  },
  cases: Object.fromEntries(
    channels.flatMap((channel) => [
      [
        channel === 'discord' ? 'default' : channel,
        { about: `${channel}: failure retains binding and exposes retry`, data: { channel } },
      ],
      [
        `${channel}-narrow`,
        {
          about: `${channel}: recovery at 320px`,
          data: { channel },
          viewport: { width: 320, height: 850 },
        },
      ],
    ]).concat([
      [
        'telegram-save-timeout',
        {
          about: 'telegram: a new binding that only timed out keeps the input and offers the same Connect',
          data: { channel: 'telegram', saveTimeout: true },
        },
      ],
      [
        'telegram-save-timeout-narrow',
        {
          about: 'telegram: save timeout at 320px',
          data: { channel: 'telegram', saveTimeout: true },
          viewport: { width: 320, height: 850 },
        },
      ],
      [
        'telegram-save-timeout-retry',
        {
          about: 'telegram: retrying the kept input after a timeout connects',
          data: { channel: 'telegram', saveTimeout: true, retry: true },
        },
      ],
    ]),
  ),
  async ready(page) {
    await page.locator(`[role="alert"], ${wecomNotice}, [data-fixture="save-timeout"] input`).first().waitFor();
  },
  async check(page, ui) {
    if (ui.data.saveTimeout) {
      const token = page.getByPlaceholder(await ui.t('settings.telegramBot.tokenPlaceholder'));
      const owner = page.getByPlaceholder(await ui.t('settings.telegramBot.ownerUserIdPlaceholder'));
      await token.fill('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      await owner.fill('4242');
      const connect = page.getByRole('button', { name: await ui.t('settings.telegramBot.connect'), exact: true });
      await connect.click();
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.equal(await alert.innerText(), await ui.t('settings.telegramBot.connectTimedOut'));
      assert.equal(await token.inputValue(), '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      assert.equal(await owner.inputValue(), '4242');
      // Nothing was saved: no "reconnect saved binding" or unbind entry, only the same Connect.
      for (const key of ['settings.imConnection.reconnect', 'settings.telegramBot.disconnectAria']) {
        assert.equal(await page.getByRole('button', { name: await ui.t(key), exact: true }).count(), 0);
      }
      await ui.capture('timed-out');
      // The published frame is the last one: timeout cases stop here, `-retry` shows the result.
      if (!ui.data.retry) return;
      await connect.click();
      await alert.waitFor({ state: 'hidden' });
      // 连上后状态与用户 ID 同在一行(「已连接 · 我的用户 ID …」)。
      await page.getByText(await ui.t('settings.telegramBot.status.connected')).first().waitFor();
      await ui.capture('connected');
      return;
    }
    const channel = ui.data.channel;
    const reconnectKey =
      channel === 'wecom' ? 'settings.wecomBot.saved.reconnect'
        : channel === 'dingtalk' ? 'settings.dingtalkBot.reconnect' : 'settings.imConnection.reconnect';
    const retry = page.getByRole('button', { name: await ui.t(reconnectKey), exact: true });
    assert.ok(await retry.isEnabled());
    const details = page.getByRole('button', {
      name: await ui.t('chat.errorBanner.networkShowRaw'),
      exact: true,
    });
    assert.equal(await details.getAttribute('aria-expanded'), 'false');
    await details.click();
    assert.equal(await page.locator('pre').innerText(), 'Temporary network failure');
    await retry.click();
    assert.ok(await retry.isDisabled());
    await ui.capture('retrying');
    await ui.emit(`${channel}-status`, {
      status: { kind: 'connected', appId: 'example_bot' },
      ownerUserId: '12345678901234567',
      botId: 'example_bot',
    });
    await recoveryNotice(page, channel).waitFor({ state: 'hidden' });
    await ui.capture('recovered');
  },
};
