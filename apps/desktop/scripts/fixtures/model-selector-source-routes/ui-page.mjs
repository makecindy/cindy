import assert from 'node:assert/strict';

// Browser-tier check of how a provider route appears and behaves in the new-task model picker
// (2026-11-30 user decision, replacing 2026-11-24 "members are not listed"): the merged provider lives in the
// routing cell behind a second-level menu, its members keep their own rail cells, and choosing a model under the
// merged provider keeps a real member's model in the draft while recording the route that decides the member;
// choosing the same model in a member's own cell is that member only. No other fixture mounts the picker with
// provider routes.
// Minimal failing input: the merged provider still takes a rail cell or a member is hidden; choosing a row hands the
// draft the merged entry's made-up provider id; a row chosen in a member's cell still records the route.
// Case `shared` (2026-11-25 user report: choosing a model under the merged entry made the panel jump and
// lose the selection): every member is shared by someone else, so the draft's Agent location is a share.
// Minimal failing input: the route is recorded a beat after the model, the reopened panel shows no selected
// row under the merged entry, or the task computer's other providers lose their rows.
export default {
  name: 'model-selector-source-routes', entry: './fixture.tsx', viewport: { width: 860, height: 660 },
  real: 'Production ModelSelector, rail, rows and its selection callbacks',
  notCovered: 'Expanding routes from the live catalog, resolving the member when the task starts, sending',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: true, availableModels: [], effortLevels: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.sourceRoutesFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = () => window.sourceRoutesFixture.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.sourceRoutesFixture.remote[id] ?? window.sourceRoutesFixture.empty]));' },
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
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const trigger = page.locator('[data-source-routes-trigger] button').first();
    const rail = async () => page.locator('[data-rail-item]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-rail-item')));
    const calls = () => page.evaluate(() => window.sourceRoutesFixture.calls);
    // The merged provider is a second-level entry of the routing cell, not a rail cell of its own.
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
    if (ui.case === 'hidden') {
      assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
      await ui.capture('members-listed');
      return;
    }
    if (ui.case === 'plugin') {
      await openMerged('sroute:auto:antigravity');
      assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:antigravity"] [data-route-source-mark]').count(), 1);
      const neonRow = page.locator('[data-plugin-engine="sroute:auto:antigravity"] [data-plugin-engine-model="sroute:auto:antigravity#gemini-4-neon"]');
      await neonRow.waitFor();
      assert.equal(await neonRow.locator('[data-route-source-mark]').count(), 1);
      await neonRow.hover();
      // Favorite star is visible on the merged plugin engine row and saves a real member (never sroute:).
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
      // Open config flyout and drag effort from high to xhigh; row updates immediately and trigger shows Gemini 4 Neon.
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
      // 2026-11-26 user report: a running task's picker listed the members separately and could not use the merged entry.
      // Minimal failing input: members listed again; the click switches to a member first (unified call) before the route.
      assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
      await openMerged('sroute:auto:openai');
      assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] [data-route-source-mark]').count(), 1);
      await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
      await page.waitForFunction(() => window.sourceRoutesFixture.calls.picked.length === 1);
      const done = await calls();
      assert.deepEqual(done.unified, []);
      assert.deepEqual(done.picked[0].route, { type: 'route', id: 'src:luna' });
      assert.equal(typeof done.picked[0].context, 'object');
      // #14535: host acceptance changes the pending binding only; the current model stays GPT-5.5.
      // The actual trigger must already name the selected model, without dispatching a model change.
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
      // The two shares are merged into one provider in the routing cell; it takes no rail cell of its own.
      assert.equal((await rail()).some(key => key.includes('sroute:')), false);
      await openMerged('sroute:auto:anthropic');
      const shared = page.getByRole('option');
      await shared.filter({ hasText: 'CLAUDE-SONNET' }).first().getByText('CLAUDE-SONNET', { exact: true }).click();
      await page.waitForFunction(() => window.sourceRoutesFixture.calls.attached.length === 1);
      const chosen = await calls();
      // The draft gets the first share's model together with where it runs, and the route in the same click:
      // recorded a beat later, the panel first jumps to that share's own list and then back.
      assert.deepEqual(chosen.unified, [{ providerId: 'anthropic', modelId: 'claude-sonnet', effort: chosen.unified[0].effort,
        agentDeviceId: 'share:11111111-1111-4111-8111-111111111111' }]);
      assert.deepEqual(chosen.attached, [{ type: 'route', id: 'src:sonnet' }]);
      assert.deepEqual(chosen.attachedInSameClick, [true]);
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      await trigger.click();
      await page.getByRole('listbox').waitFor();
      // Reopened: the chosen row is the selected one under the merged entry, not under a share and not nowhere.
      await openMerged('sroute:auto:anthropic');
      await page.getByRole('option', { selected: true }).filter({ hasText: 'CLAUDE-SONNET' }).waitFor();
      await ui.capture('shared-chosen-row');
      // The task computer's own providers keep their rows although the draft's Agent now runs on a share.
      await page.locator('[data-rail-item="provider:xd"]').click();
      await page.getByRole('option').filter({ hasText: 'GPT-5.5' }).first().waitFor();
      return;
    }
    // The members keep their own rail cells; the merged provider takes none and sits in the routing cell.
    assert.deepEqual((await rail()).filter(key => key.startsWith('provider:')), ['provider:xd', 'provider:openai', 'provider:byok-1']);
    await page.locator('[data-rail-item="model-groups"]').click();
    // Its second-level entry keeps the brand mark of its first member with the smart-routing badge instead of falling back to a letter.
    assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] svg').count() > 0, true);
    assert.equal(await page.locator('[data-picker-sub-tab="sroute:auto:openai"] [data-route-source-mark]').count(), 1);
    await ui.capture('routing-cell');
    await page.locator('[data-picker-sub-tab="sroute:auto:openai"]').click();
    // Selected pill shows only the short route name ("OpenAI"), keeping the full source-count heading in aria-label/Tip.
    const mergedPill = page.locator('[data-picker-sub-tab="sroute:auto:openai"]');
    assert.equal((await mergedPill.textContent())?.trim(), 'OpenAI');
    assert.match((await mergedPill.getAttribute('aria-label')) ?? '', /OpenAI · .*2/);
    assert.equal(await mergedPill.locator('[data-route-source-mark]').count(), 1);
    const rows = page.getByRole('option');
    await rows.filter({ hasText: 'GPT-6-LUNA' }).first().waitFor();
    assert.equal(await rows.filter({ hasText: 'GPT-6-LUNA' }).count(), 1);
    assert.equal(await rows.filter({ hasText: 'GPT-6-LUNA' }).first().locator('[data-route-source-mark]').count(), 1);
    await ui.capture('merged-entry');
    // Click the name, not the row centre: the favourite and customise buttons sit right after a short name.
    await rows.filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
    // The draft is handed a real member's model, never the merged entry's own id, then the route.
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.attached.length === 1);
    const first = await calls();
    assert.deepEqual(first.unified, [{ providerId: 'openai', modelId: 'gpt-6-luna', effort: first.unified[0].effort }]);
    assert.deepEqual(first.attached, [{ type: 'route', id: 'src:luna' }]);
    // The trigger reads as the chosen model with the smart-routing mark, and reopening shows that row selected under the merged entry.
    await page.waitForFunction(() => document.querySelector('[data-source-routes-trigger] button')?.textContent?.includes('GPT-6-LUNA'));
    assert.equal(await trigger.locator('[data-route-source-mark]').count(), 1);
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    await trigger.click();
    await page.getByRole('listbox').waitFor();
    await openMerged('sroute:auto:openai');
    await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-LUNA' }).waitFor();
    await ui.capture('chosen-row');
    // The same model in the member's own cell is that member only: the draft gets the member and no route.
    await page.locator('[data-rail-item="provider:openai"]').click();
    assert.equal(await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().locator('[data-route-source-mark]').count(), 0);
    await page.getByRole('option').filter({ hasText: 'GPT-6-LUNA' }).first().getByText('GPT-6-LUNA', { exact: true }).click();
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.unified.length === 2);
    const member = await calls();
    assert.equal(member.unified[1].providerId, 'openai');
    assert.equal(member.attached.length, 1);
    assert.equal(member.cleared, 1);
    // Reopened: that row is the selected one in the member's own cell (no smart-routing mark on trigger or row), and the merged provider shows none selected.
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    assert.equal(await trigger.locator('[data-route-source-mark]').count(), 0);
    await trigger.click();
    await page.getByRole('listbox').waitFor();
    await page.locator('[data-rail-item="provider:openai"]').click();
    await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-LUNA' }).waitFor();
    await ui.capture('member-only');
    await openMerged('sroute:auto:openai');
    assert.equal(await page.getByRole('option', { selected: true }).count(), 0);
    // Choosing an ordinary model afterwards goes back to a plain selection: nothing new is attached.
    await page.locator('[data-rail-item="provider:xd"]').click();
    await page.getByRole('option').filter({ hasText: 'GPT-5.5' }).first().getByText('GPT-5.5', { exact: true }).click();
    await page.waitForFunction(() => window.sourceRoutesFixture.calls.unified.length === 3);
    const second = await calls();
    assert.equal(second.unified[2].providerId, 'xd');
    assert.equal(second.attached.length, 1);
    // The route was dropped once, when the member's own row was chosen; this plain choice had none to drop.
    assert.equal(second.cleared, 1);
  },
};
