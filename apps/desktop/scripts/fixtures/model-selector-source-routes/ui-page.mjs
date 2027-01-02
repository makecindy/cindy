import assert from 'node:assert/strict';

export default {
  name: 'model-selector-source-routes', entry: './fixture.tsx', viewport: { width: 860, height: 660 },
  real: 'Production ModelSelector, rail, rows and its selection callbacks',
  notCovered: 'Expanding routes from the live catalog, resolving the member when the task starts, sending',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: true, availableModels: [], effortLevels: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.sourceRoutesFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = (id) => (id && window.sourceRoutesFixture.remote[id]) || window.sourceRoutesFixture.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.sourceRoutesFixture.remote[id] ?? window.sourceRoutesFixture.empty]));' },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': { partial: 'export const readDeviceLinkDeviceList = () => window.sourceRoutesFixture.devices ?? null; export const useDeviceLinkDeviceList = () => window.sourceRoutesFixture.devices ?? [];' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => ({});' },
  },
  cases: {
    'draft-effort': {
      about: 'Pick a custom route with different source efforts. Its row, composer and slider show the configured default and follow a task override.',
      data: { customRoute: {
        id: 'writing', name: 'Writing', strategy: 'order', effort: 'high',
        candidates: [
          { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.5', effort: 'low' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', effort: 'medium' },
        ],
      } },
    },
    default: { about: 'Two providers of one brand: the merged provider sits in the routing cell, members keep their cells, a chosen row records member and route' },
    hidden: { about: 'The user hid the provider route: members are listed as before', data: { hidden: true } },
    shared: { about: 'Every member is a provider shared by someone else: choosing a model keeps the merged entry and the selection', data: { shared: true } },
    running: { about: 'A running task: the merged entry is listed, and choosing its model asks the route instead of switching to a member', data: { running: true } },
    plugin: { about: 'Merged plugin engine route in a running task: effort adjustment updates row & trigger without jumping back, and starring saves real member favorites', data: { pluginRoute: true } },
    'plugin-favorites': { about: 'Only the local member favorite appears above the merged plugin route, while both members keep their global favorites', data: { pluginRoute: true } },
    'remote-claude-version-notice': { about: 'Remote Claude Code models across different Cindy versions hide version mismatch on verified models and show it only on unverified rows without a panel banner', data: { remoteVersionNotice: true } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const trigger = page.locator('[data-source-routes-trigger] button').first();
    const rail = async () => page.locator('[data-rail-item]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-rail-item')));
    const calls = () => page.evaluate(() => window.sourceRoutesFixture.calls);
    const openMerged = async (id) => {
      await page.locator('[data-rail-item="model-groups"]').click();
      await page.locator(`[data-picker-sub-tab="${id}"]`).click();
    };
    await trigger.click();
    await page.getByRole('listbox').waitFor();
    if (ui.case === 'draft-effort') {
      await page.locator('[data-rail-item="model-groups"]').click();
      const row = page.locator('[data-model-group="route:writing"]');
      const high = await ui.t('effortLevels.high');
      assert.ok((await row.innerText()).includes(high));
      await row.click();
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      const shortcut = page.locator('[data-composer-effort-trigger]');
      assert.ok((await shortcut.innerText()).includes(high));
      await shortcut.click();
      const defaultValue = page.locator('[data-effort-quick-value="high"]');
      assert.ok((await defaultValue.innerText()).includes(await ui.t('modelGroups.picker.routeDefault')));
      assert.ok(await defaultValue.getByText(high, { exact: true }).evaluate(node => node.scrollWidth <= node.clientWidth + 1),
        'the configured effort is fully visible beside the route default label');
      await ui.capture('route-default-effort');
      const reset = page.locator('[data-effort-quick-reset]');
      await page.locator('[data-effort-thumb]').click();
      await reset.waitFor();
      await reset.click();
      await reset.waitFor({ state: 'hidden' });
      await page.getByRole('slider').press('ArrowLeft');
      await page.locator('[data-effort-quick-value="medium"]').waitFor();
      await page.keyboard.press('Escape');
      await trigger.click();
      const rowEffort = row.locator('[data-model-group-row-effort]');
      assert.equal((await rowEffort.innerText()).trim(), await ui.t('effortLevels.medium'));
      await rowEffort.click();
      await reset.click();
      await defaultValue.waitFor();
      assert.equal((await rowEffort.innerText()).trim(), high);
      return;
    }
    if (ui.case === 'remote-claude-version-notice') {
      await openMerged('sroute:auto:anthropic');
      const opus = page.getByRole('option').filter({ hasText: 'Opus 5.6' }).first();
      const sonnet = page.getByRole('option').filter({ hasText: 'Sonnet 5.6' }).first();
      const preview = page.getByRole('option').filter({ hasText: 'Preview X' }).first();
      await preview.waitFor();
      await ui.capture('smart-route-rows');
      const versionText = await ui.t('chat.errorBanner.remoteModelVersions', { host: '0.1.212', supplier: '0.1.216' });
      const unverifiedText = await ui.t('newChat.modelSelector.unified.windowUnverified');
      if (ui.role === 'after') {
        assert.equal((await opus.innerText()).includes(versionText), false);
        assert.equal((await sonnet.innerText()).includes(versionText), false);
        assert.equal((await preview.innerText()).includes(unverifiedText), true);
        assert.equal((await preview.innerText()).includes(versionText), true);
      }
      await page.locator('[data-rail-item="remote:supplier-mac:anthropic"]').click();
      await preview.waitFor();
      await ui.capture('remote-device-tab');
      if (ui.role === 'after') {
        assert.equal(await page.locator('[data-model-window-warning]').count(), 0);
        assert.equal((await opus.innerText()).includes(versionText), false);
        assert.equal((await sonnet.innerText()).includes(versionText), false);
        assert.equal((await preview.innerText()).includes(unverifiedText), true);
        assert.equal((await preview.innerText()).includes(versionText), true);
      }
      return;
    }
    if (ui.case === 'hidden') {
      assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
      await ui.capture('members-listed');
      return;
    }
    if (ui.case === 'plugin-favorites') {
      const provider = 'acp-plugin:agy:agy';
      const favorites = page.locator('[data-plugin-engine-favorite]');
      const starMember = async (railKey) => {
        await page.locator(`[data-rail-item="plugin-engine:${railKey}"]`).click();
        const row = page.locator(`[data-plugin-engine-model="${provider}#gemini-4-neon"]`);
        await row.hover();
        await row.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.addFavorite') }).click();
      };
      await starMember(`mac-studio:${provider}`);
      await openMerged(':all');
      assert.equal(await favorites.count(), 0);
      await ui.capture('remote-only');
      await starMember(provider);
      await openMerged(':all');
      assert.equal(await favorites.count(), 1);
      await ui.capture('local-and-remote');
      await favorites.click();
      assert.equal((await calls()).picked.at(-1)?.route.id, 'src:agy:gemini-4-neon');
      await trigger.click();
      await page.locator('[data-rail-item="all"]').click();
      await page.locator('[data-picker-sub-tab=":favorites"]').click();
      assert.equal(await favorites.count(), 2);
      await ui.capture('global-favorites');
      return;
    }
    if (ui.case === 'plugin') {
      await openMerged('sroute:auto:antigravity');
      assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:antigravity"] [data-route-source-mark]').count(), 1);
      const neonRow = page.locator('[data-plugin-engine="sroute:auto:antigravity"] [data-plugin-engine-model="sroute:auto:antigravity#gemini-4-neon"]');
      await neonRow.waitFor();
      assert.equal(await neonRow.locator('[data-route-source-mark]').count(), 1);
      await neonRow.hover();
      await neonRow.locator('button[aria-label*="收藏"]').click();
      const favRow = page.locator('[data-plugin-engine-favorite]').first();
      await favRow.waitFor();
      assert.equal(await favRow.locator('[data-route-source-mark]').count(), 1);
      const storedFavs = await page.evaluate(() => {
        const parsed = JSON.parse(localStorage.getItem('xdt:modelFavorites:v1') ?? '{}');
        return Array.isArray(parsed) ? parsed : (parsed.items ?? []);
      });
      assert.equal(storedFavs.length, 1);
      assert.equal(storedFavs[0].providerId, 'acp-plugin:agy:agy');
      await neonRow.locator('[data-row-customize]').click();
      const flyout = page.locator('[data-plugin-engine-config]');
      await flyout.waitFor();
      assert.equal(await flyout.locator('button[aria-label*="收藏"]').count(), 1);
      const slider = flyout.getByRole('slider');
      await slider.focus();
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => window.sourceRoutesFixture.calls.picked.length === 1);
      const done = await calls();
      assert.deepEqual(done.picked[0], { route: { type: 'route', id: 'src:agy:gemini-4-neon' }, context: { effort: 'xhigh', taskEffort: true } });
      await neonRow.locator('[data-plugin-engine-effort="xhigh"]').waitFor();
      assert.equal(await neonRow.getAttribute('aria-selected'), 'true');
      assert.match(await trigger.innerText(), /Gemini 4 Neon/);
      assert.equal(await trigger.locator('[data-route-source-mark]').count(), 1);
      await ui.capture('plugin-route-flyout');
      return;
    }
    if (ui.case === 'running') {
      assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
      await openMerged('sroute:auto:openai');
      assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] [data-route-source-mark]').count(), 1);
      await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
      await page.waitForFunction(() => window.sourceRoutesFixture.calls.picked.length === 1);
      const done = await calls();
      assert.deepEqual(done.unified, []);
      assert.deepEqual(done.picked[0].route, { type: 'route', id: 'src:luna' });
      assert.equal(typeof done.picked[0].context, 'object');
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      assert.match(await trigger.innerText(), /GPT-6-LUNA/);
      assert.equal(await trigger.locator('[data-route-source-mark]').count(), 1);
      const title = await trigger.getAttribute('title');
      assert.match(title, /GPT-5\.5/);
      assert.match(title, /GPT-6-LUNA/);
      assert.equal(await trigger.getAttribute('aria-label'), title);
      await ui.capture('running-merged-entry');
      return;
    }
    if (ui.case === 'shared') {
      assert.equal((await rail()).some(key => key.includes('sroute:')), false);
      await openMerged('sroute:auto:anthropic');
      const shared = page.getByRole('option');
      await shared.filter({ hasText: 'CLAUDE-SONNET' }).first().getByText('CLAUDE-SONNET', { exact: true }).click();
      await page.waitForFunction(() => window.sourceRoutesFixture.calls.attached.length === 1);
      const chosen = await calls();
      assert.deepEqual(chosen.unified, [{ providerId: 'anthropic', modelId: 'claude-sonnet', effort: chosen.unified[0].effort,
        agentDeviceId: 'share:11111111-1111-4111-8111-111111111111' }]);
      assert.deepEqual(chosen.attached, [{ type: 'route', id: 'src:sonnet' }]);
      assert.deepEqual(chosen.attachedInSameClick, [true]);
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      await trigger.click();
      await page.getByRole('listbox').waitFor();
      await openMerged('sroute:auto:anthropic');
      await page.getByRole('option', { selected: true }).filter({ hasText: 'CLAUDE-SONNET' }).waitFor();
      await ui.capture('shared-chosen-row');
      await page.locator('[data-rail-item="provider:xd"]').click();
      await page.getByRole('option').filter({ hasText: 'GPT-5.5' }).first().waitFor();
      return;
    }
    assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
    await page.locator('[data-rail-item="model-groups"]').click();
    assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] svg').count() > 0, true);
    assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] [data-route-source-mark]').count(), 1);
    await ui.capture('routing-cell');
    await page.locator('[data-picker-sub-tab="sroute:auto:openai"]').click();
    const mergedPill = page.locator('[data-picker-sub-tab="sroute:auto:openai"]');
    assert.equal((await mergedPill.textContent())?.trim(), 'OpenAI');
    assert.match((await mergedPill.getAttribute('aria-label')) ?? '', /OpenAI · .*2/);
    assert.equal(await mergedPill.locator('[data-route-source-mark]').count(), 1);
    const rows = page.getByRole('option');
    await rows.filter({ hasText: 'GPT-6-LUNA' }).first().waitFor();
    assert.equal(await rows.filter({ hasText: 'GPT-6-LUNA' }).count(), 1);
    assert.equal(await rows.filter({ hasText: 'GPT-6-LUNA' }).first().locator('[data-route-source-mark]').count(), 1);
    await ui.capture('merged-entry');
    await rows.filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.attached.length === 1);
    const first = await calls();
    assert.deepEqual(first.unified, [{ providerId: 'openai', modelId: 'gpt-6-luna', effort: first.unified[0].effort }]);
    assert.deepEqual(first.attached, [{ type: 'route', id: 'src:luna' }]);
    await page.waitForFunction(() => document.querySelector('[data-source-routes-trigger] button')?.textContent?.includes('GPT-6-LUNA'));
    assert.equal(await trigger.locator('[data-route-source-mark]').count(), 1);
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    await trigger.click();
    await page.getByRole('listbox').waitFor();
    await openMerged('sroute:auto:openai');
    await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-LUNA' }).waitFor();
    await ui.capture('chosen-row');
    await page.locator('[data-rail-item="provider:openai"]').click();
    assert.equal(await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().locator('[data-route-source-mark]').count(), 0);
    await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.unified.length === 2);
    const member = await calls();
    assert.equal(member.unified[1].providerId, 'openai');
    assert.equal(member.attached.length, 1);
    assert.equal(member.cleared, 1);
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    assert.equal(await trigger.locator('[data-route-source-mark]').count(), 0);
    await trigger.click();
    await page.getByRole('listbox').waitFor();
    await page.locator('[data-rail-item="provider:openai"]').click();
    await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-LUNA' }).waitFor();
    await ui.capture('member-only');
    await openMerged('sroute:auto:openai');
    assert.equal(await page.getByRole('option', { selected: true }).count(), 0);
    await page.locator('[data-rail-item="provider:xd"]').click();
    await page.getByRole('option').filter({ hasText: 'GPT-5.5' }).first().getByText('GPT-5.5', { exact: true }).click();
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.unified.length === 3);
    const second = await calls();
    assert.equal(second.unified[2].providerId, 'xd');
    assert.equal(second.attached.length, 1);
    assert.equal(second.cleared, 1);
  },
};
