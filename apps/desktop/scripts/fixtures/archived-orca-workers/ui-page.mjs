import assert from 'node:assert/strict';

export default {
  name: 'archived-orca-workers',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 600 },
  real: 'Full CCAgentSidebarUpper, session store, project grouping, filters, task rows and resolveSessionRoute navigation',
  notCovered: 'Authentication, host SQLite, model execution, remote devices and the history content view use synthetic host boundaries; no user profile or team is created',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "issue16627-fixture" }, dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({id:"issue16627-fixture"}); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
  },
  cases: {
    default: { about: 'Retained archived root and subdirectory Workers stay visible and open without a Lead; active Workers remain in their team' },
  },
  async check(page, ui) {
    await page.locator('[data-session-id="i16627-normal-child"]').first().waitFor();
    await page.locator('[data-session-id="i16627-worker-child"]').first().waitFor();
    assert.equal(await page.locator('[data-session-id="i16627-live-worker"]').count(), 0);
    const workerRow = page.locator('[data-session-id="i16627-worker-child"]').first();
    const normalRow = page.locator('[data-session-id="i16627-normal-child"]').first();
    assert.equal(await workerRow.getByRole('button', { name: '取消归档', exact: true }).count(), 0);
    assert.equal(await normalRow.getByRole('button', { name: '取消归档', exact: true }).count(), 1);
    await ui.capture('retained-workers');
    await page.locator('[data-session-id="i16627-worker-child"]').first().click();
    await page.getByTestId('current-route').filter({ hasText: '/cc-agent/i16627-worker-child' }).waitFor();
    await ui.capture('worker-opened');
  },
};
