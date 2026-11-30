import assert from 'node:assert/strict';

// Browser-tier check of the routing map in Settings → Model providers → Smart routing (2026-11-25 user
// feedback): routes that combine whole providers are drawn too, one cell per member provider instead of one
// per model they expand into, and the recent choices stay folded into the row under the map until asked for.
// No other fixture mounts the map; the unit test next to the component only covers quota on model sources.
// 2026-11-27 (dash): a third column with the accounts inside a local source, and providers in no route that have
// accounts of their own drawn with nothing on their left; failing input: accounts missing, drawn per model, or the
// standalone provider missing.
// 2026-11-28 (user decision): the same account being used by several routes, even through several computers, is
// normal and so are crossing lines — one account, and one provider on one computer, is one cell in the whole map,
// connected from everything that uses it (it used to be drawn once per part). A source that is not on this computer
// says where it is on a second line, and an automatically combined route says so next to its name.
// Minimal failing input: an account used by a route in each part is drawn twice; the computers and accounts sit inside
// one part instead of in columns shared by both; a whole-provider route is missing from the map or draws a cell per model; quota is
// read by resolving every expanded model; the latest task is not marked on the combined route; the recent
// list is open by default or the row under the map cannot open it.
export default {
  name: 'model-groups-overview', entry: './fixture.tsx', viewport: { width: 960, height: 760 },
  real: 'Production ModelGroupsSection, ModelSelector, and ModelGroupsOverview: map layout and connectors, quota per cell, the row that unfolds recent choices',
  notCovered: 'Expanding routes from the live catalog, the real quota reads and decision log in the main process',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ mode: "local", dataOwnerId: null, user: null });' },
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { availableModels: [], effortLevels: [], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = (_kind, deviceId) => { if (deviceId) window.overviewFixture.capabilityReads.push(deviceId); return state; };' },
    'src/renderer/hooks/useModelRouteDevices': { partial: 'export const useModelRouteDevices = () => ({ devices: window.overviewFixture.editDevices });' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = (id) => id ? window.overviewFixture.old : window.overviewFixture.empty;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.overviewFixture.local;' },
    'src/renderer/hooks/usePluginEngines': { partial: 'export const usePluginEngines = () => window.overviewFixture.engines;' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.overviewFixture.groups;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.overviewFixture.remote[id] ?? window.overviewFixture.empty]));' },
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useSelectableDevices = () => window.overviewFixture.selectable;' },
    'src/renderer/features/provider-share/useProviderShareAgentDevices': { partial: 'export const useProviderShareAgentDevices = () => window.overviewFixture.shareName;' },
  },
  cases: {
    default: { about: 'One route by model and two that combine whole providers; the latest task went through a combined one' },
    harness: { about: 'A model route picks a Harness through the Session model selector, then reopens the saved choice', data: { harness: true } },
    empty: { about: 'No task has used a route yet: the row under the map still opens, onto one plain sentence', data: { empty: true } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const nodes = async () => page.locator('[data-model-group-node]').evaluateAll((items) => items.map((item) => item.getAttribute('data-model-group-node')));
    const cell = (id) => page.locator(`[data-model-group-node="${id}"]`);
    if (ui.case === 'harness') {
      await cell('route:mine').click();
      const detail = page.getByTestId('model-group-route-detail');
      assert.deepEqual(await page.evaluate(() => window.overviewFixture.capabilityReads), []);
      const add = detail.getByRole('button', { name: new RegExp(await ui.t('modelGroups.settings.addSource')) });
      await add.click();
      const option = page.getByRole('option').filter({ hasText: 'GPT-6-Sol' });
      await option.first().click({ button: 'right' });
      const flyout = page.getByTestId('unified-model-config-flyout');
      await flyout.locator('[data-engine-capsule="pi"]').waitFor();
      await ui.capture('choose-harness');
      await flyout.locator('[data-engine-capsule="pi"]').click();
      // The route starts with three sources (one of them on a share); the one added here is the fourth.
      const candidate = detail.locator('[data-model-group-candidate="3"]');
      await candidate.getByText('OpenAI · Pi').waitFor();
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      await candidate.getByRole('button', { name: new RegExp(await ui.t('modelGroups.settings.editSource')) }).click();
      await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-Sol' }).first().click({ button: 'right' });
      assert.equal(await flyout.locator('[data-engine-capsule="pi"]').getAttribute('aria-pressed'), 'true');
      await flyout.locator('[data-engine-capsule="codex"]').click();
      await candidate.getByText('OpenAI · Codex').waitFor();
      const oldCandidate = detail.locator('[data-model-group-candidate="2"]');
      // Same provider and model IDs on both computers, with different display names.
      const remoteField = oldCandidate.locator('[data-model-field]');
      assert.match(await remoteField.getAttribute('aria-label'), /Shared Opus/);
      await remoteField.click();
      // A provider on an old host has no selectable models. The same panel
      // still lets the user edit this row in place and choose a local source.
      await page.locator('[data-rail-item="provider:openai"]').click();
      await page.getByRole('option').filter({ hasText: 'GPT-6-Luna' }).first().getByText('GPT-6-Luna', { exact: true }).click();
      await oldCandidate.getByText('OpenAI · Codex').waitFor();
      assert.equal(await detail.locator('[data-model-group-candidate]').count(), 4);
      return;
    }
    await cell('route:auto:anthropic').waitFor();
    // Layers behind a source get their own columns (2026-11-27 dash, user decision: one column per layer): a computer
    // group first fans out to its computers, then to the accounts on this computer; a source with only accounts goes
    // straight to them. They arrive after one read per pooled provider on this computer.
    await page.waitForFunction(() => document.querySelectorAll('[data-model-group-node^="account:"]').length === 6);
    const all = await nodes();
    // On the left the user's route, the two combined ones and, on the same level (2026-11-28 dash), the plugin engine
    // that is in no route but has accounts of its own. In the middle: the model sources of the user's own route, then
    // one cell per member provider (three local ones counting the group, two shares, and the plugin engine that lends
    // the Anthropic route its Claude Opus) and never one per expanded model.
    assert.deepEqual(all.filter((id) => id.startsWith('route:')).map((id) => id.split('\u0000')[0]),
      ['route:mine', 'route:auto:openai', 'route:auto:anthropic', 'route:standalone']);
    assert.equal(all.filter((id) => id.startsWith('source:')).length, 9);
    assert.equal(all.filter((id) => id.startsWith('source:provider')).length, 6);
    assert.equal(all.filter((id) => id.startsWith('computer:')).length, 2);
    // The two kinds of route are drawn in two labelled parts, never interleaved (2026-11-25 user feedback):
    // the user's own route with its model sources first, the combined ones with their member providers after.
    const parts = await page.locator('[data-testid="model-groups-map"] [data-model-group-kind]').evaluateAll((items) => items.map((item) => ({
      kind: item.getAttribute('data-model-group-kind'),
      cells: [...item.querySelectorAll('[data-model-group-node]')].map((cell) => cell.getAttribute('data-model-group-node').split('\u0000')[0]),
    })));
    assert.deepEqual(parts.map((part) => part.kind), ['model', 'provider']);
    assert.deepEqual(parts[0].cells.filter((id) => id.startsWith('route:')), ['route:mine']);
    assert.equal(parts[0].cells.some((id) => id.startsWith('source:provider')), false);
    assert.deepEqual(parts[1].cells.filter((id) => id.startsWith('route:')), ['route:auto:openai', 'route:auto:anthropic', 'route:standalone']);
    assert.equal(parts[1].cells.filter((id) => id.startsWith('source:')).every((id) => id.startsWith('source:provider')), true);
    // The computers and accounts are shared by both parts: OpenAI's two accounts, the Anthropic group's two computers
    // with this computer's two accounts, and the engine's two accounts are each drawn once, in one column of their own
    // outside the parts, although OpenAI and Anthropic are used by a route above and by a route below.
    assert.equal(parts.some((part) => part.cells.some((id) => id.startsWith('account:') || id.startsWith('computer:'))), false);
    assert.deepEqual(await page.locator('[data-testid="model-groups-map"] > [data-model-group-column]').evaluateAll((items) => items.map((item) =>
      `${item.getAttribute('data-model-group-column')}:${item.querySelectorAll('[data-model-group-node]').length}`)), ['computers:2', 'accounts:6']);
    // Two columns in each part: route and source.
    assert.equal(await page.locator('[data-model-group-kind="model"] > div').count(), 2);
    // An account used from both parts has a line from each: this computer's Anthropic accounts are reached from the
    // model source above and from the member below, through the one cell for Anthropic on this computer.
    // No connector is drawn twice (the cells' own icons are svg too: only the layer of lines is read).
    const connectors = page.locator('[data-testid="model-groups-map"] > div[aria-hidden] > svg > path');
    assert.equal(new Set(await connectors.evaluateAll((items) => items.map((item) => item.getAttribute('d')))).size, await connectors.count());
    // A source on another computer or shared by someone says where it is on its own line under the name; the engine that
    // only lends its same-named models says how many of them the route uses.
    assert.equal(await page.locator('[data-model-group-node^="source:provider"] [data-model-group-node-detail]').count(), 3);
    // An automatically combined route says so under its name, where it also says how many sources it combines; its name
    // stays whole on the first line. The user's own route has no second line.
    assert.match(await cell('route:auto:openai').locator('[data-model-group-node-detail]').textContent(), new RegExp(await ui.t('modelGroups.sources.autoTag')));
    assert.equal(await cell('route:auto:openai').locator('span.truncate').first().evaluate((item) => item.scrollWidth <= item.clientWidth), true);
    assert.equal(await cell('route:mine').locator('[data-model-group-node-detail]').count(), 0);
    // A combined route carries the brand mark of its first member; the user's own route keeps the route mark.
    assert.equal(await cell('route:auto:openai').locator('svg').count() > 0, true);
    // A combined provider says how many sources it combines, not how many models it covers (2026-11-29 user decision:
    // a model count made it read like a list of models). The wording follows the locale; the count does not.
    assert.match(await cell('route:auto:openai').locator('[data-model-group-node-detail]').textContent(), /2/);
    assert.match(await cell('route:auto:anthropic').locator('[data-model-group-node-detail]').textContent(), /4/);
    // CSS selectors cannot hold the NUL in these ids, so read the cells by attribute instead.
    const textOf = (id) => page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.textContent ?? null, id);
    const engine = 'acp-plugin:demo-engine:agy';
    const standaloneEngine = () => page.locator('[data-model-group-node^="route:standalone"]', { hasText: 'Antigravity' });
    assert.match(await textOf(`route:standalone\u0000${engine}`), /Antigravity/);
    // An account says who it is and what it has left: the tightest window (92% of the week used leaves 8%).
    assert.match(await textOf('account:openai\u0000b'), /lin@example\.com.*8%/);
    assert.match(await textOf(`account:${engine}\u0000default`), /kai@example\.com.*72%/);
    // Another brand's engine that also offers a model of this brand is one more source of the brand's route, for that
    // model only (2026-11-29 user decision), and stays drawn on its own as well. Its cell in the route counts only the
    // quota group of the models it lends (Claude and GPT: all left), not the engine's tightest group (Gemini: 72%).
    const lent = (await nodes()).find((id) => id.startsWith('source:provider\u0000same\u0000auto:anthropic'));
    assert.match(await textOf(lent), /Antigravity.*100%/);
    assert.match(await textOf(lent), /1/);
    // While that cell is hovered, the accounts behind it state what they have left for the models it lends, the same
    // numbers its card lists (2026-11-30 user feedback: the card said Claude's group, the lit accounts still said the
    // engine's tightest group). Away from it they are back to their own tightest window. Hovering the engine's own
    // cell, which stands for all of its models, changes nothing.
    const kai = `account:${engine}\u0000default`;
    await page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.setAttribute('data-lent-cell', ''), lent);
    await page.locator('[data-lent-cell]').hover();
    assert.match(await textOf(kai), /kai@example\.com.*100%/);
    await standaloneEngine().hover();
    assert.match(await textOf(kai), /kai@example\.com.*72%/);
    await page.mouse.move(4, 4);
    assert.match(await textOf(kai), /kai@example\.com.*72%/);
    // Every level states what is left of the subscription (2026-11-29 user decision, one rule for the whole app): an
    // account its tightest window, a cell with cells behind it the average of those. OpenAI's two accounts have 65% and
    // 8% left, so its own cell says 37%; this computer under Anthropic averages its two accounts (95% and 70%).
    assert.match(await textOf('source:provider\u0000\u0000openai'), /37%/);
    assert.match(await textOf('computer:anthropic\u0000local'), /83%/);
    // A route averages its sources: OpenAI (37%) and the key that reports 60%.
    assert.equal(await cell('route:auto:openai').locator('[data-model-group-node-left]').textContent(), '49%');
    // Colours follow the shared rule (30% or less is a warning, 10% or less critical), not one of the map's own.
    assert.match(await page.locator('[data-model-group-node^="account:"]', { hasText: 'lin@example.com' }).locator('[data-model-group-node-left]').getAttribute('class'), /quota-bar-crit/);
    // The group's computers: this computer leads to its accounts; the Mac mini's accounts cannot be read, so it ends there.
    assert.match(await textOf('computer:anthropic\u0000device:mini'), /Mac mini/);
    assert.match(await textOf('account:anthropic\u0000third'), /sub3@example\.com.*70%/);
    const edges = await page.evaluate(() => [...document.querySelectorAll('[data-testid="model-groups-map"] svg path')].length);
    assert.equal(edges > 0, true);
    // A paused account is still drawn, on a dashed line.
    assert.equal(await page.locator('[data-testid="model-groups-map"] svg path[stroke-dasharray]').count() >= 1, true);
    // Quota arrives for every member without accounts after resolving the user's route and one expansion per combined route.
    await page.waitForFunction(() => ['byok-1', 'share:11111111-1111-4111-8111-111111111111\u0000anthropic', 'share:22222222-2222-4222-8222-222222222222\u0000anthropic']
      .every((key) => {
        const id = key.includes('\u0000') ? `source:provider\u0000${key}` : `source:provider\u0000\u0000${key}`;
        const item = [...document.querySelectorAll('[data-model-group-node]')].find((node) => node.getAttribute('data-model-group-node') === id);
        return /\d+%/.test(item?.textContent ?? '');
      }));
    // One read per pooled provider on this computer, none for the shares.
    assert.deepEqual([...new Set(await page.evaluate(() => window.overviewFixture.calls.accountReads))].sort(), [engine, 'anthropic', 'openai'].sort());
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.resolved), ['mine', 'src:gpt-6-astra', 'src:claude-opus']);
    const toggle = page.locator('[data-model-groups-recent-toggle]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('[data-model-group-decision]').count(), 0);
    if (ui.case === 'empty') {
      assert.equal(await page.locator('[data-latest]').count(), 0);
      await ui.capture('folded');
      await toggle.click();
      await page.locator('[data-model-groups-recent-toggle][aria-expanded="true"]').waitFor();
      assert.equal(await page.locator('[data-model-group-decision]').count(), 0);
      await ui.capture('unfolded');
      return;
    }
    // The latest task is marked on the combined route it went through and on the member it landed on.
    assert.deepEqual(await page.locator('[data-latest]').evaluateAll((items) => items.map((item) => item.getAttribute('data-model-group-node')).sort()),
      ['route:auto:anthropic', 'source:provider\u0000share:11111111-1111-4111-8111-111111111111\u0000anthropic'].sort());
    await ui.capture('folded');
    // Hovering an account opens the shared QuotaHoverCard tip with its detailed subscription windows and reset times
    // (2026-11-28 dash: hover on a specific account shows detailed subscription balance via Tips).
    const accountCell = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'lin@example.com' });
    await accountCell.hover();
    // Radix Tooltip keeps a visually hidden accessible clone inside span[role="tooltip"]; inspect the visible card.
    // The card sits straight in the tip, or inside the frame of the one-window-per-row form.
    const VISIBLE_CARD = '[data-side] > [data-testid="quota-hover-card"], [data-side] > [data-model-group-tip-rows] > [data-testid="quota-hover-card"]';
    const tip = page.locator(VISIBLE_CARD);
    await tip.waitFor();
    assert.match(await tip.textContent(), /lin@example\.com/);
    assert.match(await tip.textContent(), /8%/);
    // The tip never covers what the hovered cell is connected to (2026-11-30 user feedback: it opened beside the cell,
    // right over the highlighted cells). Those are always in other columns, so it opens below or above its own cell.
    const coversRelated = () => page.evaluate((selector) => {
      const card = document.querySelector(selector).closest('[data-side]').getBoundingClientRect();
      const cells = [...document.querySelectorAll('[data-model-group-related]')];
      return cells.length < 2 || cells.some((cell) => {
        const box = cell.getBoundingClientRect();
        return box.left < card.right && box.right > card.left && box.top < card.bottom && box.bottom > card.top;
      });
    }, VISIBLE_CARD);
    assert.equal(await coversRelated(), false);
    await ui.capture('account-tip');
    // Moving off the account closes the tip immediately.
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
    // The other levels have a tip too. A cell with cells behind it lists each of them with what it has left, because
    // an average hides a member that has run out: the OpenAI provider cell names both accounts.
    await page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.setAttribute('data-tip-target', ''), 'source:provider\u0000\u0000openai');
    await page.locator('[data-tip-target]').hover();
    await tip.waitFor();
    assert.match(await tip.textContent(), /ada@example\.com/);
    assert.match(await tip.textContent(), /lin@example\.com/);
    assert.match(await tip.textContent(), /37%/);
    assert.equal(await coversRelated(), false);
    await ui.capture('provider-tip');
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
    // A route lists its sources.
    await cell('route:auto:openai').hover();
    await tip.waitFor();
    assert.match(await tip.textContent(), /OpenAI-Codex/);
    // Each member is listed with the same number its own cell shows (OpenAI: 37%), not an earlier reading.
    assert.match(await tip.textContent(), /37%/);
    assert.match(await tip.textContent(), /60%/);
    assert.equal(await coversRelated(), false);
    await ui.capture('route-tip');
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
    // A card with many windows (a route with four sources here; an account whose quota comes in several model groups)
    // would be too tall to sit above or below its cell, so it is written one window per row, as on the provider page.
    // (This bare page has no room left of the map, where the settings page has its provider list, so here the card of
    // a route cannot clear every source of it; the account below can, and must.)
    await cell('route:auto:anthropic').hover();
    await tip.waitFor();
    assert.equal(await page.locator('[data-side] > [data-model-group-tip-rows]').count(), 1);
    assert.match(await tip.textContent(), /Antigravity/);
    await ui.capture('route-tip-rows');
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
    await page.locator('[data-model-group-node^="account:"]', { hasText: 'kai@example.com' }).hover();
    await tip.waitFor();
    assert.equal(await page.locator('[data-side] > [data-model-group-tip-rows]').count(), 1);
    assert.match(await tip.textContent(), /Gemini Models/);
    assert.equal(await coversRelated(), false);
    await ui.capture('account-tip-rows');
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
    // A combined route opens its own page.
    await cell('route:auto:openai').click();
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened), ['source:auto:openai']);
    // A provider, its computers and its accounts open that provider's page in Model providers (2026-11-28 user
    // decision: accounts, sign-in, usage and account order are managed there); a source without a page cannot be opened.
    const click = (id) => page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.click(), id);
    await page.locator('[data-model-group-node^="account:"]').last().click();
    await click('source:provider\u0000\u0000byok-1');
    await click('source:provider\u0000share:11111111-1111-4111-8111-111111111111\u0000anthropic');
    await click('source:provider\u0000share:22222222-2222-4222-8222-222222222222\u0000anthropic');
    await click('computer:anthropic\u0000device:mini');
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened), [
      'source:auto:openai', `provider:local:${engine}`, 'provider:local:byok-1',
      'provider:share:11111111-1111-4111-8111-111111111111:anthropic', 'provider:local:anthropic',
    ]);
    // The row under the map unfolds the recent choices and folds them again.
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('[data-model-group-decision]').count(), 4);
    await ui.capture('unfolded');
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor({ state: 'detached' });
  },
};
