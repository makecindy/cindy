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
// read by resolving every expanded model; the recent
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
    'exhausted-openai': { about: 'OpenAI subscription with an exhausted generic quota window', data: { sourceStatus: true, exhausted: true, codex: true }, viewport: { width: 1024, height: 1080 } },
    exhausted: { about: 'Combined subscription route with a spent weekly window and a ready account', data: { sourceStatus: true, exhausted: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-billing': { about: 'Billing hold on a local key with no pool membership', data: { sourceStatus: true, standalone: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-custom': { about: 'Standalone billing hold in a weighted custom route', data: { sourceStatus: true, standalone: true, customBilling: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-connection': { about: 'The same key on its provider details page', data: { sourceStatus: true, standalone: true, connectionDetail: true }, viewport: { width: 1024, height: 1080 } },
    'custom-billing': { about: 'A billing reason leaves all three weighted route model fields at their usual width', data: { sourceStatus: true, customBilling: true }, viewport: { width: 1024, height: 1080 } },
    billing: { about: 'Connected API key on billing hold for both Codex and Pi, alongside a disabled share', data: { sourceStatus: true }, viewport: { width: 1024, height: 1080 } },
    default: { about: 'One route by model and two that combine whole providers' },
    'command-quota': { about: 'Readable and unavailable subscription balances beside a metered API key', data: { commandQuota: true }, viewport: { width: 1180, height: 760 } },
    'quota-history': { about: '#14738: current local OpenAI balance with only a historical remote reading', data: { quotaHistory: true } },
    harness: { about: 'A model route picks a Harness through the Session model selector, then reopens the saved choice', data: { harness: true } },
    empty: { about: 'No task has used a route yet: the row under the map still opens, onto one plain sentence', data: { empty: true } },
    'merged-source': { about: 'A route by model takes a model of a combined provider as one source: the map, the source row and the picker', data: { mergedSource: true }, viewport: { width: 1100, height: 860 } },
    'merged-source-busy': { about: 'Three routes by model with five sources that refer to combined providers: how crowded the map gets', data: { mergedSource: true, busy: true }, viewport: { width: 1100, height: 980 } },
    mixed: { about: 'The picker rail and the task usage indicator state the same mixed balance as the map, and point out only quota about to reset unused', data: { mixed: true } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (ui.data.connectionDetail) {
      const panel = page.getByTestId('openai-account-group');
      const billing = await ui.t('openAiAccountGroup.billingPaused');
      await panel.getByRole('status').filter({ hasText: billing }).first().waitFor();
      assert.equal(await panel.getByRole('status').filter({ hasText: billing }).count(), 2);
      await ui.capture('connection-detail');
      return;
    }
    if (ui.data.exhausted) {
      const spent = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'week@example.com' });
      await spent.waitFor();
      assert.match(await spent.getAttribute('aria-label'), /\d{2}:\d{2}/);
      assert.equal(await spent.locator(':scope > span').last().evaluate(el => getComputedStyle(el).opacity), '0.6');
      await ui.capture('subscription-map');
      await page.locator(ui.data.codex ? '[data-model-group-node="route:auto:openai"]' : '[data-model-group-node="route:auto:demo-claude"]').click();
      const row = page.locator('[data-source-route-member="0"]');
      await row.getByText(/\d{2}:\d{2}/).waitFor();
      assert.equal(await row.locator(':scope > span').first().evaluate(el => getComputedStyle(el).opacity), '0.6');
      assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'true');
      await ui.capture('subscription-detail');
      return;
    }
    if (ui.data.customBilling) {
      await page.locator('[data-model-group-node="route:custom-billing"]').click();
      const detail = page.getByTestId('model-group-route-detail');
      const row = detail.locator('[data-model-group-candidate="0"]');
      const widths = await detail.locator('[data-model-group-candidate] [data-model-field]').evaluateAll(fields =>
        fields.map(field => field.getBoundingClientRect().width));
      if (ui.role === 'before') {
        console.info('Baseline custom route', JSON.stringify({ widths, rowHeight: (await row.boundingBox()).height }));
        await ui.capture('availability-detail');
        return;
      }
      const reason = row.getByText(await ui.t('modelGroups.settings.billingRecovery'), { exact: true });
      await reason.waitFor();
      const layout = await reason.evaluate(el => {
        const hint = el.parentElement.parentElement;
        const row = el.closest('[data-model-group-candidate]');
        const range = document.createRange();
        range.selectNodeContents(el);
        return {
          hint: hint.textContent,
          reasonLines: range.getClientRects().length,
          hintHeight: hint.getBoundingClientRect().height,
          lineHeight: parseFloat(getComputedStyle(hint).lineHeight),
          overflow: hint.scrollWidth - hint.clientWidth,
          rowHeight: row.getBoundingClientRect().height,
          readyHeight: document.querySelector('[data-model-group-candidate="1"]').getBoundingClientRect().height,
        };
      });
      console.info('Custom route source layout', JSON.stringify({ widths, ...layout }));
      assert.equal(layout.hint, `Demo API Key · Codex · ${await ui.t('modelGroups.settings.billingRecovery')}`);
      assert.ok(layout.overflow <= 1, 'the source hint must fit horizontally');
      if (ui.viewport.width === 1024 && ui.locale === 'zh-CN') {
        assert.ok(layout.hintHeight <= layout.lineHeight + 1, 'a typical reason fits on the existing hint line');
        assert.equal(layout.rowHeight, layout.readyHeight);
      }
      if (ui.viewport.width === 1024 && ui.locale === 'en') assert.ok(layout.reasonLines > 1, 'the full English reason wraps');
      await ui.capture('availability-detail');
      assert.equal(widths.length, 3);
      assert.ok(widths.every(width => width >= 200 && width === widths[0]), 'a source reason must not squeeze its model field');
      return;
    }
    if (ui.case === 'billing' || ui.case === 'standalone-billing') {
      const key = page.locator('[data-model-group-node^="source:"]').filter({ hasText: 'Demo API Key' });
      const billing = await ui.t('modelGroups.settings.billingRecovery');
      const off = await ui.t('modelGroups.why.off');
      if (ui.data.standalone && ui.role === 'before') {
        await key.waitFor();
        assert.equal(await key.locator(':scope > span').last().evaluate(el => getComputedStyle(el).opacity), '1');
        await ui.capture('availability-map');
        await page.locator('[data-model-group-node="route:auto:openai"]').click();
        const row = page.locator('[data-source-route-provider="demo-key"]');
        await row.waitFor();
        assert.equal(await row.getByText(billing, { exact: true }).count(), 0);
        await ui.capture('availability-detail');
        return;
      }
      await page.getByRole('button', { name: new RegExp(billing) }).first().waitFor();
      const keyLabel = await key.getAttribute('aria-label');
      assert.equal(await key.locator(':scope > span').last().evaluate(el => getComputedStyle(el).opacity), '0.6');
      const root = page.locator('[data-model-group-node="route:auto:openai"]');
      const reads = () => page.evaluate(() => window.overviewFixture.calls.resolved.length);
      assert.equal(await reads(), 1);
      assert.doesNotMatch(await page.locator('main').innerText(), /NaN%/);
      const members = page.locator('[data-model-group-node^="source:provider"]');
      const lines = await members.evaluateAll(nodes => nodes.map(node => {
        const rect = node.getBoundingClientRect();
        const paths = node.closest('[data-testid="model-groups-map"]').querySelectorAll('svg > path[d^="M"]');
        const incoming = Array.from(paths).find(path => {
          const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM());
          return Math.abs(end.x - rect.left) < 2 && Math.abs(end.y - rect.top - rect.height / 2) < 2;
        });
        return { label: node.getAttribute('aria-label'), dash: incoming?.getAttribute('stroke-dasharray'),
          opacity: getComputedStyle(node.lastElementChild).opacity };
      }));
      assert.equal(lines.length, 4);
      for (const line of lines) {
        const inactive = line.label.endsWith(billing) || line.label.endsWith(off);
        assert.equal(line.dash, inactive ? '3 3' : null, line.label);
        assert.equal(line.opacity, inactive ? '0.6' : '1', line.label);
      }
      assert.equal(lines.filter(line => line.label.endsWith(off)).length, 1);
      assert.ok(keyLabel.endsWith(billing));
      await ui.capture('availability-map');
      await root.click();
      const row = page.locator('[data-source-route-provider="demo-key"]');
      assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'true');
      assert.equal(await row.getByRole('switch').isEnabled(), true);
      assert.equal(await row.locator(':scope > span').first().evaluate(el => getComputedStyle(el).opacity), '0.6');
      const closed = page.locator('[data-source-route-member="3"]');
      assert.equal(await closed.getByRole('switch').getAttribute('aria-checked'), 'false');
      assert.equal(await closed.getByText(off, { exact: true }).count(), 0);
      assert.equal(await closed.locator(':scope > span').nth(1).evaluate(el => getComputedStyle(el).opacity), '0.6');
      assert.equal(await row.getByRole('textbox').isEditable(), true);
      const reasonText = await row.getByText(billing, { exact: true }).evaluate(el => {
        const style = getComputedStyle(el);
        const layers = [];
        let opacity = 1;
        for (let current = el; current; current = current.parentElement) {
          const ancestor = getComputedStyle(current);
          layers.unshift(ancestor.backgroundColor);
          opacity *= Number(ancestor.opacity);
        }
        // Let Chromium composite the theme's translucent ink and card fills in sRGB.
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
        const rgb = () => Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        paint('white');
        layers.forEach(paint);
        const background = rgb();
        ctx.globalAlpha = opacity;
        paint(style.color);
        return { color: style.color, fontSize: style.fontSize, opacity, background, ink: rgb() };
      });
      const luminance = rgb => rgb.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const [low, high] = [reasonText.ink, reasonText.background].map(luminance).sort((a, b) => a - b);
      const contrast = (high + 0.05) / (low + 0.05);
      console.info('Route reason contrast', JSON.stringify({ ...reasonText, contrast }));
      assert.equal(reasonText.opacity, 1);
      assert.ok(contrast >= 4.5, '12px reasons must be readable on the settings card');
      await ui.capture('availability-detail');
      await page.getByTestId('model-groups-source-route').getByRole('button').first().click();
      await root.waitFor();
      assert.equal(await reads(), 1);
      return;
    }
    if (ui.data.commandQuota) {
      const sources = page.locator('[data-model-group-node^="source:"]');
      const ready = sources.filter({ hasText: 'Command Code' }).filter({ hasText: '48%' });
      await ready.waitFor();
      const pending = sources.filter({ hasText: 'Command Code 2' });
      const tip = page.locator('[data-side] [data-testid="quota-hover-card"]:visible');
      const payg = await ui.t('modelGroups.overview.balance.paygNote');
      await sources.filter({ hasText: 'Kimi Coding' }).filter({ hasText: '70%' }).waitFor();
      for (const source of [pending, sources.filter({ hasText: 'Bailian Token Plan' })]) {
        await source.hover();
        await tip.filter({ hasText: await ui.t('modelGroups.overview.balance.unreadable') }).first().waitFor();
      }
      await sources.filter({ hasText: 'API' }).hover();
      await tip.filter({ hasText: payg }).first().waitFor();
      await ready.hover();
      await ui.capture('command-code-quota');
      return;
    }
    if (ui.case === 'quota-history') {
      await page.waitForFunction(() => document.querySelector('[data-model-group-node="route:quota"] [data-model-group-node-left]')?.textContent === '80%');
      assert.equal(await page.locator('[data-model-group-node^="source:"]').count(), 2);
      assert.equal(await page.locator('[data-model-group-node^="source:"] [data-model-group-node-left]').allTextContents().then((texts) => texts.includes('20%')), false);
      await ui.capture('current-quota');
      return;
    }
    if (ui.case === 'merged-source-busy') {
      await page.locator('[data-model-group-node="route:code"]').waitFor();
      await page.waitForFunction(() => document.querySelectorAll('[data-model-group-node^="account:"]').length === 10);
      const sonnetRef = page.locator('[data-model-group-node^="source:"]').filter({ hasText: 'Sonnet' }).first();
      const opusRef = page.locator('[data-model-group-node^="source:"]').filter({ hasText: 'Opus' }).first();
      const agyMember = page.locator('[data-model-group-node^="source:provider"]').filter({ hasText: 'Antigravity' }).first();
      const agyAccount = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'kai@example.com' }).first();
      // Antigravity only lends Claude Opus, not Claude Sonnet: Sonnet shows 3 sources while Opus shows 4.
      assert.match(await sonnetRef.locator('[data-model-group-node-detail]').textContent(), /3/);
      assert.match(await opusRef.locator('[data-model-group-node-detail]').textContent(), /4/);
      await ui.capture('map');
      await page.locator('[data-model-group-node="route:code"]').hover();
      assert.equal(await sonnetRef.getAttribute('data-model-group-related'), '');
      assert.equal(await agyMember.getAttribute('data-model-group-related'), null, 'hovering route with Sonnet must not highlight Antigravity');
      assert.equal(await agyAccount.getAttribute('data-model-group-related'), null, 'hovering route with Sonnet must not highlight Antigravity accounts');
      await ui.capture('hover-route');
      await page.locator('[data-model-group-node="route:auto:anthropic"]').hover();
      assert.equal(await agyMember.getAttribute('data-model-group-related'), '');
      await ui.capture('hover-merged');
      await sonnetRef.hover();
      assert.equal(await agyMember.getAttribute('data-model-group-related'), null, 'hovering Sonnet reference must not highlight Antigravity');
      assert.equal(await agyAccount.getAttribute('data-model-group-related'), null, 'hovering Sonnet reference must not highlight Antigravity accounts');
      await ui.capture('hover-reference');
      // Reverse hover: hovering Antigravity highlights Opus reference and routes using Opus, but never Sonnet or route:code.
      await agyMember.hover();
      assert.equal(await opusRef.getAttribute('data-model-group-related'), '');
      assert.equal(await sonnetRef.getAttribute('data-model-group-related'), null);
      assert.equal(await page.locator('[data-model-group-node="route:code"]').getAttribute('data-model-group-related'), null);
      await page.locator('[data-model-group-node="route:code"]').click();
      // Real Settings → Model providers → Smart routing right pane is ~700px wide (748px minus p-6).
      // Both TierSelect and sourceEffort Select use width="xs" (120px) so a regular candidate row with
      // ModelSelector stays on one line; when a narrower window does force a wrap, trailing stays right-aligned.
      await page.setViewportSize({ width: 748, height: 980 });
      const editableRow = page.locator('[data-model-group-candidate="2"]');
      await editableRow.waitFor();
      const singleLine = await page.locator('[data-model-group-candidate]').evaluateAll((rows) => rows.map((row) => {
        const titleBlock = row.children[1]?.getBoundingClientRect();
        const tier = row.querySelector('[data-model-group-candidate-tier] [role="combobox"]')?.getBoundingClientRect();
        const effort = row.querySelector('[data-model-group-candidate-effort] [role="combobox"]')?.getBoundingClientRect();
        const toggle = row.querySelector('[role="switch"]')?.getBoundingClientRect();
        return { titleBlock, tier, effort, toggle };
      }));
      assert.equal(singleLine.length, 3);
      for (const [index, row] of singleLine.entries()) {
        assert.ok(row.titleBlock && row.tier && row.effort && row.toggle, `candidate row ${index} controls should render`);
        assert.ok(Math.abs(row.tier.width - row.effort.width) <= 1, `row ${index}: tier and effort selects should share width="xs"`);
        assert.ok(row.tier.left >= row.titleBlock.right - 1 && row.tier.top < row.titleBlock.bottom, `row ${index}: tier select should share one line with title at ~700px card width`);
        assert.ok(Math.abs(row.effort.top - row.tier.top) <= 2, `row ${index}: effort select should share the same line as tier select`);
        assert.ok(Math.abs((row.toggle.top + row.toggle.height / 2) - (row.tier.top + row.tier.height / 2)) <= 4, `row ${index}: switch should stay vertically aligned on the same line`);
      }
      await ui.capture('route-detail-700px');
      await page.setViewportSize({ width: 620, height: 980 });
      const wrapped = await editableRow.evaluate((row) => {
        const rowRect = row.getBoundingClientRect();
        const field = row.querySelector('[data-model-field]')?.getBoundingClientRect();
        const toggle = row.querySelector('[role="switch"]')?.getBoundingClientRect();
        const padRight = parseFloat(getComputedStyle(row).paddingRight);
        return { rowRight: rowRect.right - padRight, fieldBottom: field?.bottom ?? 0, toggleTop: toggle?.top ?? 0, toggleRight: toggle?.right ?? 0 };
      });
      assert.ok(wrapped.toggleTop >= wrapped.fieldBottom - 2, 'narrow viewport should still wrap trailing below the 200px model field');
      assert.ok(Math.abs(wrapped.rowRight - wrapped.toggleRight) <= 4, 'wrapped trailing controls should stay right-aligned');
      await ui.capture('route-detail-narrow-wrap');
      await page.setViewportSize({ width: 1100, height: 980 });
      const mergedTier = page.locator('[data-model-group-candidate-merged] [data-model-group-candidate-tier]').first().getByRole('combobox');
      const primary = await ui.t('modelGroups.settings.tierOptions.primary');
      await mergedTier.getByText(primary, { exact: true }).waitFor();
      await mergedTier.click();
      const options = page.getByRole('listbox').getByRole('option');
      assert.deepEqual(await options.allTextContents(), [
        primary,
        await ui.t('modelGroups.settings.tierOptions.secondary'),
        await ui.t('modelGroups.settings.tierOptions.fallback'),
      ]);
      await ui.capture('merged-tier-options');
      return;
    }
    if (ui.case === 'merged-source') {
      // 2026-12-01 user decision: a model of a combined provider is one source of a route by model. Demo stage: the map,
      // the source row and the picker; choosing a member at dispatch is not built yet.
      const reference = page.locator('[data-model-group-node^="source:"]').filter({ hasText: 'Anthropic' }).first();
      await reference.waitFor();
      // The cell that refers to the combined provider states that provider's number, and so does the source row below.
      const leftOf = async (locator) => Number((await locator.textContent()).replace(/\D/g, ''));
      const mapLeft = await leftOf(page.locator('[data-model-group-node="route:auto:anthropic"] [data-model-group-node-left]'));
      assert.equal(await leftOf(reference.locator('[data-model-group-node-left]')), mapLeft);
      await ui.capture('map');
      await reference.hover();
      await ui.capture('map-hover');
      await page.locator('[data-model-group-node="route:mine"]').click();
      await page.locator('[data-model-group-candidate-merged]').first().waitFor();
      const rowBalance = page.locator('[data-model-group-candidate-merged]').first().locator('[data-model-group-candidate-balance]');
      await rowBalance.waitFor();
      assert.equal(await leftOf(rowBalance), mapLeft, 'the source row states the same mixed balance as the map');
      await ui.capture('route-detail');
      const detail = page.getByTestId('model-group-route-detail');
      await detail.getByRole('button', { name: new RegExp(await ui.t('modelGroups.settings.addSource')) }).click();
      await page.getByRole('listbox').waitFor();
      await ui.capture('picker');
      await page.locator('[data-rail-item="model-groups"]').click();
      await page.locator('[data-picker-sub-tab="sroute:auto:openai"]').click();
      await ui.capture('picker-merged');
      await page.getByRole('option').filter({ hasText: 'GPT-6-Astra' }).first().getByText('GPT-6-Astra', { exact: true }).click();
      await detail.locator('[data-model-group-candidate-merged]').nth(1).waitFor();
      assert.equal(await detail.locator('[data-model-group-candidate-merged]').count(), 2);
      // The plain OpenAI-Codex source is a member of the combined OpenAI provider just added: its row says it is counted once.
      await detail.locator('[data-model-group-candidate="1"]').getByText(await ui.t('modelGroups.settings.coveredByMerged', { name: 'OpenAI' })).waitFor();
      await ui.capture('added');
      return;
    }
    if (ui.case === 'mixed') {
      // 2026-11-30 user decision: wherever the choice is a route (or a provider with several accounts) the number is the
      // mix of its members, the same one the map states; a member running low is the route's business and gets no mark.
      const mapLeft = async (id) => Number((await page.locator(`[data-model-group-node="${id}"] [data-model-group-node-left]`).first().textContent()).replace(/\D/g, ''));
      const railLeft = async (key) => Number(await page.locator(`[data-rail-item="${key}"] [data-mixed-remaining]`).getAttribute('data-mixed-remaining'));
      await page.locator('[data-rail-item="provider:sroute:auto:openai"] [data-mixed-remaining]').waitFor();
      await page.locator('[data-task-indicator="src:gpt-6-astra"] [data-testid="task-usage-mixed"]').waitFor();
      for (const [route, rail] of [['route:auto:openai', 'provider:sroute:auto:openai'], ['route:auto:anthropic', 'provider:sroute:auto:anthropic']]) {
        assert.equal(await railLeft(rail), await mapLeft(route), `the rail states the map's number for ${route}`);
      }
      const indicator = (id) => page.locator(`[data-task-indicator="${id}"]`);
      const indicatorLeft = async (id) => Number(await indicator(id).locator('[data-testid="task-usage-mixed"]').getAttribute('data-mixed-remaining'));
      assert.equal(await indicatorLeft('src:gpt-6-astra'), await mapLeft('route:auto:openai'), 'a task on a model of the OpenAI route states the route\'s mix');
      assert.equal(await indicatorLeft('mine'), await mapLeft('route:mine'), 'a task on a route by model states that route\'s mix');
      // ada's weekly quota resets in five hours with most of it unused: the one thing still pointed out, on every surface
      // that uses her account, and nowhere else. lin being nearly out (8% left) raises no mark of its own.
      assert.equal(await page.locator('[data-rail-item="provider:sroute:auto:openai"] [data-pool-reset-soon]').count(), 1);
      assert.equal(await page.locator('[data-rail-item="provider:sroute:auto:anthropic"] [data-pool-reset-soon]').count(), 0);
      assert.equal(await page.locator('[data-rail-item] [data-quota-warning]').count(), 0, 'no low or exhausted mark on a mixed cell');
      assert.equal(await indicator('src:gpt-6-astra').getByTestId('task-usage-expiring').count(), 1);
      assert.equal(await indicator('mine').getByTestId('task-usage-expiring').count(), 1);
      assert.match(await indicator('src:gpt-6-astra').getByTestId('quota-expiring').textContent(), /ada@example\.com/);
      await page.locator('[data-mixed-elsewhere]').scrollIntoViewIfNeeded();
      await ui.capture('mixed-elsewhere');
      await page.locator('[data-rail-item="provider:sroute:auto:openai"]').hover();
      // The tooltip is in the page twice: the one on screen and its copy for screen readers.
      const tip = page.locator('[data-mixed-balance]').first();
      await tip.waitFor();
      assert.match(await tip.getByTestId('quota-expiring').textContent(), /ada@example\.com/);
      await ui.capture('mixed-rail-tip');
      return;
    }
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
    // Three columns: route, source, account (2026-11-30 user decision, replacing the computer column of 2026-11-27:
    // another computer is already drawn as a source when a route names it, so a second column for computers drew the
    // same thing a second way). The accounts of every computer of a group hang straight off the source; one that is not
    // on this computer says where it is. They arrive after one read per pooled provider on this computer.
    await page.waitForFunction(() => document.querySelectorAll('[data-model-group-node^="account:"]').length === 10);
    const all = await nodes();
    // On the left the user's route, the two combined ones and, on the same level (2026-11-28 dash), the plugin engine
    // that is in no route but has accounts of its own. In the middle: the model sources of the user's own route, then
    // one cell per member provider (three local ones counting the group, two shares, and the plugin engine that lends
    // the Anthropic route its Claude Opus) and never one per expanded model.
    assert.deepEqual(all.filter((id) => id.startsWith('route:')).map((id) => id.split('\u0000')[0]),
      ['route:mine', 'route:auto:openai', 'route:auto:anthropic', 'route:standalone']);
    assert.equal(all.filter((id) => id.startsWith('source:')).length, 9);
    assert.equal(all.filter((id) => id.startsWith('source:provider')).length, 6);
    assert.equal(all.filter((id) => id.startsWith('computer:')).length, 0);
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
    // The accounts are shared by both parts: OpenAI's two accounts, the accounts of the Anthropic group's computers and
    // the engine's two accounts are each drawn once, in one column of their own outside the parts, although OpenAI and
    // Anthropic are used by a route above and by a route below.
    assert.equal(parts.some((part) => part.cells.some((id) => id.startsWith('account:'))), false);
    assert.deepEqual(await page.locator('[data-testid="model-groups-map"] > [data-model-group-column]').evaluateAll((items) => items.map((item) =>
      `${item.getAttribute('data-model-group-column')}:${item.querySelectorAll('[data-model-group-node]').length}`)), ['accounts:10']);
    // Two columns in each part: route and source.
    assert.equal(await page.locator('[data-model-group-kind="model"] > div').count(), 2);
    // An account used from both parts has a line from each: this computer's Anthropic accounts are reached from the
    // model source above and from the member below.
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
    // Every level states what is left of the subscription (updated 2026-12-05): single accounts show
    // their tightest window, while runnable multi-account pools show capacity-weighted cycle remaining.
    // OpenAI's two accounts have 65% and 8% left → 37%; Anthropic's three runnable accounts have weekly
    // 95%, 80% and 55% → 77%; the OpenAI route flattens its 3 active members (65%, 8%, 60%) → 44%.
    assert.match(await textOf('source:provider\u0000\u0000openai'), /37%/);
    assert.match(await textOf('source:provider\u0000\u0000anthropic'), /77%/);
    assert.equal(await cell('route:auto:openai').locator('[data-model-group-node-left]').textContent(), '44%');
    // Colours follow the shared rule (30% or less is a warning, 10% or less critical), not one of the map's own.
    assert.match(await page.locator('[data-model-group-node^="account:"]', { hasText: 'lin@example.com' }).locator('[data-model-group-node-left]').getAttribute('class'), /quota-bar-crit/);
    // The group's computers: the accounts of this computer and of the Mac mini, which is the user's own, hang off the
    // group (2026-11-30 user request: the accounts behind a computer of one's own should be shown too). The Mac mini's
    // are read once over the account channel. The login it shares with this computer (same verified fingerprint, so
    // the same quota) is the one cell sub3 already has; the login that exists only there gets a cell that says where it
    // is. A computer whose accounts cannot be read (offline, an older version) takes one cell with its own name.
    const unread = 'account:anthropic\u0000computer\u0000device:studio';
    assert.match(await textOf(unread), /Studio/);
    assert.doesNotMatch(await textOf(unread), /%/);
    const remoteOnly = 'account:mini\u0000anthropic\u0000second';
    assert.match(await textOf(remoteOnly), /ops@example\.com.*40%.*Mac mini/);
    assert.equal((await nodes()).filter((id) => id.startsWith('account:') && id.includes('anthropic') && !id.includes('share:') && !id.includes('computer')).length, 3);
    assert.deepEqual((await page.evaluate(() => window.overviewFixture.calls.remoteReads)).sort(), ['mini:anthropic', 'studio:anthropic']);
    // Someone else's share never says whose accounts they are (2026-11-30 user decision: draw them all the same). When
    // its owner lets people see what is left, it carries one unnamed entry per account: drawn as "Account 1", "Account 2"
    // with what each has left, and the share's own cell states their average (47% and 81%). A share that has not opened
    // this stays one cell. Each share is asked once.
    const adaAccounts = (await nodes()).filter((id) => id.startsWith('account:share:11111111'));
    assert.equal(adaAccounts.length, 2);
    assert.match(await textOf(adaAccounts[0]), /1.*47%.*Shared by Ada/);
    assert.match(await textOf(adaAccounts[1]), /2.*81%.*Shared by Ada/);
    assert.match(await textOf('source:provider\u0000share:11111111-1111-4111-8111-111111111111\u0000anthropic'), /64%/);
    assert.equal((await nodes()).some((id) => id.startsWith('account:share:22222222')), false);
    assert.deepEqual((await page.evaluate(() => window.overviewFixture.calls.shareReads)).sort(),
      ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']);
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
    // 2026-12-01 (user decision): the map no longer marks the path of the latest task; nobody could tell what the dot meant.
    assert.equal(await page.locator('[data-latest]').count(), 0);
    if (ui.case === 'empty') {
      await ui.capture('folded');
      await toggle.click();
      await page.locator('[data-model-groups-recent-toggle][aria-expanded="true"]').waitFor();
      assert.equal(await page.locator('[data-model-group-decision]').count(), 0);
      await ui.capture('unfolded');
      return;
    }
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
        // A sliver at the edge does not count: at this narrow width the card is wider than the account column and is
        // pushed back from the window edge by a few pixels; nothing of a highlighted cell is hidden by that.
        return Math.min(box.right, card.right) - Math.max(box.left, card.left) > 8 && box.top < card.bottom && box.bottom > card.top;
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
    // Electron UI regression: a transparent Radix wrapper left above a button
    // must not intercept it. The existing detach check cannot detect hit testing.
    const trigger = await cell('route:auto:openai').elementHandle();
    const hitsTrigger = await tip.evaluate((card, button) => {
      const wrapper = card.closest('[data-radix-popper-content-wrapper]');
      const { x, y, width, height } = button.getBoundingClientRect();
      const centerX = x + width / 2;
      const centerY = y + height / 2;
      const originalStyle = wrapper.style.cssText;
      try {
        Object.assign(wrapper.style, {
          position: 'fixed', top: '0', left: '0',
          transform: `translate(${centerX - 10}px, ${centerY - 10}px)`,
          opacity: '0',
        });
        return button.contains(document.elementFromPoint(centerX, centerY));
      } finally {
        wrapper.style.cssText = originalStyle;
      }
    }, trigger);
    assert.equal(hitsTrigger, true, 'a lingering quota tooltip wrapper must let pointer input reach the button underneath');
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
    // A provider and its accounts open that provider's page in Model providers, on the computer they are on (2026-11-28 user
    // decision: accounts, sign-in, usage and account order are managed there); a source without a page cannot be opened.
    const click = (id) => page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.click(), id);
    await page.locator('[data-model-group-node^="account:"]').last().click();
    await click('source:provider\u0000\u0000byok-1');
    await click('source:provider\u0000share:11111111-1111-4111-8111-111111111111\u0000anthropic');
    await click('source:provider\u0000share:22222222-2222-4222-8222-222222222222\u0000anthropic');
    await click(remoteOnly);
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened), [
      'source:auto:openai', `provider:local:${engine}`, 'provider:local:byok-1',
      'provider:share:11111111-1111-4111-8111-111111111111:anthropic', 'provider:mini:anthropic',
    ]);
    // The row under the map unfolds the recent choices and folds them again.
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('[data-model-group-decision]').count(), 4);
    await ui.capture('unfolded');
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor({ state: 'detached' });
    // Collapsing and expanding (2026-11-30 user request: with many models, let people arrange what they look at). A cell
    // with cells behind it has a handle on its right edge, shown while the cell is hovered or focused. Collapsing a
    // route hides its sources; what another route still reaches stays; the number on the route does not change; the
    // handle then stays and says how many cells are behind it. The choice is remembered on this computer.
    const sourceCells = async () => (await nodes()).filter((id) => id.startsWith('source:provider')).length;
    const handleOf = (id) => page.locator('div.group\\/cell', { has: cell(id) }).locator('[data-model-group-fold]');
    const before = { sources: await sourceCells(), left: await cell('route:auto:anthropic').locator('[data-model-group-node-left]').textContent() };
    await cell('route:auto:anthropic').hover();
    assert.equal(await handleOf('route:auto:anthropic').getAttribute('aria-expanded'), 'true');
    await ui.capture('fold-handle');
    await handleOf('route:auto:anthropic').click();
    await page.waitForFunction((count) => document.querySelectorAll('[data-model-group-node^="source:provider"]').length === count, before.sources - 4);
    assert.equal(await handleOf('route:auto:anthropic').getAttribute('aria-expanded'), 'false');
    assert.match(await handleOf('route:auto:anthropic').textContent(), /\+4/);
    assert.equal(await cell('route:auto:anthropic').locator('[data-model-group-node-left]').textContent(), before.left);
    // This computer's Anthropic accounts are still reached from the user's own route above, so they stay.
    assert.equal((await nodes()).includes('account:anthropic\u0000third'), true);
    assert.match(await page.evaluate(() => localStorage.getItem('cindy.modelGroups.map.collapsed')), /route:auto:anthropic/);
    await page.mouse.move(4, 4);
    await ui.capture('folded-route');
    // One control expands everything again, or collapses every route: then only the routes are left, and the columns
    // nothing is drawn in are gone.
    const foldAll = page.locator('[data-model-group-fold-all]');
    assert.equal(await foldAll.getAttribute('data-model-group-fold-all'), 'expand');
    await foldAll.click();
    await page.waitForFunction((count) => document.querySelectorAll('[data-model-group-node^="source:provider"]').length === count, before.sources);
    assert.equal(await page.evaluate(() => localStorage.getItem('cindy.modelGroups.map.collapsed')), null);
    await foldAll.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-model-group-node^="source:"]').length === 0);
    assert.equal(await page.locator('[data-testid="model-groups-map"] > [data-model-group-column]').count(), 0);
    assert.equal(await page.locator('[data-model-group-node^="route:"]').count(), 4);
    await ui.capture('folded-all');
    await foldAll.click();
    await page.waitForFunction((count) => document.querySelectorAll('[data-model-group-node^="source:provider"]').length === count, before.sources);
    // The handle of an expanded cell has three states (2026-11-30 user decision): not shown while the pointer is off
    // its cell; shown faint while the pointer is on the cell; solid only while the pointer is on the handle itself.
    // One that was clicked with the mouse goes away again with the pointer (it used to keep its focus and stay).
    const opacities = () => page.locator('[data-model-group-fold="expanded"]').evaluateAll((items) =>
      items.map((item) => getComputedStyle(item).opacity).filter((value) => value !== '0').sort());
    const settled = (wanted) => page.waitForFunction((expected) => JSON.stringify([...document.querySelectorAll('[data-model-group-fold="expanded"]')]
      .map((item) => getComputedStyle(item).opacity).filter((value) => value !== '0').sort()) === JSON.stringify(expected), wanted);
    await page.mouse.move(4, 4);
    await settled([]);
    await cell('route:auto:anthropic').hover();
    await settled(['0.5']);
    await ui.capture('fold-handle-faint');
    await handleOf('route:auto:anthropic').hover();
    await settled(['1']);
    await ui.capture('fold-handle-solid');
    await handleOf('route:auto:anthropic').click();
    await handleOf('route:auto:anthropic').click();
    await page.waitForFunction((count) => document.querySelectorAll('[data-model-group-node^="source:provider"]').length === count, before.sources);
    await page.mouse.move(4, 4);
    await settled([]);
    assert.deepEqual(await opacities(), []);
    // The keyboard gets the same: faint when the cell has the focus, solid when the handle has it.
    await cell('route:auto:anthropic').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await settled(['0.5']);
    await page.keyboard.press('Tab');
    await settled(['1']);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-model-group-fold')), 'expanded');
  },
};
