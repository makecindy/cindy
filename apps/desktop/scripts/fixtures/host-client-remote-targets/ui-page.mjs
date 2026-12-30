import assert from 'node:assert/strict';

export default {
  name: 'host-client-remote-targets', entry: './fixture.tsx', viewport: { width: 820, height: 640 },
  real: 'Production ModelSelector, UnifiedModelPanel, UnifiedModelRail, AddRemoteProjectDialog and the Host capability hook',
  notCovered: 'A real background service, the Host capability read, device links, share catalogs and actual task creation',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: false, availableModels: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra" }], effortLevels: [{ id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.hostTargetsFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = id => id ? { ...window.hostTargetsFixture.remote, providerOrder: window.hostTargetsFixture.remote.providers.map(p => p.id), unsupported: false, refetch: async () => {}, ownerGeneration: 1 } : window.hostTargetsFixture.local;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = keys => new Map(keys.map(key => [key, window.hostTargetsFixture.remote]));' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.hostTargetsFixture.groups;' },
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useControllableDevices = () => [];' },
  },
  cases: {
    default: { about: 'Background service mode: another computer and a computer group stay listed, greyed, with the reason' },
    standalone: { about: 'Standalone desktop: the same picker without any blocked source' },
    ssh: { about: 'Background service mode: the SSH host stays in the remote project dialog, greyed, with the reason' },
  },
  async check(page, ui) {
    if (ui.case === 'ssh') {
      const reason = await ui.t('hostClient.remoteTarget.ssh');
      const option = page.getByRole('option', { name: /build-box/ });
      await option.waitFor({ state: 'attached' });
      assert.notEqual(await option.getAttribute('disabled'), null);
      assert.match(await option.textContent() ?? '', new RegExp(reason));
      await ui.capture('ssh-dialog');
      return;
    }
    await page.locator('[data-fixture-trigger] button').first().click();
    await page.getByRole('listbox').waitFor();
    const remote = page.locator('[data-rail-item^="remote:studio:"]').first();
    await remote.waitFor();
    const blocked = ui.case === 'default';
    assert.equal(await remote.getAttribute('data-blocked'), blocked ? 'true' : null);
    await remote.click();
    const notice = page.locator('[data-remote-target-blocked]');
    if (blocked) {
      await notice.waitFor();
      assert.equal(await notice.textContent(), await ui.t('hostClient.remoteTarget.device'));
      const row = page.getByRole('option').filter({ hasText: 'Claude Opus 6' }).first();
      await row.waitFor();
      assert.equal(await row.getAttribute('aria-disabled'), 'true');
    } else {
      await page.getByRole('option').filter({ hasText: 'Claude Opus 6' }).first().waitFor();
      assert.equal(await notice.count(), 0);
    }
    await ui.capture('remote-device');
    const group = page.locator('[data-rail-item="provider:team-pool"]');
    await group.waitFor();
    assert.equal(await group.getAttribute('data-blocked'), blocked ? 'true' : null);
    await group.click();
    await ui.capture('computer-group');
  },
};
