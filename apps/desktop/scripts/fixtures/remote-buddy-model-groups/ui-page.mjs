import assert from 'node:assert/strict';

export default {
  name: 'remote-buddy-model-groups',
  entry: './fixture.tsx',
  viewport: { width: 950, height: 680 },
  real: 'RemoteTeammateSettings, BotSettings, RemoteBuddyModelsPage, BuddyModelPanel, BotModelChainEditor, ModelSelector, remote settings client and profile store',
  notCovered: 'The roster, catalogs, remote IPC, persistence and host receipt are simulated. No Desktop device-link transport, native Windows/Linux pairing, or model execution.',
  stubs: {
    'src/renderer/features/bots/useRemoteBots': { partial:
      'export const useRemoteBots = () => [window.remoteBuddyModelsFixture.buddy];' },
    'src/renderer/features/bots/companionCloudStore': { partial:
      'export const useCompanionCloud = () => window.remoteBuddyModelsFixture.cloud;' },
    'src/renderer/hooks/useControllableDevices': { partial:
      'export const useSelectableDevices = () => ({ devices: [], loaded: true });' },
    'src/renderer/hooks/useModelRouteDevices':
      'export const useModelRouteDevices = ({ leadAgentDeviceId }) => ({ devices: [], leadAgentDeviceId: leadAgentDeviceId ?? null });',
    'src/renderer/hooks/useProviders': { partial:
      'export const useProviders = () => window.remoteBuddyModelsFixture.catalogs["fixture-a"];' },
    'src/renderer/hooks/useDevicesProviders': { partial:
      'export const useDevicesProviders = keys => new Map(keys.map(key => [key, window.remoteBuddyModelsFixture.catalogs[key] ?? window.remoteBuddyModelsFixture.emptyCatalog]));' },
  },
  cases: {
    'empty-default': { about: 'A buddy can copy a read-only remote default once it becomes available.' },
    default: { about: 'Computer A edits a B-only smart route in B buddy settings; B receipts are read back before and after replacing it with a plain model.' },
    summary: { about: 'The model summary on Computer A identifies the B-only route already configured for the buddy on B.' },
  },
  async check(page, ui) {
    if (ui.case === 'summary') {
      const controls = page.getByTestId('bot-primary-model-controls');
      const trigger = controls.locator('button[aria-haspopup="listbox"]');
      await trigger.getByText('B-only Original Route', { exact: true }).waitFor();
      assert.equal(await trigger.count(), 1);
      assert.equal(await trigger.isDisabled(), true);
      assert.equal(await controls.getByText('A-only Original Route', { exact: true }).count(), 0);
      await ui.capture('b-summary-bound-route');
      await page.getByRole('button', { name: await ui.t('bots.model.openSettings') }).click();
      const destination = '/settings?tab=model-groups&section=buddies&buddyDevice=fixture-b';
      await page.getByTestId('fixture-root').and(page.locator(`[data-location="${destination}"]`)).waitFor();
      return;
    }
    const settings = page.getByTestId('remote-buddy-models');
    const editor = settings.getByTestId('bot-model-chain-editor').filter({ hasText: 'Fixture Buddy B' });
    const picker = editor.locator('button[aria-haspopup="listbox"]');
    const list = page.getByRole('listbox');
    const group = id => list.locator(`[data-model-group="route:B-${id}"]`);
    const routeRail = page.locator('[data-rail-item="model-groups"]');
    const state = () => page.evaluate(() => ({
      calls: window.remoteBuddyModelsFixture.calls,
      saved: window.remoteBuddyModelsFixture.saved(),
    }));
    if (ui.case === 'empty-default') {
      const add = settings.getByRole('combobox', { name: await ui.t('modelGroups.buddies.addOwn') });
      const hint = settings.getByText(await ui.t('modelGroups.buddies.chooseDefaultFirst'), { exact: true });
      await hint.waitFor();
      assert.equal(await add.isDisabled(), true);
      assert.equal(await add.getAttribute('aria-describedby'), await hint.getAttribute('id'));
      await settings.getByText(await ui.t('modelGroups.buddies.deviceDefaultReadOnly')).waitFor();
      await ui.capture('empty-default');
      await settings.getByRole('button', { name: await ui.t('modelGroups.settings.back') }).click();
      await page.evaluate(() => { window.remoteBuddyModelsFixture.defaultAvailable = true; });
      await page.getByRole('button', { name: 'Open B buddy settings' }).click();
      await add.waitFor();
      assert.equal(await add.isEnabled(), true);
      assert.equal(await hint.count(), 0);
      await add.press('ArrowDown');
      await page.getByRole('option', { name: 'Fixture Buddy B' }).click();
      await picker.getByText('B Plain Model', { exact: true }).waitFor();
      const { calls } = await state();
      assert.equal(calls.filter(call => call.op === 'models.setDefault').length, 0);
      const writes = calls.filter(call => call.op === 'profile.update');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].deviceId, 'fixture-b');
      assert.equal(writes[0].buddyId, 'fixture-buddy-b');
      assert.equal(writes[0].chain[0].model, 'b-plain');
      return;
    }
    const openGroups = async (trigger) => {
      await trigger.click();
      await routeRail.click();
      await group('original').waitFor();
      await group('replacement').waitFor();
      assert.equal(await list.getByText('A-only Original Route', { exact: true }).count(), 0);
      assert.equal(await list.getByText('A-only Replacement Route', { exact: true }).count(), 0);
    };
    const reopen = async () => {
      const previousReads = (await state()).calls.filter(call => call.op === 'profile.get').length;
      await settings.getByRole('button', { name: await ui.t('modelGroups.settings.back') }).click();
      await settings.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Open B buddy settings' }).click();
      await picker.waitFor();
      assert.equal((await state()).calls.filter(call => call.op === 'profile.get').length, previousReads + 1);
    };
    await settings.getByRole('heading', { name: /Buddy Computer B/ }).waitFor();
    await picker.getByText('B-only Original Route', { exact: true }).waitFor();
    assert.equal(await picker.count(), 1, 'An imported legacy backup must not add a second picker');
    assert.equal((await state()).saved.length, 2, 'A legacy backup exists in the fixture');
    await openGroups(picker);
    assert.equal(await group('original').getAttribute('aria-selected'), 'true');
    await ui.capture('original-b-binding');
    await group('replacement').click();
    await picker.getByText('B-only Replacement Route', { exact: true }).waitFor();
    const first = await state();
    const writes = first.calls.filter(call => call.op === 'profile.update');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].deviceId, 'fixture-b');
    assert.equal(writes[0].buddyId, 'fixture-buddy-b');
    assert.equal(writes[0].chain[0].modelGroup, 'B-replacement');
    assert.equal(first.saved.length, 1);
    assert.equal(first.saved[0].model, 'b-replacement');
    await reopen();
    await picker.getByText('B-only Replacement Route', { exact: true }).waitFor();
    await openGroups(picker);
    assert.equal(await group('replacement').getAttribute('aria-selected'), 'true');
    await ui.capture('b-route-reopened');
    await page.locator('[data-rail-item="provider:b-provider"]').click();
    await list.getByRole('option').filter({ hasText: 'B Plain Model' }).getByText('B Plain Model', { exact: true }).click();
    await picker.getByText('B Plain Model', { exact: true }).waitFor();
    await reopen();
    await picker.getByText('B Plain Model', { exact: true }).waitFor();
    const last = await state();
    assert.equal(last.calls.filter(call => call.op === 'profile.update').length, 2);
    assert.equal(last.saved[0].model, 'b-plain');
    assert.equal(last.saved[0].providerId, 'b-provider');
    assert.equal(Object.hasOwn(last.saved[0], 'modelGroup'), false);
    await ui.capture('plain-model-reopened');
    await page.getByRole('button', { name: 'Open B new-task picker' }).click();
    const taskPicker = page.getByTestId('new-task-model-picker').locator('button[aria-haspopup="listbox"]');
    await openGroups(taskPicker);
    await ui.capture('b-new-task-comparison');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Open A new-task picker' }).click();
    await taskPicker.click();
    await routeRail.click();
    await list.getByText('A-only Original Route', { exact: true }).waitFor();
    await list.getByText('A-only Replacement Route', { exact: true }).waitFor();
    assert.equal(await group('original').count(), 0);
    assert.equal(await group('replacement').count(), 0);
    await ui.capture('a-new-task-comparison');
  },
};
