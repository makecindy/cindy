import assert from 'node:assert/strict';

const longComputerName = 'Studio Mac · ' + 'Production workstation for design and development · '.repeat(2) + 'Remote computer';

export default {
  name: 'error-identity-restore',
  entry: './fixture.tsx',
  viewport: { width: 780, height: 620 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard':
      'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
  },
  real: 'makerChatStore projection restore, light subscription, safe live error identity, MessageStream banner ownership and history fallback, findErrorTailMessage, ErrorTailErrorBanner, ErrorBanner and PluginGroupContinueOffer',
  notCovered: 'Full CCAgentSessionView/RemoteWorkerSessionPane mounting, real database, Host/relay transport, upstream model execution; recovery enqueue and dismissal persistence (store unit tests cover dismissal)',
  cases: {
    'omitted-image': {
      about: 'Claude continues with the text after omitting a damaged image',
      data: { omittedImage: 'Image "无法解码.png" was omitted because its data is invalid. Send a replacement image if needed. Your text was retained.' },
      viewport: { width: 360, height: 240 },
    },
    default: { about: 'Snapshot-only restore with a later system row and an unrelated historical error' },
    narrow: { about: 'Same restore at 320 px', viewport: { width: 320, height: 640 } },
    'plugin-group-error': { about: 'Plugin account stopped; explicit continue on another group computer', data: { pluginGroupError: true }, viewport: { width: 780, height: 480 } },
    'plugin-group-error-narrow': { about: 'Plugin group continuation with a long computer name at 320 px', data: { pluginGroupError: true, computerName: longComputerName }, viewport: { width: 320, height: 480 } },
    'plugin-group-error-compact': { about: 'Plugin group continuation with a long computer name at 560 px', data: { pluginGroupError: true, computerName: longComputerName }, viewport: { width: 560, height: 480 } },
    'codex-reconnect': { about: 'Codex retry count and shared timeout in a narrow task', data: { codexReconnect: true }, viewport: { width: 320, height: 144 } },
    'engine-retry': { about: 'Unknown engine retry with and without a reported count', data: { engineRetry: true }, viewport: { width: 320, height: 160 } },
    'routed-capacity': { about: 'Capacity retries, smart route takeover and final recovery actions at 320 px', data: { routedCapacity: true }, viewport: { width: 320, height: 220 } },
    'automatic-reconnect': { about: 'A scheduled continuation shows its own attempt count after the model connection times out', data: { autoResume: true }, viewport: { width: 360, height: 200 } },
    terminal: { about: '#10744: zero assistant output, reconnect timeout, then a restored-location card', data: { terminal: true } },
    'terminal-dismiss': { about: 'Dismissed timeout stays dismissed across later location records', data: { terminal: true, action: 'dismiss' } },
    'terminal-retry': { about: 'Accepted recovery input retires the old timeout banner', data: { terminal: true, action: 'retry' } },
    'terminal-live': { about: 'Legacy Host live banner safely owns its matching error before a location card; disconnect returns ownership to history', data: { terminal: true, mode: 'live' } },
    'terminal-readonly': { about: 'Disconnected read-only task retains its failure in history without a recovery banner', data: { terminal: true, mode: 'readonly' } },
    'terminal-standalone': { about: 'Standalone MessageStream does not implicitly own or suppress the terminal failure', data: { terminal: true, mode: 'standalone' } },
    'terminal-pending': { about: 'A queued continuation hides the recovery banner, not the historical failure', data: { terminal: true, mode: 'pending' } },
  },
  async ready(page) {
    await page.getByTestId('tail-error').or(page.getByTestId('restore')).or(page.getByTestId('auto-resume')).or(page.getByTestId('image-omission')).waitFor();
  },
  async check(page, ui) {
    if (ui.data.omittedImage) {
      await page.locator('[data-notice-tone="neutral"]').getByText(await ui.t('chat.errorBanner.imageOmitted', { name: '无法解码.png' }), { exact: true }).waitFor();
      assert.equal(await page.getByText(await ui.t('chat.errorBanner.replyFailed')).count(), 0);
      await ui.capture('omitted-image');
      return;
    }
    if (ui.data.pluginGroupError) {
      const switchLabel = await ui.t('providerGroup.pluginSwitchContinue', { label: ui.data.computerName ?? 'Studio Mac' });
      const button = page.getByRole('button', { name: switchLabel });
      await button.waitFor();
      const retry = page.getByRole('button', { name: await ui.t('chat.errorBanner.retry') });
      const details = page.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw') });
      await retry.waitFor();
      await details.waitFor();
      const actionRow = button.locator('..');
      assert.equal(await actionRow.getByRole('button', { name: await ui.t('chat.errorBanner.retry') }).count(), 1);
      assert.equal(await actionRow.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw') }).count(), 1);
      assert.equal(await button.getAttribute('title'), switchLabel);
      if (ui.data.computerName) {
        assert.equal(await button.locator('span.truncate').evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), true);
        const rowBox = await actionRow.boundingBox();
        for (const action of [button, retry, details]) {
          const box = await action.boundingBox();
          assert.ok(box && rowBox && box.x >= rowBox.x - 1 && box.x + box.width <= rowBox.x + rowBox.width + 1);
        }
      }
      assert.equal(await page.getByTestId('plugin-group-continued').count(), 0);
      await ui.capture('plugin-group-offer');
      await button.click();
      await page.getByTestId('plugin-group-continued').waitFor();
      assert.equal(await button.count(), 0);
      return;
    }
    if (ui.data.codexReconnect) {
      const key = ui.role === 'after' ? 'codexReconnect' : 'labelWithProgress';
      await page.getByText(await ui.t(`chat.systemCard.autoResumePending.${key}`, { attempt: 3, total: 5 })).waitFor();
      assert.ok(await page.getByTestId('auto-resume').evaluate(el => el.scrollWidth <= el.clientWidth));
      return;
    }
    if (ui.data.engineRetry) {
      const subject = page.getByTestId('auto-resume');
      if (ui.role === 'after') {
        await subject.getByText(await ui.t('chat.routeRecovery.retrying'), { exact: true }).waitFor();
      }
      await ui.capture('uncounted-retry');
      await page.getByTestId('counted').click();
      if (ui.role === 'after') {
        await subject.getByText(`${await ui.t('chat.routeRecovery.retrying')} · 2/3`, { exact: true }).waitFor();
      }
      await ui.capture('counted-retry');
      return;
    }
    if (ui.data.routedCapacity) {
      const subject = page.getByTestId('auto-resume');
      const retry = subject.getByTitle(await ui.t('chat.errorBanner.retryTitle'), { exact: true });
      if (ui.role === 'after') {
        await subject.getByRole('status').getByText(await ui.t('chat.errorBanner.overloadRetryingNoCountWithProvider', { provider: 'OpenAI' })).waitFor();
        assert.equal(await retry.count(), 0);
      }
      await ui.capture('native-retry');
      await page.getByTestId('same-source').click();
      if (ui.role === 'after') {
        await subject.getByText(`${await ui.t('chat.routeRecovery.retryCurrentSource')} · 1/2`, { exact: true }).waitFor();
      }
      await ui.capture('retry-current-source');
      await page.getByTestId('switch').click();
      if (ui.role === 'after') {
        await subject.getByText(await ui.t('chat.routeRecovery.tryAnotherSource'), { exact: true }).waitFor();
      }
      await ui.capture('trying-another-source');
      await page.getByTestId('continued').click();
      await subject.getByText(await ui.t('chat.systemCard.autoResume.agentSwitch.overload', { from: 'Model A', to: 'Model B' }), { exact: true }).waitFor();
      await ui.capture('continued-on-another-source');
      await page.getByTestId('failed').click();
      await retry.waitFor();
      assert.equal(await subject.getByRole('status').count(), 0);
      await ui.capture('capacity-exhausted');
      return;
    }
    if (ui.data.autoResume) {
      const card = page.getByTestId('auto-resume');
      await card.getByText(await ui.t('chat.systemCard.autoResumePending.continuingWithProgress', { attempt: 1, total: 5 })).waitFor();
      await card.getByText(await ui.t('logic.errors.codexReconnectStalled')).waitFor();
      return;
    }
    if (ui.data.terminal) {
      const banner = page.getByTestId('tail-error');
      const timeout = await ui.t('logic.errors.codexReconnectStalled');
      if (['readonly', 'standalone', 'pending'].includes(ui.data.mode)) {
        const historyError = page.locator('[data-message-client-id="timeout"]');
        await historyError.getByText(timeout, { exact: true }).waitFor();
        assert.equal(await banner.getByText(timeout, { exact: true }).count(), 0, 'no banner may silently own a historical error');
        assert.equal(await page.getByText(timeout, { exact: true }).count(), 1);
        await ui.capture(`terminal-${ui.data.mode}`);
        return;
      }
      await banner.getByText(timeout, { exact: true }).waitFor();
      assert.equal(await page.getByText(timeout, { exact: true }).count(), 1, 'the timeout must have one actionable owner');
      assert.equal(await page.locator('[data-message-client-id="location"]').count(), 1);
      await banner.getByRole('button', { name: await ui.t('chat.errorBanner.silentStopContinueTitle'), exact: true }).waitFor();
      await ui.capture('terminal-error');
      if (ui.data.mode === 'live') {
        await page.getByTestId('disconnect').click();
        await page.locator('[data-message-client-id="timeout"]').getByText(timeout, { exact: true }).waitFor();
        assert.equal(await banner.getByText(timeout, { exact: true }).count(), 0, 'disconnect must return the live error to history');
        assert.equal(await page.getByText(timeout, { exact: true }).count(), 1);
        await ui.capture('disconnected-history');
        await page.getByTestId('disconnect').click();
        await banner.getByText(timeout, { exact: true }).waitFor();
        assert.equal(await page.getByText(timeout, { exact: true }).count(), 1, 'reconnect must restore a single banner owner');
        return;
      }
      if (ui.data.action) {
        const key = ui.data.action === 'dismiss' ? 'chat.errorBanner.cancelTitle' : 'chat.errorBanner.silentStopContinueTitle';
        await banner.getByRole('button', { name: await ui.t(key), exact: true }).click();
        await banner.getByText(timeout, { exact: true }).waitFor({ state: 'hidden' });
        await page.getByTestId('boundary').click();
        await banner.getByText(timeout, { exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await banner.getByText(timeout, { exact: true }).count(), 0, 'a later location record must not revive a handled failure');
      }
      await page.getByTestId('progress').click();
      await banner.getByText(timeout, { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await banner.getByText(timeout, { exact: true }).count(), 0, 'a later answer resolves the banner even before another location record');
      return;
    }
    const current = page.getByText(await ui.t('logic.errors.turnFailed'), { exact: true });
    await current.first().waitFor();
    assert.equal(await current.count(), 1, 'current failure must have one owner');
    assert.equal(await page.locator('[data-message-client-id="error-earlier"]').count(), 1);
    await page.getByTestId('restore').click();
    assert.equal(await current.count(), 1, 'recreated view must retain the row identity');
    const details = page.getByTestId('live-error').locator('button[aria-expanded]');
    await details.click();
    assert.equal(await details.getAttribute('aria-expanded'), 'true');
  },
};
