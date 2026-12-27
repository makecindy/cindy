import assert from 'node:assert/strict';

export default {
  name: 'sidebar-section-collapse',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 640 },
  real: 'Full CCAgentSidebarUpper, MainListScopeHeader section toggle, persisted main list section collapse, session rows and project grouping',
  notCovered: 'Authentication, host SQLite, model execution, remote devices use synthetic host boundaries; the deep-link navigation host is simulated by firing requestProjectFocus directly',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "sectioncollapse-fixture" }, dataOwnerId: "sectioncollapse-fixture", dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({id:"sectioncollapse-fixture"}); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
  },
  cases: {
    'default': { about: 'Expanded by default: the section toggle sits in the scope header and the task rows render' },
    'collapsed': { about: 'Persisted collapsed: the whole task section hides while the header toggle stays and offers expand' },
    'locate-reveal': { about: 'A deep-link locate transiently re-expands a collapsed section without touching the stored preference' },
  },
  async check(page, ui) {
    const toggle = page.getByRole('button', { name: /收起任务列表|展开任务列表|Collapse session list|Expand session list/ });
    await page.locator('[data-session-id="slc-ordinary-task"]').first().waitFor({ state: 'attached', timeout: 10000 }).catch(() => {});
    const rowsVisible = await page.locator('[data-session-id="slc-ordinary-task"]').first().isVisible().catch(() => false);
    if (ui.case === 'collapsed') {
      assert.equal(rowsVisible, false, 'collapsed case must hide ordinary task rows');
      await ui.capture('collapsed-whole-section');
      return;
    }
    if (ui.case === 'locate-reveal') {
      await page.waitForTimeout(400);
      const revealed = await page.locator('[data-session-id="slc-ordinary-task"]').first().isVisible().catch(() => false);
      assert.equal(revealed, true, 'locate reveal must show the target row in the collapsed section');
      const stored = await page.evaluate(() => localStorage.getItem('cc-agent.sidebar.mainListSectionCollapsed'));
      assert.equal(stored, 'true', 'locate reveal must not overwrite the stored collapsed preference');
      await ui.capture('locate-reveal-transient');
      return;
    }
    assert.equal(rowsVisible, true, 'default case must render ordinary task rows');
    assert.ok(await toggle.count() >= 1, 'section toggle must be present in the scope header');
    await ui.capture('expanded-with-section-toggle');
  },
};
