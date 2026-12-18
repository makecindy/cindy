import assert from 'node:assert/strict';

const writer = {
  id: 'writer', deviceId: 'home', deviceName: 'Home iMac', name: 'Writer', avatar: '🦉', avatarColor: 'gray',
  description: '', preview: '', sessionId: 'writer-chat', online: false, activityAt: 0,
};
const cloud = {
  enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
  actors: [{ id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: '🦉', homeDeviceId: 'home' }],
};

export default {
  name: 'remote-companion-connecting',
  entry: './remote-companion-connecting-fixture.tsx',
  viewport: { width: 1040, height: 560 },
  real: 'RemoteBotSessionView, deviceLinkFirstConnection (relay status + window), useDeviceLinkDeviceList, BotAvatar, Spinner and translations',
  notCovered: 'Real relay connection, window expiry, wake from sleep, the cloud conversation itself and the takeover action. Roster and cloud snapshot are fixture data.',
  stubs: {
    'src/renderer/features/cc-agent/CCAgentSessionView': { partial: 'export function CCAgentSessionView() { throw new Error("Unexpected chat"); }' },
    'src/renderer/features/bots/useRemoteBots': { partial: `export const useRemoteBots = () => window.__uiPage.ctx.data.listed ? [${JSON.stringify(writer)}] : [];
      export const useRemoteBotRosterRecovery = () => window.__uiPage.ctx.data.failed ? 'failed' : undefined;
      export const retryRemoteBotRoster = () => {};
      export const markRemoteBotRead = () => {};` },
    'src/renderer/features/bots/companionCloudStore': { partial: `export const useCompanionCloud = () => (${JSON.stringify(cloud)});` },
    'src/renderer/features/bots/botStore': { partial: 'export const useBotProfilesLoadState = () => "ready";' },
  },
  cases: {
    default: { about: 'Cached companion row: avatar, "connecting" and spinner; no offline banner or takeover', data: { listed: true } },
    'cloud-only': { about: 'Only the cloud entry (never listed here): "connecting" and spinner', data: { listed: false } },
    'unreadable-credentials': {
      about: 'A disabled transport with an unreadable identity offers credential recovery immediately',
      data: { listed: false, reachable: true, unreadable: true },
    },
    'roster-failure': {
      about: 'An explicit roster failure offers retry without waiting for the timeout',
      data: { listed: true, reachable: true, failed: true },
    },
    'roster-timeout': {
      about: 'Reachable home with no roster entry offers retry after a 30-second timeout',
      timeout: 40_000,
      data: { listed: false, reachable: true },
    },
  },
  async ready(page) {
    await page.locator('main main').waitFor();
  },
  async check(page, ui) {
    const main = page.locator('main main');
    if (ui.case === 'unreadable-credentials') {
      const reset = main.getByRole('button', { name: await ui.t('settings.remoteControl.v2.unreadableCredentials.cardAction') });
      await reset.waitFor();
      assert.equal(await main.locator('.animate-spinner').count(), 0);
      await ui.capture('recovery');
      await reset.click();
      await page.getByText(await ui.t('settings.remoteControl.v2.unreadableCredentials.dialogTitle'), { exact: true }).waitFor();
      return;
    }
    if (ui.case === 'roster-failure') {
      await main.getByText(await ui.t('bots.sessionLoadFailedDescription')).waitFor();
      await main.getByRole('button', { name: await ui.t('bots.retry') }).waitFor();
      assert.equal(await main.locator('.animate-spinner').count(), 0);
      return;
    }
    if (ui.case === 'roster-timeout') {
      const preparing = main.getByText(await ui.t('bots.remote.preparing'), { exact: true });
      await preparing.waitFor();
      await ui.capture('preparing');
      const retry = main.getByRole('button', { name: await ui.t('bots.retry') });
      assert.equal(await retry.count(), 0);
      await main.getByText(await ui.t('bots.sessionLoadFailedDescription')).waitFor({ timeout: 35_000 });
      await ui.capture('timed-out');
      await retry.click();
      await preparing.waitFor();
      return;
    }
    await main.getByText(await ui.t('ccAgent.sidebar.machineSwitcher.connecting'), { exact: true }).waitFor();
    assert.equal(await main.locator('.animate-spinner').count(), 1, 'one spinner while connecting');
    assert.equal(await page.getByText(await ui.t('bots.remote.offlineDescription', { name: 'Writer', device: 'Home iMac' })).count(), 0,
      'no offline copy while connectivity is undetermined');
  },
};
