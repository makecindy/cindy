import assert from 'node:assert/strict';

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
    assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.getAttribute('data-auto-route'))),
      ['accounts:anthropic', 'computers:openai', 'accounts:acp-plugin:demo-engine:agy']);
    assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.tagName)), ['BUTTON', 'BUTTON', 'BUTTON']);
    const strategy = await ui.t(`modelGroups.strategy.${ui.case === 'order' ? 'order' : 'expiring'}.title`);
    const sizes = [await ui.t('modelGroups.auto.accounts', { count: 2 }), await ui.t('modelGroups.auto.computers', { count: 3 }), await ui.t('modelGroups.auto.accounts', { count: 2 })];
    const texts = await rows.evaluateAll((items) => items.map((item) => item.textContent));
    sizes.forEach((size, index) => assert.ok(texts[index].includes(`${size} · ${strategy}`), texts[index]));
    assert.equal(await page.locator('[role="combobox"], [data-auto-route-account], [data-row-drag-handle]').count(), 0);
    for (let index = 0; index < 3; index += 1) await rows.nth(index).click();
    assert.deepEqual(await page.evaluate(() => window.allocationFixture.calls), {
      commands: [], opened: ['anthropic', 'openai', 'acp-plugin:demo-engine:agy'],
    });
    await rows.nth(0).hover();
    await ui.capture('hover');
  },
};
