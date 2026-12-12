import assert from 'node:assert/strict';

export default {
  name: 'archived-orca-workers',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 600 },
  real: 'Full CCAgentSidebarUpper, session store, project grouping, filters, and task rows',
  notCovered: 'Authentication, host SQLite, model execution, remote devices and the history content view use synthetic host boundaries; no user profile or team is created',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "issue16627-fixture" }, dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({id:"issue16627-fixture"}); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
  },
  cases: {
    default: { about: 'Archived and live Workers stay out of the sidebar project tree while ordinary archived tasks remain visible' },
  },
  async check(page, ui) {
    await page.locator('[data-session-id="i16627-normal-child"]').first().waitFor();
    assert.equal(await page.locator('[data-session-id="i16627-worker-root"]').count(), 0);
    assert.equal(await page.locator('[data-session-id="i16627-worker-child"]').count(), 0);
    assert.equal(await page.locator('[data-session-id="i16627-live-worker"]').count(), 0);
    const normalRow = page.locator('[data-session-id="i16627-normal-child"]').first();
    assert.equal(await normalRow.getByRole('button', { name: '取消归档', exact: true }).count(), 1);
    await ui.capture('workers-excluded-from-sidebar');
  },
};
