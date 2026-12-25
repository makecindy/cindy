import assert from 'node:assert/strict';
import base from '../provider-share-sources/ui-page.mjs';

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
    'src/renderer/components/settings/OtherModelSettings': 'export const OtherModelSettings = () => null;',
  },
  cases: {
    privacy: { about: 'Hide account information with recent choices expanded and a quota node hovered' },
    default: { about: 'Smart routing → a provider with two accounts → back; its row in the route list → set the strategy on its page → back to that row; a route detail → one of its sources → back to the same detail' },
  },
  async ready(page) {
    await page.locator('[data-testid="model-groups-map"] [data-model-group-node]').first().waitFor();
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const cell = (id) => page.locator(`[data-model-group-node="${id}"]`);
    const standalone = (name) => page.locator('[data-model-group-node^="route:standalone"]', { hasText: name });
    const back = page.getByTestId('provider-back-to-routing');
    const routingPane = page.getByTestId('provider-routing-pane');
    await standalone('Anthropic').waitFor();
    await standalone('Antigravity').waitFor();
    await ui.capture('routing');

    const privacy = page.getByTestId('routing-privacy');
    const recent = page.locator('[data-model-groups-recent-toggle]');
    const assertPrivate = async () => {
      const visible = await page.evaluate(() => [
        document.body.innerText,
        ...Array.from(document.querySelectorAll('[title],[aria-label],input'))
          .filter(item => item.getClientRects().length)
          .flatMap(item => [item.title, item.getAttribute('aria-label'), item.value]),
      ].join(' '));
      assert.doesNotMatch(visible, /@example|demo-operator|\/Users\/alex/);
    };
    await routingPane.getByText(/note-operator@example\.com/).first().waitFor();
    await recent.click();
    await page.getByText('demo-operator', { exact: false }).first().waitFor();
    await privacy.click();
    await page.getByTestId('provider-list-scroll').waitFor({ state: 'detached' });
    const accounts = page.locator('[data-model-group-node^="account:openai"]');
    const alias = await accounts.first().locator('span.truncate').first().innerText();
    assert.notEqual(alias, await accounts.nth(1).locator('span.truncate').first().innerText());
    const recentChoices = page.getByTestId('model-groups-recent');
    assert.ok((await recentChoices.innerText()).includes(alias));
    assert.equal(await recentChoices.getByText('OpenAI', { exact: true }).count(), 1);
    const mergedSource = page.locator('[data-model-group-node^="source:"]', { hasText: 'GPT-6-Sol · OpenAI' });
    await mergedSource.waitFor();
    await accounts.first().hover();
    await assertPrivate();
    assert.equal(await page.locator('[data-smart-routing-quota-tooltip]').count(), 0);
    assert.match(await routingPane.innerText(), /Antigravity/);
    await ui.capture('private-routing');
    if (ui.case === 'privacy') return;
    await cell('route:auto:openai').click();
    const preview = page.getByTestId('private-route');
    await preview.waitFor();
    assert.equal(await preview.locator('input,[role="combobox"],[aria-haspopup]').count(), 0);
    assert.ok((await preview.innerText()).includes(alias));
    assert.match(await preview.innerText(), /GPT-6-Sol/);
    await assertPrivate();
    await ui.capture('private-detail');
    const readsBeforeReturn = await page.evaluate(() => {
      const fixture = window.providerSourcesFixture;
      fixture.recordDecision();
      return fixture.calls.decisionReads;
    });
    await privacy.click();
    await page.getByTestId('model-groups-source-route').waitFor();
    await page.getByTestId('provider-list-scroll').waitFor();
    assert.match(await routingPane.innerText(), /work@example.com/);
    assert.deepEqual(await page.evaluate(() => window.providerSourcesFixture.calls.commands), []);
    await privacy.click();
    await preview.getByRole('button').click();
    await recentChoices.getByText('GPT-6-Luna', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.providerSourcesFixture.calls.decisionReads), readsBeforeReturn + 1);
    assert.equal(await recentChoices.getByText('OpenAI', { exact: true }).count(), 2);
    await assertPrivate();
    await privacy.click();
    await standalone('Anthropic').waitFor();
    assert.match(await routingPane.innerText(), /note-operator@example\.com/);
    await recent.click();

    await standalone('Anthropic').click();
    await back.waitFor();
    await page.getByTestId('subscription-account').first().waitFor();
    assert.equal(await page.getByTestId('subscription-accounts-summary').count(), 0);
    assert.equal(await page.getByTestId('subscription-account').count(), 2);
    assert.equal(await page.locator('[data-testid="subscription-account"] [data-row-drag-handle]').count(), 2);
    assert.equal(await routingPane.isVisible(), false);
    await ui.capture('provider');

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

    await back.click();
    await standalone('Anthropic').waitFor();
    assert.equal(await routingPane.isVisible(), true);
    assert.equal(await back.count(), 0);
    await page.waitForFunction(() => {
      const accounts = [...document.querySelectorAll('[data-model-group-node^="account:"]')]
        .filter((item) => item.getAttribute('data-model-group-node').startsWith('account:anthropic\u0000'));
      return accounts[0]?.textContent?.includes('side@example.com');
    });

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
    await control.getByRole('button', { name: await ui.t('modelGroups.auto.viewInRouting') }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-auto-route') === 'accounts:anthropic');
    await page.waitForFunction((title) => document.querySelector('[data-auto-route="accounts:anthropic"]')?.textContent?.includes(title),
      await ui.t('modelGroups.strategy.order.title'));
    await ui.capture('routing-after');

    await cell('route:auto:openai').click();
    const detail = page.getByTestId('model-groups-source-route');
    await detail.waitFor();
    await ui.capture('route-detail');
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
    await shown('gpt-5-mini').click();
    await waitSwitch('gpt-5-mini', 'false');
    assert.equal(await saved('gpt-5-mini'), null);
    assert.equal(await detail.locator('[data-source-route-model]').count(), 4);
    await detail.locator('[data-source-route-stopped-model="gpt-4-legacy"]').scrollIntoViewIfNeeded();
    await ui.capture('route-models');
    assert.equal(await detail.locator('[data-source-route-member]').count(), 3 + 1);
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
    await page.waitForFunction(() => document.querySelector('[data-listed-source="local:byok-1"]')?.className.includes('settings-menu-bg-selected'));
    await back.click();
    await detail.waitFor();
    assert.equal(await detail.isVisible(), true);

    await detail.locator('[data-provider-link="openai"]').first().click();
    await back.waitFor();
    await page.locator('[data-listed-source="local:xai"]').getByRole('button').last().click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="provider-back-to-routing"]'));
  },
};
