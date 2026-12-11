import assert from 'node:assert/strict';

export default {
  name: 'model-groups-source-detail', entry: './fixture.tsx', viewport: { width: 820, height: 1080 },
  real: 'Production SourceRouteDetail + ModelGroupRoutePreview: flat numbered local accounts, BYOK, and shared sources with individual switches, zero nested auto rows, and flat dry-run trace',
  notCovered: 'Main-process automatic route deduplication (covered by sourceRoutes.test.ts) and live provider IPC',
  stubs: {
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.sourceDetailFixture.local;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = () => window.sourceDetailFixture.remote;' },
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useSelectableDevices = () => window.sourceDetailFixture.selectable;' },
    'src/renderer/features/provider-share/useProviderShareAgentDevices': { partial: 'export const useProviderShareAgentDevices = () => window.sourceDetailFixture.shareName;' },
    'src/renderer/hooks/useModelRouteDevices': { partial: 'export const useModelRouteDevices = () => window.sourceDetailFixture.modelRouteDevices;' },
    'src/renderer/hooks/usePluginEngines': {
      partial: 'export const usePluginEngines = () => window.sourceDetailFixture.pluginEngines; export const useDevicesPluginEngines = () => window.sourceDetailFixture.devicesPluginEngines; export const useRemotePluginEngines = () => [];',
    },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.sourceDetailFixture.localGroups;' },
  },
  cases: {
    default: { about: 'Flat 4-source provider route (2 local accounts, BYOK, share) with flat Test preview open' },
    weighted: { about: 'Weighted strategy with one local account toggled off and skipped in Test preview', data: { mode: 'weighted' } },
    'source-tasks': { about: 'Managed sessions on a local provider and a shared provider with the task list open', data: { mode: 'source-tasks' } },
    credits: { about: 'Exhausted subscription accounts with and without credits authorization', data: { mode: 'credits' } },
    'credits-quota-ready': { about: 'Credits authorization does not displace an account with subscription quota', data: { mode: 'credits', firstAccountHasQuota: true } },
    'alignment-preview': { about: 'Alignment entry and confirmation with move reasons', data: { mode: 'alignment' } },
    'alignment-blocked': { about: 'Alignment cannot move enough tasks', data: { mode: 'alignment', alignmentState: 'blocked' } },
    'alignment-pending': { about: 'Apply and undo a pending alignment', data: { mode: 'alignment', alignmentState: 'pending' } },
    'mixed-tier': { about: 'The priority selector follows a source with different per-engine billing, or pins any tier', data: { mode: 'mixed-tier' } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (ui.case.startsWith('alignment-')) {
      const entry = page.locator('[data-model-group-alignment-entry]');
      await entry.waitFor();
      if (ui.case === 'alignment-preview') await ui.capture('entry');
      await entry.click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.title', { ratio: '1 : 3' }) }).waitFor();
      if (ui.case === 'alignment-blocked') {
        await dialog.locator('[data-alignment-blocked]').waitFor();
        assert.equal(await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).isDisabled(), true);
        const unchanged = dialog.getByRole('button', { name: /不动的 8 个/ });
        await unchanged.waitFor();
        await unchanged.click();
        assert.equal(await dialog.getByText('目标来源放不下', { exact: true }).count(), 3);
        await unchanged.click();
        await ui.capture('blocked');
      } else if (ui.case === 'alignment-pending') {
        await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).click();
        const pending = page.locator('[data-model-group-alignment-entry="pending"]');
        await pending.waitFor();
        await ui.capture('pending-entry');
        await pending.click();
        await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.pendingTitle') }).waitFor();
        await ui.capture('pending');
        await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.undo') }).click();
        await page.locator('[data-model-group-alignment-entry="deviation"]').waitFor();
      } else {
        assert.equal(await dialog.locator('[data-provider-task-next-turn="pendingSwitch"]').count(), 3);
        assert.equal(await dialog.getByText('GPT-6.2-Sol', { exact: true }).count(), 3);
        assert.equal(await dialog.locator('[data-provider-task-next-turn="pendingSwitch"]').filter({ hasText: 'GPT-6.2-Sol' }).count(), 3);
        await dialog.getByText('· 目标 2', { exact: true }).waitFor();
        const staying = dialog.locator('button[aria-expanded=false]');
        assert.equal(await dialog.getByText('检查跨端消息').count(), 0);
        await staying.click();
        await dialog.getByText('检查跨端消息').waitFor();
        await staying.count();
        await dialog.locator('button[aria-expanded=true]').click();
        await ui.capture('confirmation');
      }
      return;
    }

    if (ui.case === 'credits-quota-ready') {
      const label = await ui.t('modelGroups.settings.allowCredits');
      const checkbox = page.locator('[data-source-route-member="1"]').getByRole('checkbox', { name: label });
      const button = page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]');
      const preview = page.getByTestId('model-group-preview');
      for (const checked of [true, false]) {
        await checkbox.setChecked(checked);
        await button.click();
        const picked = preview.locator('[data-model-group-trace="picked"]').filter({ hasText: 'account-a@example.com' });
        await picked.waitFor();
        assert.equal(await picked.count(), 1);
        await ui.capture(checked ? 'quota-ready-opt-in' : 'quota-ready-default');
      }
      return;
    }
    if (ui.case === 'credits') {
      const first = page.locator('[data-source-route-member="0"]');
      const second = page.locator('[data-source-route-member="1"]');
      const label = await ui.t('modelGroups.settings.allowCredits');
      const firstBox = first.getByRole('checkbox', { name: label });
      const secondBox = second.getByRole('checkbox', { name: label });
      await secondBox.waitFor();
      assert.equal(await firstBox.isChecked(), false);
      assert.equal(await secondBox.isChecked(), true);
      assert.equal(await page.getByRole('checkbox', { name: label }).count(), 2);
      const boxPositions = await Promise.all([firstBox.boundingBox(), secondBox.boundingBox()]);
      assert.equal(boxPositions[0]?.x, boxPositions[1]?.x);
      const titleOpacity = (row) => row.locator(':scope > span:nth-child(2) > span:first-child > span:first-child')
        .evaluate(node => getComputedStyle(node).opacity);
      assert.equal(await titleOpacity(first), '0.6');
      assert.equal(await titleOpacity(second), '1');
      const previewButton = page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]');
      const preview = page.getByTestId('model-group-preview');
      await previewButton.click();
      await preview.getByText(await ui.t('modelGroups.why.creditsFallbackSource', { source: 'OpenAI · account-b@example.com' })).waitFor();
      await ui.capture('credits-authorized');
      const initialRouting = await page.evaluate(async () => ({
        retry: window.inspectCreditsRouting(),
        disabled: await window.inspectTurnRouting('disabled'),
      }));
      assert.equal(initialRouting.retry.selected.accountId, 'second');
      assert.equal(initialRouting.retry.selected.why, 'creditsFallback');
      assert.equal(initialRouting.disabled.action, 'switch');
      assert.equal(initialRouting.disabled.cause, 'source-disabled');
      assert.equal(initialRouting.disabled.target.accountId, 'second');
      assert.equal(initialRouting.disabled.usesCredits, true);
      if (ui.role === 'before') return;
      await secondBox.uncheck();
      await previewButton.click();
      await preview.getByText(await ui.t('modelGroups.settings.try.unavailable')).waitFor();
      assert.equal(await preview.locator('[data-model-group-trace="picked"]').count(), 0);
      assert.equal(await preview.locator('[data-model-group-trace="skipped"]').count(), 4);
      const routing = await page.evaluate(async () => ({
        retry: window.inspectCreditsRouting(),
        disabled: await window.inspectTurnRouting('disabled'),
        unavailable: await window.inspectTurnRouting('unavailable'),
        ready: await window.inspectTurnRouting('ready'),
      }));
      assert.equal(routing.retry.selected.providerId, 'byok-1');
      assert.equal(routing.retry.selected.why, 'soonest');
      assert.deepEqual(routing.disabled, { action: 'keep', reason: 'no-alternative' });
      assert.deepEqual(routing.unavailable, { action: 'keep', reason: 'no-alternative' });
      assert.equal(routing.ready.action, 'switch');
      assert.equal(routing.ready.cause, 'preflight-unavailable');
      assert.equal(routing.ready.target.accountId, 'second');
      await ui.capture('credits-not-authorized');
      return;
    }
    if (ui.case === 'source-tasks') {
      const pill = (row) => page.locator(`[data-source-route-member="${row}"] [data-provider-tasks-pill] button`);
      await pill(2).waitFor();
      await pill(3).waitFor();
      assert.equal(await pill(0).count(), 0);
      assert.equal(await pill(1).count(), 0);
      await ui.capture('source-tasks');
      await pill(2).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('检查接口超时').waitFor();
      assert.equal(await dialog.locator('.provider-task-row').count(), 1);
      assert.equal(await dialog.getByText('直接使用 OpenAI-Codex').count(), 0);
      assert.equal(await dialog.locator('[data-settings-search-action="Opens the smart route bound to this task"]').count(), 1);
      await ui.capture('source-tasks-dialog');
      return;
    }
    if (ui.case === 'mixed-tier') {
      const control = page.locator('[data-source-route-provider="mixed-kimi"] [data-model-group-source-tier]');
      await control.getByRole('combobox').waitFor();
      await ui.capture('mixed-tier');
      assert.equal(await control.getAttribute('data-model-group-source-tier'), 'follow');
      await control.getByRole('combobox').click();
      assert.equal(await page.getByRole('option').count(), 4);
      return;
    }
    const members = [0, 1, 2, 3].map((i) => page.locator(`[data-source-route-member="${i}"]`));
    await members[0].waitFor();
    await page.getByText('account-a@example.com').waitFor();
    await page.getByText('account-b@example.com').waitFor();
    assert.doesNotMatch((await members[0].textContent()) ?? '', /OpenAI · account-a@example\.com/);
    assert.doesNotMatch((await members[1].textContent()) ?? '', /OpenAI · account-b@example\.com/);
    assert.equal(await page.locator('[data-auto-route^="accounts:"]').count(), 0);
    assert.equal(await page.locator('[data-auto-route^="computers:"]').count(), 0);
    for (const member of members) {
      assert.equal(await member.locator('[role="switch"]').count(), 1);
    }
    await page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]').click();
    const preview = page.getByTestId('model-group-preview');
    await preview.waitFor();
    const previewText = await preview.textContent();
    assert.match(previewText ?? '', /OpenAI · account-a@example\.com/);
    assert.match(previewText ?? '', /OpenAI · account-b@example\.com/);
    assert.match(previewText ?? '', /OpenAI-Codex/);
    if (ui.case === 'weighted') {
      assert.equal(await preview.locator('[data-model-group-trace="skipped"]').count(), 1);
    } else {
      assert.equal(await preview.locator('[data-model-group-trace="picked"]').count(), 1);
      assert.equal(await preview.locator('[data-model-group-trace="standby"]').count(), 3);
    }
    await ui.capture(ui.case === 'weighted' ? 'weighted' : 'default');
  },
};
