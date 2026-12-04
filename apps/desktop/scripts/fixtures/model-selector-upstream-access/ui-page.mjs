import assert from 'node:assert/strict';

// Browser-tier check of models whose enterprise supplier has not approved this member (BYOK directory v3
// `upstreamAccess`, 2026-11-30 request: "改到这里正确提示我，她能不能用就行"). The rows stay visible but locked
// with an apply badge; clicking one explains that only the member can apply and offers the apply link.
// Minimal failing input: the locked rows disappear, can be chosen for the draft, or open the payment dialog.
export default {
  name: 'model-selector-upstream-access', entry: './fixture.tsx', viewport: { width: 860, height: 660 },
  real: 'Production ModelSelector, rail, locked rows and the apply dialog',
  notCovered: 'Directory delivery from a v3 server, opening the external browser, mobile',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: true, availableModels: [], effortLevels: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.upstreamAccessFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = () => window.upstreamAccessFixture.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.upstreamAccessFixture.empty]));' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => ({});' },
  },
  cases: {
    default: { about: 'Supplier requires the member to apply; apply link present' },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('[data-upstream-trigger] button').first().click();
    await page.getByRole('listbox').waitFor();
    await page.locator('[data-rail-item="provider:byok-1"]').click();
    const row = page.getByRole('option').filter({ hasText: 'GPT-6-SOL' }).first();
    await row.waitFor();
    await ui.capture('locked-rows');
    await row.getByText('GPT-6-SOL', { exact: true }).click();
    await page.getByRole('alertdialog').or(page.getByRole('dialog')).first().waitFor();
    await ui.capture('apply-dialog');
    assert.deepEqual(await page.evaluate(() => window.upstreamAccessFixture.calls.unified), []);
  },
};
