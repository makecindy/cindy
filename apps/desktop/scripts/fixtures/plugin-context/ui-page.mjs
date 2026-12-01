import assert from 'node:assert/strict';

export default {
  name: 'plugin-context',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 720 },
  real: 'CCAgentSessionView, ChatInput, slash dispatch, makerChatStore status reducer, SystemCard and theme',
  notCovered: 'Real plugin process, ACP transport, database and cross-device relay; host data and ancillary catalog hooks are isolated fixtures.',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: 'local', user: null, dataOwnerId: 'fixture', dataOwnerGeneration: 1, deviceId: 'fixture-device' }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => null; export const useOptionalDataOwnerGeneration = () => 1;` },
    'src/renderer/hooks/useCCSessions': { partial: `export const useCCSessions = () => ({ sessions: [], refreshSessions: async () => {}, patchLocal: () => {} });` },
    'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [], loading: false });`,
    'src/renderer/hooks/useDeviceProviders': { partial: `export const useDeviceProviders = () => ({ providers: [], loading: false, unsupported: false });` },
    'src/renderer/hooks/useConnectedSource': `export const useConnectedSource = () => ({ hasConnectedSource: true, loading: false });`,
    'src/renderer/hooks/useAvailableAgents': { partial: `export const useAvailableAgents = () => ({ agents: [], loading: false });` },
    'src/renderer/hooks/useAgentCapabilities': { partial: `export const useAgentCapabilities = () => ({ capabilities: null, loading: false });` },
    'src/renderer/voice-input/workletUrl': `export const getVoiceInputWorkletUrl = () => '';`,
  },
  cases: {
    default: { about: 'The real /context entry returns live usage and expandable API details.' },
    fallback: { about: 'When live lookup fails the latest reported snapshot remains visible.', data: { query: 'fail', snapshot: 2400 } },
    stopped: { about: 'Stopping a running plugin keeps the last reported usage available to /context.', data: { query: 'fail', snapshot: 2400 } },
    zero: { about: 'A reported zero is distinct from a plugin that does not report usage.', data: { query: 'fail', snapshot: 0 } },
    unreported: { about: 'A plugin with no reported window does not show a fabricated zero.', data: { query: 'fail' } },
    stale: { about: 'A newer usage event wins over a delayed live query.', data: { query: 'pending', snapshot: 2400 } },
    'delayed-detail': { about: 'A restored newer snapshot wins over an older delayed live query.', data: { query: 'pending', detail: 'pending', snapshot: 2400 } },
  },
  async ready(page) { await page.locator('.ProseMirror').waitFor(); },
  async check(page, ui) {
    if (ui.case === 'stopped') {
      await page.locator('button.composer-send[data-send-action="stop"]').click();
      await page.waitForFunction(() => !window.__pluginContextFixture.isRunning());
    }
    const editor = page.locator('.ProseMirror');
    await editor.click();
    await page.keyboard.type('/context');
    await page.keyboard.press('Escape');
    const send = page.locator('button.composer-send[data-send-action="send"]');
    assert.equal(await send.isDisabled(), false, 'the actual send control must be enabled');
    await send.click();
    try {
      await page.waitForFunction(() => window.__pluginContextFixture.calls.includes('getContextUsage'), null, { timeout: 3000 });
    } catch {
      throw new Error(`context lookup not reached; action=${await send.getAttribute('data-send-action')}; calls=${JSON.stringify(await page.evaluate(() => window.__pluginContextFixture.calls))}`);
    }
    if (ui.case === 'stale' || ui.case === 'delayed-detail') {
      await page.waitForFunction(() => document.body.textContent?.includes('2.4K'));
      if (ui.case === 'delayed-detail') {
        await page.waitForFunction(() => window.__pluginContextFixture.detailReady());
        await page.evaluate(() => window.__pluginContextFixture.settleDetail());
        await page.waitForFunction(() => window.__pluginContextFixture.currentTokens() === 4000);
      } else {
        await page.evaluate(() => window.__pluginContextFixture.update(4000));
      }
      await page.evaluate(() => window.__pluginContextFixture.settle());
      await page.waitForFunction(() => document.body.textContent?.includes('4K / 8K'));
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.systemCard.context.expand') }).count(), 0);
    } else if (ui.case === 'unreported') {
      await page.getByText(await ui.t('chat.systemCard.context.noReportedUsage')).waitFor();
    } else if (ui.case === 'fallback' || ui.case === 'stopped') {
      await page.waitForFunction(() => document.body.textContent?.includes('2.4K / 8K'));
    } else if (ui.case === 'zero') {
      await page.waitForFunction(() => document.body.textContent?.includes('0 / 8K'));
    } else {
      await page.waitForFunction(() => document.body.textContent?.includes('1.2K / 8K'));
      await page.getByRole('button', { name: await ui.t('chat.systemCard.context.expand') }).click();
      await page.getByText(await ui.t('chat.systemCard.context.apiUsage')).waitFor();
      assert.equal(await page.getByText('900', { exact: true }).count(), 1);
    }
    await ui.capture('context-result');
  },
};
