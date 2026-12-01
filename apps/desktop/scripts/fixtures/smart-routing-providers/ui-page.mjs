import assert from 'node:assert/strict';
import base from '../provider-share-sources/ui-page.mjs';

// Browser-tier check of the two-way trip between Settings → Model providers → Smart routing and a provider's own page
// (2026-11-28 user decision): a provider shown in Smart routing opens its page in Model providers, that page offers
// "back to Smart routing" and returns to where the user was, and a provider with several subscription accounts shows
// them open with a drag handle on each row.
// Rule: docs/product-rules/model-groups.md §3.5 "在设置里", docs/product-rules/subscription-account-pools.md
// "供应商页里的账号区".
// Gap: every other fixture mounts either the provider page or a part of Smart routing, never both with the real
// switch between them; the hook test next to useRoutingReturn only covers its state.
// Minimal failing input: the page switch is a transition (as in SettingsView), so `routing` turns off one render after
// the selection changes — the back button used to be cleared in that render and never showed.
export default {
  name: 'smart-routing-providers',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 900 },
  real: 'ProvidersSection with its Smart routing pane (ModelGroupsSection, the routing map, route list and route detail), provider detail with SubscriptionAccountsSection, the links between the two and the back button',
  notCovered: 'Real accounts, sign-in, quota reads, saving to the main process, other computers and shares; providers and accounts are fixture data',
  stubs: {
    ...base.stubs,
    'src/renderer/hooks/useProviders': 'export const useProviders = () => window.providerSourcesFixture.snapshot;',
    'src/renderer/hooks/useCodexAuth': 'export const useCodexAuth = () => ({ state: { kind: "authenticated", identity: "work@example.com", authSource: "oauth" }, recoveryCheck: "idle" }); export const isChatGptConnectionConnected = () => true;',
    'src/renderer/hooks/usePluginEngines': { partial: 'export const usePluginEngines = () => window.providerSourcesFixture.engines;' },
    // Subagent, auxiliary and buddy model settings sit below the routes on the same page and have their own fixtures.
    'src/renderer/components/settings/OtherModelSettings': 'export const OtherModelSettings = () => null;',
  },
  cases: {
    default: { about: 'Smart routing → a provider with two accounts → back; its row in the route list → set the strategy on its page → back to that row; a route detail → one of its sources → back to the same detail' },
  },
  async ready(page) {
    await page.locator('[data-testid="model-groups-map"] [data-model-group-node]').first().waitFor();
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const cell = (id) => page.locator(`[data-model-group-node="${id}"]`);
    // A provider standing on the first level of the map by itself (its id holds a NUL, which CSS selectors cannot).
    const standalone = (name) => page.locator('[data-model-group-node^="route:standalone"]', { hasText: name });
    const back = page.getByTestId('provider-back-to-routing');
    const routingPane = page.getByTestId('provider-routing-pane');
    // Accounts arrive after one read per provider: Anthropic and the plugin engine stand on the first level with the route.
    await standalone('Anthropic').waitFor();
    await standalone('Antigravity').waitFor();
    await ui.capture('routing');

    // 1. A provider on the map opens its own page, with the way back and its accounts open and sortable.
    await standalone('Anthropic').click();
    await back.waitFor();
    await page.getByTestId('subscription-account').first().waitFor();
    assert.equal(await page.getByTestId('subscription-accounts-summary').count(), 0);
    assert.equal(await page.getByTestId('subscription-account').count(), 2);
    assert.equal(await page.locator('[data-testid="subscription-account"] [data-row-drag-handle]').count(), 2);
    assert.equal(await routingPane.isVisible(), false);
    await ui.capture('provider');

    // 2. Dragging the second account above the first reorders it here, in the provider page.
    const rows = page.getByTestId('subscription-account');
    const from = await rows.nth(1).locator('[data-row-drag-handle]').boundingBox();
    const to = await rows.nth(0).boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 8, { steps: 4 });
    await page.mouse.move(from.x + from.width / 2, to.y + 6, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => window.providerSourcesFixture.calls.commands.some((command) => command.action === 'reorder'));
    assert.deepEqual(await page.evaluate(() => window.providerSourcesFixture.calls.commands.at(-1)),
      { action: 'reorder', providerId: 'anthropic', accountIds: ['an-second', 'default'] });

    // 3. Back returns to Smart routing; the map shows the new order.
    await back.click();
    await standalone('Anthropic').waitFor();
    assert.equal(await routingPane.isVisible(), true);
    assert.equal(await back.count(), 0);
    await page.waitForFunction(() => {
      const accounts = [...document.querySelectorAll('[data-model-group-node^="account:"]')]
        .filter((item) => item.getAttribute('data-model-group-node').startsWith('account:anthropic\u0000'));
      return accounts[0]?.textContent?.includes('side@example.com');
    });

    // 3b. In the list of routes below the map, a provider that is not inside a combined route has a row drawn like the
    // route rows (2026-11-28 user decision): the whole row opens its page, and how its accounts are picked is set there.
    const row = page.locator('[data-auto-route="accounts:anthropic"]');
    assert.equal(await row.evaluate((item) => item.tagName), 'BUTTON');
    assert.equal(await routingPane.locator('[data-auto-route] [role="combobox"]').count(), 0);
    await row.click();
    await back.waitFor();
    const control = page.getByTestId('route-strategy-control');
    await control.getByRole('combobox').click();
    await page.getByRole('option', { name: await ui.t('modelGroups.strategy.order.title'), exact: true }).click();
    await page.waitForFunction(() => window.providerSourcesFixture.calls.commands.some((command) => command.action === 'configure' && command.strategy === 'order'));
    await ui.capture('strategy');
    // "View in Smart routing" on that page lands on the provider's row, which now states the new strategy.
    await control.getByRole('button', { name: await ui.t('modelGroups.auto.viewInRouting') }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-auto-route') === 'accounts:anthropic');
    await page.waitForFunction((title) => document.querySelector('[data-auto-route="accounts:anthropic"]')?.textContent?.includes(title),
      await ui.t('modelGroups.strategy.order.title'));
    await ui.capture('routing-after');

    // 4. Inside a route's detail a source provider is a link too, and back returns to that same detail.
    await cell('route:auto:openai').click();
    const detail = page.getByTestId('model-groups-source-route');
    await detail.waitFor();
    await ui.capture('route-detail');
    // 4a. The route lists every model its members offer, each with a switch that only decides whether the model picker
    // lists it (2026-11-29 user decision). By default a switch follows the members' own display switches: a model no
    // member shows starts off here, says why, and can be turned on for this route. What the user sets differently from
    // that default is saved on this route only; setting it back drops the record. A model that is not shown leaves the
    // count and the test run while its row stays. Models the members disabled are another matter: listed apart, no switch.
    const shown = (id) => detail.locator(`[data-source-route-model="${id}"]`).getByRole('switch');
    const saved = (id) => page.evaluate((model) => window.providerSourcesFixture.config.autoModelShown?.['auto:openai']?.[model] ?? null, id);
    const waitSwitch = (id, state) => page.waitForFunction(([model, value]) =>
      document.querySelector(`[data-source-route-model="${model}"] [role="switch"]`)?.getAttribute('aria-checked') === value, [id, state]);
    assert.equal(await detail.locator('[data-source-route-model]').count(), 4);
    assert.equal(await shown('gpt-6-luna').getAttribute('aria-checked'), 'true');
    assert.equal(await shown('gpt-5-mini').getAttribute('aria-checked'), 'false');
    assert.equal(await detail.locator('[data-source-route-model][data-member-hidden]').count(), 1);
    assert.equal(await detail.locator('[data-source-route-stopped-model="gpt-4-legacy"] [role="switch"]').count(), 0);
    await shown('gpt-6-luna').click();
    await waitSwitch('gpt-6-luna', 'false');
    assert.equal(await saved('gpt-6-luna'), false);
    await shown('gpt-5-mini').click();
    await waitSwitch('gpt-5-mini', 'true');
    assert.equal(await saved('gpt-5-mini'), true);
    // Hiding the route collapses its controls; reopening restores the model preferences just saved above.
    const visibility = detail.getByRole('switch', { name: await ui.t('modelGroups.auto.show'), exact: true });
    await visibility.click();
    await detail.getByText(await ui.t('modelGroups.auto.hiddenHint')).waitFor();
    assert.equal(await detail.getByRole('switch').count(), 1);
    assert.equal(await detail.locator('[data-source-route-member]').count(), 0);
    assert.equal(await detail.getByRole('combobox').count(), 0);
    await ui.capture('route-hidden');
    await visibility.click();
    await waitSwitch('gpt-5-mini', 'true');
    assert.equal(await shown('gpt-6-luna').getAttribute('aria-checked'), 'false');
    // Back to what the members show: nothing is left on the route for it.
    await shown('gpt-5-mini').click();
    await waitSwitch('gpt-5-mini', 'false');
    assert.equal(await saved('gpt-5-mini'), null);
    assert.equal(await detail.locator('[data-source-route-model]').count(), 4);
    await detail.locator('[data-source-route-stopped-model="gpt-4-legacy"]').scrollIntoViewIfNeeded();
    await ui.capture('route-models');
    // 4b. The OpenAI provider's two accounts are sources of this route one by one. Its own page therefore no longer
    // offers a strategy or handles to reorder them (2026-11-29 user decision: a control that changes nothing for tasks
    // started through the route is not shown): one sentence names the route, with the way back into Smart routing.
    assert.equal(await detail.locator('[data-source-route-member]').count(), 3 + 1);
    // 4c. A plugin engine of another brand that offers some of the same models is one more source of this route, for
    // those models only (2026-11-29 user decision): its row names them and has the same switch as every other source.
    // Its own models stay its own, so it is still listed by itself (the standalone cell awaited at the top).
    const lent = detail.locator('[data-source-route-same-models="2"]');
    assert.match(await lent.innerText(), /Antigravity[\s\S]*GPT-6-Sol[\s\S]*GPT-6-Luna/);
    assert.equal(await lent.getByRole('switch').getAttribute('aria-checked'), 'true');
    await detail.locator('[data-provider-link="openai"]').first().click();
    await back.waitFor();
    const routed = page.locator('[data-testid="route-strategy-control"][data-routed]');
    await routed.waitFor();
    assert.equal(await routed.getByRole('combobox').count(), 0);
    assert.ok((await routed.innerText()).includes('OpenAI · work@example.com'));
    assert.equal(await page.getByTestId('subscription-account').count(), 2);
    assert.equal(await page.locator('[data-testid="subscription-account"] [data-row-drag-handle]').count(), 0);
    await ui.capture('provider-routed');
    await back.click();
    await detail.waitFor();
    await detail.locator('[data-provider-link="byok-1"]').click();
    await back.waitFor();
    // The provider it opened is the one selected in the list on the left.
    await page.waitForFunction(() => document.querySelector('[data-listed-source="local:byok-1"]')?.className.includes('settings-menu-bg-selected'));
    await back.click();
    await detail.waitFor();
    assert.equal(await detail.isVisible(), true);

    // 5. Once the user picks another provider in the list, it is no longer "the page opened from Smart routing".
    await detail.locator('[data-provider-link="openai"]').first().click();
    await back.waitFor();
    await page.locator('[data-listed-source="local:xai"]').getByRole('button').last().click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="provider-back-to-routing"]'));
  },
};
