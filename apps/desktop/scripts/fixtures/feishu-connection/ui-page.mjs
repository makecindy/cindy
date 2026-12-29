import assert from 'node:assert/strict';

export default {
  name: 'feishu-connection',
  entry: './fixture.tsx',
  viewport: { width: 660, height: 620 },
  real: 'FeishuBotSettings, useFeishuBot, settings rows, ErrorNotice, Button and translated recovery text',
  notCovered:
    'Live Feishu network, credential writes and model/notification settings; transport recovery has targeted unit tests',
  stubs: {
    'src/renderer/components/settings/ImDefaultSettingsSection':
      'export const ImDefaultSettingsSection = () => null;\nexport const ImBotDefaultsField = ({ label, children }) => (<div>{label}{children}</div>);',
    'src/renderer/components/settings/FeishuBotNotificationSection':
      'export const FeishuBotNotificationSection = () => null;',
  },
  cases: {
    default: {
      about: 'Timeout explains recovery and exposes reconnect',
      data: { error: 'Timed out waiting for connection (no onReady).' },
    },
    network: {
      about: 'Network failure has a specific explanation',
      data: { error: 'connect ECONNREFUSED' },
    },
    credentials: {
      about: 'Invalid credentials do not receive network advice',
      data: { error: 'App ID / App Secret 不正确（auth_failed）' },
    },
    unknown: {
      about: 'Unknown cause stays neutral',
      data: { error: 'Unexpected connection failure' },
    },
    conflict: {
      about: 'Device conflict preserves the binding',
      data: { status: 'conflict', error: 'exceed_conn_limit' },
    },
    reconnecting: { about: 'Automatic recovery shows progress', data: { status: 'reconnecting' } },
    connected: {
      about: 'Healthy connection retains a quiet reconnect action',
      data: { status: 'connected' },
    },
    'manual-card-setup': {
      about: 'Manual Lark setup shows the developer console and then switches to the app-specific links',
      viewport: { width: 660, height: 900 },
      data: { manual: true, status: 'idle', hasSecret: false, appId: '', ownerOpenId: null, service: 'lark' },
    },
    narrow: {
      about: 'Recovery actions wrap at 320px',
      viewport: { width: 320, height: 760 },
      data: { error: 'connect ETIMEDOUT' },
    },
    unbound: {
      about: 'Unbound personal bot offers QR authorization instead of the credential form',
      data: { status: 'idle', hasSecret: false, appId: '', ownerOpenId: null },
    },
  },
  async ready(page) {
    await page.locator('#personal-im-feishu').waitFor();
  },
  async check(page, ui) {
    if (ui.data.manual) {
      const lark = await ui.t('settings.feishuBot.services.lark');
      const consoleName = await ui.t('settings.feishuBot.qr.cardActionHintAction', { service: lark });
      await page.getByRole('button', { name: consoleName }).waitFor();
      await ui.capture('manual-before-id');
      await page.getByRole('textbox', { name: await ui.t('settings.feishuBot.appIdLabel') }).fill('cli_0123456789abcdef');
      await page.getByRole('button', { name: await ui.t('settings.feishuBot.cardSetup.permission') }).waitFor();
      await page.getByText(await ui.t('settings.feishuBot.cardSetup.guide'), { exact: true }).click();
      await page.getByRole('button', { name: await ui.t('settings.feishuBot.cardSetup.copyJson') }).waitFor();
      await ui.capture('manual-with-id');
      return;
    }
    if (ui.case === 'connected') {
      await page.getByRole('button', { name: await ui.t('settings.feishuBot.cardSetup.permission') }).waitFor();
      await page.getByText(await ui.t('settings.feishuBot.cardSetup.guide'), { exact: true }).click();
      await page.getByRole('button', { name: await ui.t('settings.feishuBot.cardSetup.copyJson') }).waitFor();
      await ui.capture('connected-card-setup');
      return;
    }
    if (ui.case === 'unbound') {
      const card = page.locator('#personal-im-feishu');
      assert.ok(
        await card.getByRole('button', { name: await ui.t('settings.feishuBot.qr.begin') }).isVisible(),
      );
      assert.ok(await card.getByText(await ui.t('settings.feishuBot.qr.description')).isVisible());
      assert.equal(await card.getByRole('textbox').count(), 0);
      assert.equal(
        await card.getByRole('button', { name: await ui.t('settings.feishuBot.bind'), exact: true }).count(),
        0,
      );
      return;
    }
    const card = page.locator('[data-feishu-connection-card]');
    const reconnect = card.getByRole('button', {
      name: await ui.t('settings.feishuBot.connected.reconnect', {
        service: await ui.t('settings.feishuBot.services.feishu'),
      }),
      exact: true,
    });
    assert.ok(await reconnect.isVisible());
    assert.ok(await reconnect.isEnabled());
    const notes = {
      default: 'timeoutErrorNote',
      narrow: 'timeoutErrorNote',
      network: 'networkErrorNote',
      credentials: 'credentialsErrorNote',
      unknown: 'errorNote',
      conflict: 'conflictNote',
    };
    if (notes[ui.case])
      assert.ok(
        await card
          .getByText(await ui.t(`settings.feishuBot.saved.${notes[ui.case]}`), { exact: true })
          .isVisible(),
      );
    if (ui.case === 'reconnecting')
      assert.ok(await card.getByText(await ui.t('settings.feishuBot.status.reconnecting')).isVisible());
    if (ui.data.error) {
      const details = card.getByRole('button', {
        name: await ui.t('chat.errorBanner.networkShowRaw'),
        exact: true,
      });
      assert.equal(await details.getAttribute('aria-expanded'), 'false');
      await details.click();
      assert.equal(await card.locator('pre').innerText(), ui.data.error);
    }
    if (ui.case === 'default') {
      await ui.emit('feishu-status', {
        status: 'connected',
        botAppId: 'cli_example1234567890',
        ownerOpenId: 'ou_example1234567890',
      });
      await card.getByText(await ui.t('settings.feishuBot.status.connected')).waitFor();
      assert.equal(await card.locator('pre').count(), 0);
      await ui.capture('recovered');
    }
    await reconnect.click();
    assert.ok(await reconnect.isDisabled());
    assert.ok(await card.getByText(await ui.t('settings.feishuBot.status.connecting')).isVisible());
  },
};
