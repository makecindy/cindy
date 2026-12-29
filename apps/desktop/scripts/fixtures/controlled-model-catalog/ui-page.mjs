import assert from 'node:assert/strict';

export default {
  name: 'controlled-model-catalog', entry: './fixture.tsx',
  viewport: { width: 780, height: 720 },
  real: 'ModelSelectorContent, BuddyModelPanel, BotModelChainEditor, useControlledModelLocations, useDeviceProviders, useAgentCapabilities, useRemotePluginEngines, useDevicesPluginEngines, ScheduleFormDialog, updateScheduleOnDevice, CreateWorkerPopover, useOrcaWorkerSelection, ToastContainer',
  notCovered: 'Real device-link transport, main authorization, actual Agent execution and persistence',
  cases: {
    automation: { about: 'Edit a schedule on B with a share only B can access, save and reopen', viewport: { width: 1100, height: 900 } },
    'automation-plugin-share': { about: 'Edit a schedule on B with a plugin engine share only B received, save, reopen and switch back to B host engine', viewport: { width: 1100, height: 900 } },
    'buddy-plugin-share': { about: 'Configure a buddy on B with a plugin engine share B received without leaking a broken remote-provider entry', viewport: { width: 960, height: 760 } },
    'session-plugin-share': { about: 'Main session and new-chat picker on B running on a shared plugin engine shows only the real plugin tab with zero broken remote-provider duplicate', viewport: { width: 780, height: 720 } },
    default: { about: 'A controls B: choose A, B-only share, then B private source' },
    revoked: { about: 'A controls B; B has lost access to A but retains its share' },
    local: { about: 'Local catalog still includes private sources without remote reads' },
    worker: { about: 'Worker uses B-only share; creation returns the actual share ID' },
    'worker-revoked': { about: 'A revokes B after the Worker model was selected' },
    favorites: { about: 'B-only share favorites read and write B without any membership on A' },
    'shared-catalog-recovery': { about: 'B retains its share while authorization is pending, then restores the open picker on network return' },
    'shared-group-status': { about: 'B-only share shows confirmed availability through B' },
  },
  async check(page, ui) {
    if (ui.case === 'automation') {
      await page.getByRole('button', { name: /Codex · B Main Model/ }).click();
      await page.getByRole('button', { name: 'Shared · B-only share', exact: true }).click();
      const shared = page.getByText('Shared Model', { exact: true }).filter({ visible: true }).first();
      await shared.waitFor();
      await ui.capture('automation-host-share');
      await shared.click();
      const save = page.getByRole('button', { name: await ui.t('scheduler.editor.promptDialog.saveAria'), exact: true });
      await save.click();
      await page.getByTestId('reopen').click();
      const saved = await page.evaluate(() => window.catalogAcceptance.selected());
      assert.equal(saved.agentDeviceId, 'share:b-only');
      assert.equal(saved.modelAgentDeviceId, 'share:b-only');
      assert.equal(saved.model, 'shared-model');
      assert.equal(saved.providerId, 'shared');
      const restored = page.getByRole('button', { name: /Codex · Shared Model/ });
      await restored.waitFor();
      await ui.capture('automation-restored');
      await restored.click();
      await page.getByRole('button', { name: 'B Main', exact: true }).click();
      await page.getByText('B Main Model', { exact: true }).filter({ visible: true }).first().click();
      await save.click();
      await page.getByTestId('reopen').waitFor();
      const calls = await page.evaluate(() => window.catalogAcceptance.calls);
      assert.ok(calls.every(call => call.host === 'device-b'));
      const updates = calls.filter(call => call.channel === 'maker:schedule:update');
      assert.equal(updates.length, 2);
      assert.equal(updates[1].args[1].agentDeviceId, null);
      assert.equal(updates[1].args[1].modelAgentDeviceId, '');
      assert.equal(updates[1].args[1].model, 'b-main-model');
      await page.getByTestId('reopen').click();
      await page.getByRole('button', { name: /Codex · B Main Model/ }).click();
      await page.getByRole('button', { name: 'Shared · B-only share', exact: true }).click();
      await shared.waitFor();
      return;
    }
    if (ui.case === 'automation-plugin-share') {
      await page.getByRole('button', { name: /Codex · B Main Model/ }).click();
      await page.getByRole('button', { name: 'AGY · Lizi AGY', exact: true }).click();
      const sharedPluginModel = page.getByText('Gemini 4 Neon', { exact: true }).filter({ visible: true }).first();
      await sharedPluginModel.waitFor();
      await ui.capture('automation-plugin-share-picker');
      await sharedPluginModel.click();
      const save = page.getByRole('button', { name: await ui.t('scheduler.editor.promptDialog.saveAria'), exact: true });
      await save.click();
      await page.getByTestId('reopen').click();
      const saved = await page.evaluate(() => window.catalogAcceptance.selected());
      assert.equal(saved.agentKind, 'acp');
      assert.equal(saved.modelAgentKind, 'acp');
      assert.equal(saved.agentDeviceId, 'share:b-plugin');
      assert.equal(saved.modelAgentDeviceId, 'share:b-plugin');
      assert.equal(saved.providerId, 'acp-plugin:agy:engine');
      assert.equal(saved.model, 'gemini-4-neon');
      const restored = page.getByRole('button', { name: /AGY · Gemini 4 Neon/ });
      await restored.waitFor();
      assert.equal(await restored.locator('[data-remote-source-mark]').count(), 1);
      await ui.capture('automation-plugin-share-restored');
      await page.keyboard.press('Escape');
      await page.getByTestId('reopen').waitFor();
      await page.evaluate(() => window.catalogAcceptance.pausePluginShare());
      await page.getByTestId('reopen').click();
      await save.click();
      await page.getByText(await ui.t('scheduler.editor.validation.pluginEngineUnavailable'), { exact: true }).waitFor();
      assert.equal(await page.getByRole('dialog').count(), 1);
      assert.equal(await page.evaluate(() => window.catalogAcceptance.calls.filter(call => call.channel === 'maker:schedule:update').length), 1);
      await ui.capture('automation-plugin-share-paused');
      await page.getByRole('button').filter({ has: page.locator('[data-remote-source-mark]') }).first().click();
      await page.getByRole('button', { name: 'Host Engine', exact: true }).click();
      await page.getByText('Host Model', { exact: true }).filter({ visible: true }).first().click();
      await save.click();
      await page.getByTestId('reopen').waitFor();
      const calls = await page.evaluate(() => window.catalogAcceptance.calls);
      assert.ok(calls.every(call => call.host === 'device-b'));
      assert.ok(calls.some(call =>
        call.channel === 'maker:model-catalog:read'
        && call.args[0]?.op === 'read'
        && call.args[0]?.agentDeviceId === 'share:b-plugin'
        && call.args[0]?.channel === 'maker:list-plugin-engines'));
      const updates = calls.filter(call => call.channel === 'maker:schedule:update');
      assert.equal(updates.length, 2);
      assert.equal(updates[1].args[1].agentKind, 'acp');
      assert.equal(updates[1].args[1].modelAgentKind, 'acp');
      assert.equal(updates[1].args[1].agentDeviceId, null);
      assert.equal(updates[1].args[1].modelAgentDeviceId, '');
      assert.equal(updates[1].args[1].providerId, 'acp-plugin:host:engine');
      assert.equal(updates[1].args[1].model, 'host-model');
      await page.getByTestId('reopen').click();
      const hostRestored = page.getByRole('button', { name: /Host Engine · Host Model/ });
      await hostRestored.waitFor();
      assert.equal(await hostRestored.locator('[data-remote-source-mark]').count(), 0);
      await ui.capture('automation-plugin-host-restored');
      return;
    }
    if (ui.case === 'buddy-plugin-share') {
      const panel = page.getByTestId('remote-buddy-plugin-share');
      const buddyEditor = panel.getByTestId('bot-model-chain-editor').filter({ hasText: 'Cindy-Dev' });
      const trigger = buddyEditor.locator('button[aria-haspopup="listbox"]');
      await trigger.getByText('B Main Model', { exact: true }).waitFor();
      await trigger.click();
      const pluginTab = page.locator('[data-rail-item="plugin-engine:share:b-plugin:acp-plugin:agy:engine"]');
      await pluginTab.waitFor();
      const railKeys = await page.locator('[data-rail-item]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-rail-item')));
      assert.equal(railKeys.some(key => key?.startsWith('remote:share:b-plugin:')), false);
      assert.equal(railKeys.includes('remote:share:b-only:shared'), true);
      await pluginTab.click();
      const neon = page.getByText('Gemini 4 Neon', { exact: true }).filter({ visible: true }).first();
      await neon.waitFor();
      assert.equal(await page.getByText(await ui.t('newChat.modelSelector.remoteEmpty')).count(), 0);
      await ui.capture('buddy-plugin-share-picker');
      await neon.click();
      await trigger.getByText('Gemini 4 Neon', { exact: true }).waitFor();
      assert.equal(await trigger.locator('[data-remote-source-mark]').count(), 1);
      const saved = await page.evaluate(() => window.catalogAcceptance.selected());
      assert.equal(saved[0].harness, 'acp');
      assert.equal(saved[0].agentDeviceId, 'share:b-plugin');
      assert.equal(saved[0].providerId, 'acp-plugin:agy:engine');
      assert.equal(saved[0].model, 'gemini-4-neon');
      const providerListCallsForPluginShare = await page.evaluate(() =>
        window.catalogAcceptance.calls.filter(call =>
          call.channel === 'maker:model-catalog:read'
          && call.args?.[0]?.op === 'read'
          && call.args?.[0]?.agentDeviceId === 'share:b-plugin'
          && call.args?.[0]?.channel === 'maker:provider:list').length);
      assert.equal(providerListCallsForPluginShare, 0);
      await ui.capture('buddy-plugin-share-selected');
      return;
    }
    if (ui.case === 'session-plugin-share') {
      const pluginTab = page.locator('[data-rail-item="plugin-engine:share:b-plugin:acp-plugin:agy:engine"]');
      await pluginTab.waitFor();
      await page.locator('[data-rail-item="remote:share:b-only:shared"]').waitFor();
      const railKeys = await page.locator('[data-rail-item]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-rail-item')));
      assert.equal(railKeys.some(key => key?.startsWith('remote:share:b-plugin:')), false);
      assert.equal(railKeys.filter(key => key?.includes('share:b-plugin')).length, 1);
      assert.equal(await page.getByText(await ui.t('newChat.modelSelector.remoteEmpty')).count(), 0);
      await pluginTab.click();
      const neon = page.getByText('Gemini 4 Neon', { exact: true }).filter({ visible: true }).first();
      await neon.waitFor();
      const providerListCallsForPluginShare = await page.evaluate(() =>
        window.catalogAcceptance.calls.filter(call =>
          call.channel === 'maker:model-catalog:read'
          && call.args?.[0]?.op === 'read'
          && call.args?.[0]?.agentDeviceId === 'share:b-plugin'
          && call.args?.[0]?.channel === 'maker:provider:list').length);
      assert.equal(providerListCallsForPluginShare, 0);
      await ui.capture('session-plugin-share-picker');
      return;
    }
    if (ui.case === 'worker-revoked') {
      await page.getByText('A Open Model', { exact: true }).first().waitFor();
      await page.getByRole('button', { name: await ui.t('orca.createWorker.submit'), exact: true }).click();
      await page.getByText(await ui.t('settings.remoteControl.accessRevokedByPeer'), { exact: true }).waitFor();
      const attempts = await page.evaluate(() => window.catalogAcceptance.calls.filter(call => call.channel === 'maker:worker:create'));
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].args[0].agentDeviceId, 'device-a');
      await ui.capture('worker-access-revoked');
      return;
    }
    if (ui.case === 'worker') {
      await page.getByRole('dialog').waitFor();
      await page.getByText('Shared Model', { exact: true }).first().waitFor();
      await ui.capture('worker-shared-model');
      await page.getByRole('button', { name: await ui.t('orca.createWorker.submit'), exact: true }).click();
      await page.waitForFunction(() => window.catalogAcceptance.selected() !== null);
      const selection = await page.evaluate(() => window.catalogAcceptance.selected());
      assert.equal(selection.agentDeviceId, 'share:b-only');
      assert.equal(selection.model, 'shared-model');
      assert.equal(selection.executionDeviceId, undefined);
      return;
    }
    const list = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
    await list.waitFor();
    if (ui.case === 'revoked') {
      await page.getByRole('button', { name: 'Shared · B-only share', exact: true }).click();
      await list.getByText('Shared Model', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Computer A/ }).count(), 0);
      assert.equal(await list.getByText('A Open Model', { exact: true }).count(), 0);
      await ui.capture('revoked-source-with-active-share');
      return;
    }
    if (ui.case === 'local') {
      await list.getByText('A Private Model', { exact: true }).waitFor();
      assert.equal(await list.getByText('B Main Model', { exact: true }).count(), 0);
      assert.deepEqual(await page.evaluate(() => window.catalogAcceptance.calls), []);
      await ui.capture('local-private-models');
      return;
    }
    if (ui.case === 'shared-catalog-recovery') {
      await page.getByRole('button', { name: 'Shared · B-only share', exact: true }).click();
      const notice = page.getByRole('alert');
      await notice.waitFor();
      await ui.capture('pending-authorization');
      const authorizationText = await notice.innerText();
      await page.evaluate(() => {
        window.dispatchEvent(new Event('fixture:authorized'));
        window.dispatchEvent(new Event('online'));
      });
      assert.ok(authorizationText.includes(await ui.t('chat.remoteError.MODEL_CATALOG_UNCONFIRMED')));
      await list.getByText('Shared Model', { exact: true }).waitFor();
      assert.equal(await notice.count(), 0);
      assert.equal(await page.evaluate(() => window.catalogAcceptance.selected() == null), true);
      await ui.capture('recovered-share');
      return;
    }
    if (ui.case === 'shared-group-status') {
      await page.locator('[data-rail-item="remote:share:b-only:shared"]').click();
      await list.getByText('Shared Model', { exact: true }).waitFor();
      await page.getByRole('status').filter({ hasText: await ui.t('providerShare.received.groupStatus.summary', { ready: 1, total: 2 }) }).waitFor();
      const calls = await page.evaluate(() => window.catalogAcceptance.calls);
      assert.deepEqual(calls.filter(call => call.args[0]?.args?.[0]?.includeSharedGroupStatus), [{
        host: 'device-b', channel: 'maker:model-catalog:read', args: [{
          op: 'read', agentDeviceId: 'share:b-only', channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true }],
        }],
      }]);
      await ui.capture('host-share-status');
      return;
    }
    if (ui.case === 'favorites') {
      await page.getByRole('button', { name: 'Shared · B-only share', exact: true }).click();
      const model = list.getByRole('option').filter({ hasText: 'Shared Model' }).first();
      await model.hover();
      await model.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.addFavorite'), exact: true }).click();
      await page.waitForFunction(() => window.catalogAcceptance.favorites().length === 1);
      const saved = await page.evaluate(() => window.catalogAcceptance.favorites()[0]);
      assert.equal(saved.providerId, 'provider-share-favorite:["b-only","b-member","shared","global"]');
      await page.locator('[data-rail-item="all"]').click();
      await page.locator('[data-picker-sub-tab=":favorites"]').click();
      await list.getByText('Shared Model', { exact: true }).waitFor();
      await ui.capture('host-share-favorite');
      await list.getByText('Shared Model', { exact: true }).click();
      await page.waitForFunction(() => window.catalogAcceptance.selected()?.agentDevice?.deviceId === 'share:b-only');
      assert.equal((await page.evaluate(() => window.catalogAcceptance.selected())).providerId, 'shared');
      await list.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.removeFavorite'), exact: true }).click();
      await page.waitForFunction(() => window.catalogAcceptance.favorites().length === 0);
      const calls = await page.evaluate(() => window.catalogAcceptance.calls);
      assert.ok(calls.every(call => call.host === 'device-b'));
      assert.deepEqual(calls.filter(call => call.channel === 'maker:model-favorites:apply').map(call => call.args[0].kind), ['add', 'remove']);
      return;
    }
    for (const step of [
      { rail: 'A Open · Computer A', model: 'A Open Model', id: 'a-open-model', source: 'device-a' },
      { rail: 'Shared · B-only share', model: 'Shared Model', id: 'shared-model', source: 'share:b-only' },
      { rail: 'B Private', model: 'B Private Model', id: 'b-private-model', source: null },
    ]) {
      await page.getByRole('button', { name: step.rail, exact: true }).click();
      await list.getByText(step.model, { exact: true }).waitFor();
      assert.equal(await list.getByText('A Private Model', { exact: true }).count(), 0);
      await ui.capture(step.id);
      await list.getByText(step.model, { exact: true }).click();
      await page.waitForFunction(id => window.catalogAcceptance.selected()?.modelId === id, step.id);
      const selected = await page.evaluate(() => window.catalogAcceptance.selected());
      assert.equal(selected.agentDevice?.deviceId ?? null, step.source);
    }
    const calls = await page.evaluate(() => window.catalogAcceptance.calls);
    assert.ok(calls.length > 0 && calls.every(call => call.host === 'device-b'));
  },
};
