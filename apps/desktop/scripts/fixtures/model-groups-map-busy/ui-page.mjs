import assert from 'node:assert/strict';

// Design check of the routing map on a busy setup reported from the field (2026-11-28): four combined routes over
// eight sources, most of them on other computers or shared by other people, two routes with the same name.
// 2026-11-28 user decision after looking at it: shared cells and crossing lines are normal (one account is one cell
// however many routes use it), so the map is not regrouped into a tree; what had to be fixed is what made it hard to
// read. Rule: docs/product-rules/model-groups.md §3.5 "在设置里".
// Gap: the other map fixture has short names and no two routes with one name.
// Minimal failing input: a source on another computer loses its computer's name to truncation ("OpenAI · chrisz@… ·
// MBP-…"), so two sources read the same; the automatically combined "Antigravity" and the user's own "Antigravity"
// look identical; two providers signed in with the same e-mail show two account cells that cannot be told apart.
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
    // No source loses part of its name: where it runs is on a second line under the name.
    const sources = page.locator('[data-model-group-node^="source:"]');
    assert.deepEqual(await sources.evaluateAll((items) => items
      .filter((item) => [...item.querySelectorAll('span.truncate')].some((line) => line.scrollWidth > line.clientWidth))
      .map((item) => item.textContent)), []);
    assert.equal(await sources.locator('[data-model-group-node-detail]').count() >= 6, true);
    // The two routes called Antigravity differ on their second line: only the automatically combined one says so.
    const sameName = page.locator('[data-model-group-node^="route:"]', { hasText: 'Antigravity' }).locator('[data-model-group-node-detail]');
    const auto = await ui.t('modelGroups.sources.autoTag');
    assert.deepEqual((await sameName.allTextContents()).map((text) => text.includes(auto)).sort(), [false, true]);
    if (ui.case !== 'accounts') return;
    // The accounts sit in one column shared by both parts, each with its provider's mark: the same e-mail under
    // OpenAI and under Anthropic is two cells with two different marks.
    const accounts = page.locator('[data-testid="model-groups-map"] > [data-model-group-column="accounts"] [data-model-group-node]');
    assert.equal(await accounts.count(), 4);
    const marks = await accounts.evaluateAll((items) => items.map((item) => `${item.textContent.replace(/\d+%$/, '')}|${item.querySelector('svg, img')?.outerHTML.length ?? 0}`));
    assert.equal(new Set(marks).size, 4, marks.join(' '));
  },
};
