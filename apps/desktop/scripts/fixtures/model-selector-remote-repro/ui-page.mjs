import assert from 'node:assert/strict';

// Browser-tier regression for duplicate source rails when remotely viewing a task.
// The former performance/group fixtures do not cover equivalent account records.
// Minimal input: two target records with equal verified account keys and models,
// plus a distinct viewer catalog. Observe both the rail and selectable model rows.
// Only host catalog data is replaced. Production filtering and rail rendering stay real.
export default {
  name: 'model-selector-remote-repro', entry: './fixture.tsx', viewport: { width: 780, height: 650 },
  real: 'Production ModelSelector, draft-model loading gate, and source-folding/rail rendering',
  notCovered: 'Live MBP screenshot identity, credentials, actual network or task failover',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: false, availableModels: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra" }], effortLevels: [{ id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.selectorRepro.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = id => id ? window.selectorRepro.target : window.selectorRepro.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = keys => new Map(keys.flatMap(key => { const hit = Object.entries(window.selectorRepro.others).find(([id]) => key === id || key.includes(JSON.stringify(id))); return hit ? [[key, hit[1]]] : []; }));' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => ({});' },
  },
  cases: {
    'draft-pending-local': { about: 'A local project restore keeps the dormant model, engine mark and effort shortcut hidden until the draft resolves', viewport: { width: 440, height: 140 } },
    'draft-pending-remote': { about: 'Remote engine follow shows the remote loading label despite a ready catalog, then reveals the resolved draft', viewport: { width: 440, height: 140 } },
    'saved-draft-source-unavailable': { about: 'An unavailable saved local model stays visible and opens the picker for a replacement' },
    local: { about: 'Task opened on its own computer: equivalent sources fold' },
    default: { about: 'Same task opened remotely: equivalent sources also fold' },
    'remote-device-only': { about: 'Remote ChatInput without location choices passes only deviceId; target rails and rows still fold' },
    'remote-single': { about: 'A genuinely single-record target catalog stays single when remotely viewed' },
    'remote-current': { about: 'The duplicate the task uses stays listed and its equal steps aside: still one entry' },
    'remote-distinct': { about: 'Different verified account identities remain separate despite equal display names' },
    'remote-extra-model': { about: 'A source with additional models is not hidden' },
    'remote-other-computer': { about: 'Task on another computer: a third computer offering the same source is not listed again' },
    'remote-other-distinct': { about: 'Task on another computer: a third computer with a different account stays listed' },
  },
  async check(page, ui) {
    if (ui.case === 'draft-pending-local' || ui.case === 'draft-pending-remote') {
      const pill = page.locator('[data-repro-trigger]');
      const localLoading = await ui.t('newChat.modelSelector.trigger.loading');
      const remoteLoading = await ui.t('newChat.modelSelector.remoteLoading');
      const remote = ui.case === 'draft-pending-remote';
      const loading = pill.getByText(remote ? remoteLoading : localLoading, { exact: true });
      const spinner = pill.locator('.animate-spinner');
      const engine = pill.locator('[data-composer-engine-mark="codex"]');
      await loading.waitFor();
      await spinner.waitFor();
      assert.equal(await pill.getByText(remote ? localLoading : remoteLoading, { exact: true }).count(), 0);
      assert.equal(await pill.getByText('GPT-6-Astra', { exact: true }).count(), 0);
      assert.equal(await pill.getByText('Restored model', { exact: true }).count(), 0);
      assert.equal(await engine.count(), 0);
      assert.equal(await pill.getByRole('button').count(), 1);

      await page.evaluate(() => window.dispatchEvent(new Event('fixture:draft-model-restored')));
      await pill.getByText('Restored model', { exact: true }).waitFor();
      await engine.waitFor();
      assert.equal(await loading.count(), 0);
      assert.equal(await spinner.count(), 0);
      assert.equal(await pill.getByText('GPT-6-Astra', { exact: true }).count(), 0);
      assert.equal(await pill.getByRole('button').count(), 2);
      return;
    }
    if (ui.case === 'saved-draft-source-unavailable') {
      const trigger = page.locator('[data-repro-trigger] button').first();
      await trigger.getByText(/gpt-6-astra/i).waitFor();
      await trigger.click();
      await page.getByRole('option').filter({ hasText: 'Alternative model' }).waitFor();
      await ui.capture('available-alternative');
      return;
    }
    await page.locator('[data-repro-trigger] button').first().click();
    await page.getByRole('listbox').waitFor();
    const otherRails = await page.locator('[data-rail-item^="remote:"]').count();
    if (ui.case.startsWith('remote-other-'))
      assert.equal(otherRails, ui.case === 'remote-other-distinct' ? 1 : 0, `Observed other-computer rails: ${otherRails}`);
    const rails = page.locator('[data-rail-item^="provider:"]');
    const count = await rails.count();
    const separate = ['remote-distinct', 'remote-extra-model'].includes(ui.case);
    assert.equal(count, separate ? 2 : 1, `Observed provider rails: ${count}`);
    if (ui.case === 'remote-current') assert.equal(await rails.first().getAttribute('data-rail-item'), 'provider:openai-old');
    const rows = page.getByRole('option').filter({ hasText: 'GPT-6-Astra' });
    assert.equal(await rows.count(), separate ? 2 : 1, 'The visible model rows must match the source rail');
    assert.equal(await page.getByText('VIEWER ONLY MODEL', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'MBP ONLY', exact: true }).count(), 0);
    await ui.capture('provider-rails');
  },
};
