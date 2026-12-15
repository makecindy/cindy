import assert from 'node:assert/strict';

export default {
  name: 'model-groups-map-busy', entry: './fixture.tsx', viewport: { width: 960, height: 900 },
  real: 'Production ModelGroupsOverview: map layout and connectors on a busy setup',
  notCovered: 'Expanding routes from the live catalog, real quota reads; routes and sources are fixture data',
  stubs: {
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.overviewFixture.local;' },
    'src/renderer/hooks/usePluginEngines': { partial: 'export const usePluginEngines = () => window.overviewFixture.engines;' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.overviewFixture.groups;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.overviewFixture.remote[id] ?? window.overviewFixture.empty]));' },
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useSelectableDevices = () => window.overviewFixture.selectable;' },
    'src/renderer/features/provider-share/useProviderShareAgentDevices': { partial: 'export const useProviderShareAgentDevices = () => window.overviewFixture.shareName;' },
  },
  cases: {
    default: { about: 'As reported: every source with several accounts is on another computer, so the map stops at the source' },
    accounts: { about: 'The same setup when this computer also holds two OpenAI and two Anthropic accounts', data: { accounts: true } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('[data-model-group-node^="route:"]').first().waitFor();
    if (ui.case === 'accounts') await page.locator('[data-model-group-node^="account:"]').nth(3).waitFor();
    await page.waitForTimeout(600);
    const sources = page.locator('[data-model-group-node^="source:"]');
    assert.deepEqual(await sources.evaluateAll((items) => items
      .filter((item) => [...item.querySelectorAll('span.truncate')].some((line) => line.scrollWidth > line.clientWidth))
      .map((item) => item.textContent)), []);
    assert.equal(await sources.locator('[data-model-group-node-detail]').count() >= 6, true);
    const sameName = page.locator('[data-model-group-node^="route:"]', { hasText: 'Antigravity' }).locator('[data-model-group-node-detail]');
    const auto = await ui.t('modelGroups.sources.autoTag');
    assert.deepEqual((await sameName.allTextContents()).map((text) => text.includes(auto)).sort(), [false, true]);
    if (ui.case !== 'accounts') return;
    const accounts = page.locator('[data-testid="model-groups-map"] > [data-model-group-column="accounts"] [data-model-group-node]');
    assert.equal(await accounts.count(), 4);
    const marks = await accounts.evaluateAll((items) => items.map((item) => `${item.textContent.replace(/\d+%$/, '')}|${item.querySelector('svg, img')?.outerHTML.length ?? 0}`));
    assert.equal(new Set(marks).size, 4, marks.join(' '));
  },
};
