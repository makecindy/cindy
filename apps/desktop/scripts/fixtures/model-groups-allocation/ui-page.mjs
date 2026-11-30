import assert from 'node:assert/strict';

// Browser-tier check of the rows under Settings → Model providers → Smart routing → Routes for one provider that is
// not inside a combined route but has several accounts or computers of its own.
// 2026-11-28 user decision: these rows are drawn like the route rows next to them (icon, name, one line of status,
// chevron; the whole row is clickable) and open the provider's page in Model providers, where how its accounts or
// computers are picked and their order are set. They no longer carry a strategy menu or list the accounts.
// Rule: docs/product-rules/model-groups.md §3.5 "在设置里" — what the map draws has a row here.
// Gap: the unit test next to the component covers one mixed OpenAI group; nothing mounted the pool-managed provider
// whose logins are not all verified, the plugin engine, or the three kinds side by side.
// Minimal failing input: any of the three has no row; a row is not a button or does not open its provider; a strategy
// menu, an account list or a drag handle is back on this page.
export default {
  name: 'model-groups-allocation', entry: './fixture.tsx', viewport: { width: 860, height: 360 },
  real: 'Production ProviderAllocationRows: one navigation row per local provider that has several accounts or a computer group, plugin engines included; the row states the size and the current strategy and opens the provider page',
  notCovered: 'The real account pool in the main process and quota reads; the provider page the rows open (see smart-routing-providers); setting the strategy and the order there (see subscription-accounts and provider-group-status)',
  stubs: {
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.allocationFixture.local;' },
    'src/renderer/hooks/usePluginEngines': { partial: 'export const usePluginEngines = () => window.allocationFixture.engines;' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.allocationFixture.groups;' },
  },
  cases: {
    default: { about: 'A provider with two accounts, one grouped across three computers and a plugin engine with two accounts, all picked automatically' },
    order: { about: 'The same three picking by order: each row says so', data: { strategy: 'order' } },
  },
  async check(page, ui) {
    await page.waitForFunction(() => document.querySelectorAll('[data-auto-route]').length === 3);
    const rows = page.locator('[data-auto-route]');
    // The built-in provider (not every login verified), the computer group and the plugin engine each have their row.
    assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.getAttribute('data-auto-route'))),
      ['accounts:anthropic', 'computers:openai', 'accounts:acp-plugin:demo-engine:agy']);
    // Each row is one button and says how many accounts or computers and how they are picked now.
    assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.tagName)), ['BUTTON', 'BUTTON', 'BUTTON']);
    const strategy = await ui.t(`modelGroups.strategy.${ui.case === 'order' ? 'order' : 'expiring'}.title`);
    const sizes = [await ui.t('modelGroups.auto.accounts', { count: 2 }), await ui.t('modelGroups.auto.computers', { count: 3 }), await ui.t('modelGroups.auto.accounts', { count: 2 })];
    const texts = await rows.evaluateAll((items) => items.map((item) => item.textContent));
    sizes.forEach((size, index) => assert.ok(texts[index].includes(`${size} · ${strategy}`), texts[index]));
    // Nothing is set on this page: no strategy menu, no account list, no drag handle.
    assert.equal(await page.locator('[role="combobox"], [data-auto-route-account], [data-row-drag-handle]').count(), 0);
    // Clicking a row opens that provider's page (2026-11-28 user decision), plugin engines too, and changes nothing.
    for (let index = 0; index < 3; index += 1) await rows.nth(index).click();
    assert.deepEqual(await page.evaluate(() => window.allocationFixture.calls), {
      commands: [], opened: ['anthropic', 'openai', 'acp-plugin:demo-engine:agy'],
    });
    await rows.nth(0).hover();
    await ui.capture('hover');
  },
};
