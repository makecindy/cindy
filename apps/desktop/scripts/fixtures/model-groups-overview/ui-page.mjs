import assert from 'node:assert/strict';

export default {
  name: 'model-groups-overview', entry: './fixture.tsx', viewport: { width: 960, height: 760 },
  real: 'Production ModelGroupsSection, ModelSelector, and ModelGroupsOverview: map layout and connectors, quota per cell, the row that unfolds recent choices',
  notCovered: 'Expanding routes from the live catalog, the real quota reads and decision log in the main process',
  stubs: {
    'src/renderer/features/cc-agent/hooks/useAutomationScheduleSessionIndex': {
      partial: 'const empty = new Map(); export const usePublishedAutomationScheduleSessionIndex = () => window.recoveredTaskSchedules ?? empty;',
    },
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
    'local-single-three-columns': { about: 'A local subscription in front of two remote account pools', data: { localSingle: true, withRemote: true }, viewport: { width: 1160, height: 760 } },
    'local-single-two-columns': { about: 'A local subscription and a metered source in a two-column map', data: { localSingle: true, withRemote: false }, viewport: { width: 1160, height: 760 } },
    'remote-computer-group': { about: 'An expandable remote computer group sharing a login with a local source', data: { remoteGroup: true } },
    'recovered-source-task': { about: 'A completed retry on a source with an unread previous failure', data: { remoteCredits: true, recoveredTask: true }, viewport: { width: 1080, height: 860 } },
    'read-failed-source-task': { about: 'A source task with a read scheduled failure and no retry', data: { remoteCredits: true, recoveredTask: true, readFailedTask: true }, viewport: { width: 1080, height: 860 } },
    'remote-credits': { about: 'Credits opt-in for a single same-account remote source and balances on its accounts', data: { remoteCredits: true }, viewport: { width: 1080, height: 860 } },
    'exhausted-openai': { about: 'OpenAI subscription with an exhausted generic quota window', data: { sourceStatus: true, exhausted: true, codex: true }, viewport: { width: 1024, height: 1080 } },
    'exhausted-openai-credits': { about: 'OpenAI subscription with a spent weekly window that keeps running on its credits balance', data: { sourceStatus: true, exhausted: true, codex: true, credits: true }, viewport: { width: 1024, height: 1080 } },
    'credits-enabled-narrow': { about: 'An opted-in account on a narrow routing map', data: { sourceStatus: true, exhausted: true, codex: true, credits: true }, viewport: { width: 560, height: 1080 } },
    'credits-pool': { about: 'A local account pool manages whether it uses credits', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsPool: true }, viewport: { width: 1024, height: 1080 } },
    'credits-pool-narrow': { about: 'A local account pool on a narrow routing map', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsPool: true }, viewport: { width: 560, height: 1080 } },
    'credits-disabled': { about: 'Exhausted subscription account whose smart routes have not enabled its credits', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsDisabled: true }, viewport: { width: 1024, height: 1080 } },
    'credits-disabled-narrow': { about: 'The full disabled credits balance on a narrow routing map', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsDisabled: true }, viewport: { width: 560, height: 1080 } },
    'credits-single-disabled': { about: 'A single implicit account shows that credits are not enabled', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsSingle: true, creditsDisabled: true }, viewport: { width: 1024, height: 1080 } },
    'credits-single-enabled': { about: 'Opting in still works when the single account ID is implicit', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsSingle: true }, viewport: { width: 1024, height: 1080 } },
    'credits-quota-ready': { about: 'Healthy subscription quota and credits use separate colors', data: { sourceStatus: true, exhausted: true, codex: true, credits: true, creditsDisabled: true, creditsQuotaReady: true }, viewport: { width: 1024, height: 1080 } },
    exhausted: { about: 'Combined subscription route with a spent weekly window and a ready account', data: { sourceStatus: true, exhausted: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-billing': { about: 'Billing hold on a local key with no pool membership', data: { sourceStatus: true, standalone: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-custom': { about: 'Standalone billing hold in a weighted custom route', data: { sourceStatus: true, standalone: true, customBilling: true }, viewport: { width: 1024, height: 1080 } },
    'standalone-connection': { about: 'The same key on its provider details page', data: { sourceStatus: true, standalone: true, connectionDetail: true }, viewport: { width: 1024, height: 1080 } },
    'custom-billing': { about: 'A billing reason leaves all three weighted route model fields at their usual width', data: { sourceStatus: true, customBilling: true }, viewport: { width: 1024, height: 1080 } },
    'alignment-hint': { about: 'Hovering a local model switch explains when existing tasks move', data: { sourceStatus: true, customBilling: true }, viewport: { width: 1024, height: 960 } },
    billing: { about: 'Connected API key on billing hold for both Codex and Pi, alongside a disabled share', data: { sourceStatus: true }, viewport: { width: 1024, height: 1080 } },
    default: { about: 'One route by model and two that combine whole providers' },
    'fractional-quota': { about: 'Positive Gemini balances below one percent, an exhausted account and exactly one percent', data: { fractionalQuota: true }, viewport: { width: 1060, height: 960 } },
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
    if (ui.data.fractionalQuota) {
      const account = (name) => page.locator('[data-model-group-node^="account:"]', { hasText: `${name}@example.com` });
      const balance = (name) => account(name).locator('[data-model-group-node-left]').textContent();
      await account('one').waitFor();
      await ui.capture('accounts');
      assert.equal(await balance('kai'), '<1%');
      assert.equal(await balance('mo'), '<1%');
      assert.equal(await balance('one'), '1%');
      const reset = await balance('zero');
      assert.ok(reset && !reset.includes('%') && (await account('zero').getAttribute('aria-label')).includes(reset));
      for (const name of ['kai', 'mo', 'one']) {
        assert.ok(!(await account(name).getAttribute('aria-label')).includes(reset));
      }
      await page.locator('[data-model-group-node^="route:standalone"]', { hasText: 'Antigravity' }).hover();
      assert.equal(await balance('kai'), '<1%');
      assert.equal(await balance('mo'), '<1%');
      assert.equal(await balance('zero'), reset);
      await account('kai').hover();
      const row = page.locator('[data-side] > [data-model-group-tip-rows] [data-testid="quota-window"]')
        .filter({ hasText: 'Gemini Models' });
      await row.waitFor();
      assert.equal(await row.getByRole('progressbar').getAttribute('aria-valuetext'), await ui.t('quotaCard.remainingPercent', { percent: '<1' }));
      await row.getByText('<1%', { exact: true }).waitFor();
      await ui.capture('weekly');
      return;
    }
    if (ui.data.localSingle) {
      const map = page.getByTestId('model-groups-map');
      const sources = map.locator('[data-model-group-node^="source:"]');
      const source = sources.first();
      const accounts = map.locator('[data-model-group-node^="account:"]');
      const email = 'local-demo@example.com';
      await source.locator('[data-model-group-node-credits]').waitFor();
      assert.match(await source.textContent(), /89%/);
      assert.match(await sources.nth(1).textContent(), /OpenAI API/);
      if (ui.data.withRemote) {
        await accounts.filter({ hasText: email }).waitFor();
        await accounts.filter({ hasText: 'demo-1-1@example.com' }).waitFor();
        assert.equal(await accounts.count(), 5);
        const localAccount = accounts.first();
        assert.match(await localAccount.textContent(), /local-demo@example\.com/);
        assert.equal(await localAccount.locator('[data-model-group-node-detail]').textContent(), await ui.t('providerGroup.member.local'));
        assert.equal(await sources.nth(2).locator('[data-model-group-node-detail]').textContent(), '演示 Mac');
        assert.equal(await sources.nth(3).locator('[data-model-group-node-detail]').textContent(), '演示电脑');
        const accountRows = await accounts.evaluateAll(cells => cells.map(cell => ({
          name: cell.textContent,
          top: cell.getBoundingClientRect().top,
        })));
        assert.deepEqual(accountRows.map(row => row.name.match(/[-\w]+@example\.com/)?.[0]), [
          email, 'demo-0-0@example.com', 'demo-0-1@example.com', 'demo-1-0@example.com', 'demo-1-1@example.com',
        ]);
        assert.ok(accountRows.every((row, index) => index === 0 || row.top > accountRows[index - 1].top));
        await ui.capture('three-columns');
        const fold = source.locator('..').locator('[data-model-group-fold]');
        await fold.click();
        await localAccount.getByText(email, { exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await accounts.count(), 4);
        await fold.click();
        await localAccount.click();
        assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened), ['provider:local:openai']);
      } else {
        assert.equal(await accounts.count(), 0);
        assert.equal(await sources.count(), 2);
        assert.equal(await source.locator('[data-model-group-node-detail]').textContent(), email);
        await ui.capture('two-columns');
      }
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-routing-privacy')));
      await map.getByText(email, { exact: true }).waitFor({ state: 'hidden' });
      assert.doesNotMatch(await map.textContent(), /example\.com|演示 Mac|演示电脑/);
      return;
    }
    if (ui.data.remoteGroup) {
      const map = page.getByTestId('model-groups-map');
      const group = map.locator('[data-model-group-node^="source:"]').filter({ hasText: '演示电脑 A' });
      const fold = group.locator('..').locator('[data-model-group-fold]');
      const accounts = map.locator('[data-model-group-node^="account:"]');
      const [shared, second, third] = [0, 1, 2].map(index => accounts.filter({ hasText: `demo-${index}@example.com` }));
      const connections = map.locator(':scope > [aria-hidden="true"] > svg > path');
      const groupLeft = group.locator('[data-model-group-node-left]').getByText('65%', { exact: true });
      await groupLeft.waitFor();
      const local = await ui.t('providerGroup.member.local');
      assert.equal(await shared.locator('[data-model-group-node-detail]').textContent(), `${local} · 演示电脑 A`);
      for (const account of [second, third]) {
        assert.equal(await account.locator('[data-model-group-node-detail]').textContent(), '演示电脑 B');
      }
      assert.equal(await accounts.count(), 3);
      assert.equal(await connections.count(), 6);
      await shared.locator('[data-model-group-node-credits]').waitFor();
      assert.equal(await fold.getAttribute('aria-expanded'), 'true');
      assert.deepEqual(await page.evaluate(() => [...new Set(window.overviewFixture.calls.remoteReads)].sort()),
        ['group-host:openai', 'group-member:openai']);
      await ui.capture('expanded-group');
      await group.hover();
      const tip = page.locator('[data-side] > [data-testid="quota-hover-card"]:visible, [data-side] > [data-model-group-tip-rows] > [data-testid="quota-hover-card"]:visible')
        .filter({ hasText: 'demo-0@example.com' });
      await tip.waitFor();
      const windows = tip.getByTestId('quota-window');
      assert.equal(await windows.count(), 3);
      for (const [index, share, left] of [[0, 50, 80], [1, 25, 40], [2, 25, 60]]) {
        const row = windows.filter({ hasText: `demo-${index}@example.com` });
        await row.getByText(await ui.t('modelGroups.balance.memberShare', { percent: share }), { exact: true }).waitFor();
        await row.getByText(`${left}%`, { exact: true }).waitFor();
      }
      assert.doesNotMatch(await tip.textContent(), /credits/i);
      for (const account of [shared, second, third]) {
        assert.equal(await account.getAttribute('data-model-group-related'), '');
        assert.equal(await account.locator('[data-model-group-node-credits]').count(), 0);
      }
      assert.match(await shared.locator('[data-model-group-node-left]').textContent(), /80%/);
      await ui.capture('group-tooltip');
      await fold.click();
      await page.mouse.move(4, 4);
      assert.equal(await fold.getAttribute('aria-expanded'), 'false');
      assert.equal((await fold.textContent()).trim(), '+3');
      assert.equal(await accounts.count(), 1);
      assert.equal(await connections.count(), 3);
      await shared.locator('[data-model-group-node-credits]').waitFor();
      await groupLeft.waitFor();
      await ui.capture('collapsed-group');
      const groupId = await group.getAttribute('data-model-group-node');
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('cindy.modelGroups.map.collapsed'))), [groupId]);
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-reopen-overview')));
      await groupLeft.waitFor();
      assert.equal(await fold.getAttribute('aria-expanded'), 'false');
      await shared.waitFor();
      await group.click();
      await shared.click();
      await fold.click();
      await third.click();
      assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened),
        ['provider:group-host:openai', 'provider:local:openai', 'provider:group-member:openai']);
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-routing-privacy')));
      await group.waitFor({ state: 'hidden' });
      assert.doesNotMatch(await map.textContent(), /演示电脑 [AB]|demo-[012]@example\.com/);
      return;
    }
    if (ui.data.recoveredTask) {
      const pill = page.locator('[data-source-route-member="0"] [data-provider-tasks-pill] button');
      const key = 'settings.providers.tasksInUse';
      const status = ui.role === 'before' && ui.data.readFailedTask ? 'error' : 'idle';
      const capture = ui.data.readFailedTask ? 'read-failed-source' : 'recovered-source';
      await pill.getByText(await ui.t(`${key}.count.${status}`, { count: 1 }), { exact: true }).waitFor();
      await ui.capture(`${capture}-entry`);
      await pill.click();
      const row = page.getByRole('dialog').locator('.provider-task-row');
      await row.getByText(await ui.t(`${key}.status.${status}`), { exact: true }).waitFor();
      await ui.capture(`${capture}-list`);
      return;
    }
    if (ui.data.remoteCredits) {
      const single = page.locator('[data-model-group-node^="source:"]').filter({ hasText: '测试电脑 A' });
      const pool = page.locator('[data-model-group-node^="source:"]').filter({ hasText: '测试电脑 B' });
      await single.locator('[data-model-group-node-credits]').waitFor();
      assert.equal(await pool.locator('[data-model-group-node-credits]').count(), 0);
      for (const name of ['remote-single', 'remote-pool-one', 'remote-pool-two']) {
        await page.locator('[data-model-group-node^="account:"]').filter({ hasText: name + '@example.com' })
          .locator('[data-model-group-node-credits]').waitFor();
      }
      if (ui.role !== 'before') {
        const balance = single.locator('[data-model-group-node-credits]');
        assert.match(await balance.textContent(), /\d{2}:\d{2}.* · /);
        assert.equal(await balance.locator('[data-source-quota-percent]').count(), 0);
      }
      await ui.capture('remote-map');
      await page.getByRole('button', { name: await ui.t('modelGroups.overview.openRoute', { name: 'OpenAI' }), exact: true }).click();
      const singleRow = page.locator('[data-source-route-member="1"]');
      const poolRow = page.locator('[data-source-route-member="2"]');
      await singleRow.locator('[data-source-credits-balance]').waitFor();
      assert.equal(await poolRow.locator('[data-source-credits-balance]').count(), 0);
      if (ui.role !== 'before') {
        assert.match(await singleRow.textContent(), /\d{2}:\d{2}.* · /);
        assert.equal(await singleRow.locator('[data-source-quota-percent]').count(), 0);
      }
      const label = await ui.t('modelGroups.settings.allowCredits');
      const optIn = singleRow.getByRole('checkbox', { name: label });
      assert.equal(await poolRow.getByRole('checkbox', { name: label }).count(), 0);
      if (ui.role !== 'before') {
        await optIn.waitFor();
        assert.equal(await optIn.isChecked(), false);
        await optIn.click();
        await singleRow.getByRole('checkbox', { name: label, checked: true }).waitFor();
      }
      const reads = await page.evaluate(() => window.overviewFixture.calls.remoteReads);
      assert.deepEqual([...new Set(reads)].sort(), ['credits-pool:openai', 'credits-single:openai']);
      await ui.capture('remote-settings');
      return;
    }
    if (ui.data.connectionDetail) {
      const panel = page.getByTestId('openai-account-group');
      const billing = await ui.t('openAiAccountGroup.billingPaused');
      await panel.getByRole('status').filter({ hasText: billing }).first().waitFor();
      assert.equal(await panel.getByRole('status').filter({ hasText: billing }).count(), 2);
      await ui.capture('connection-detail');
      return;
    }
    if (ui.data.creditsSingle) {
      const balance = page.locator('[data-model-group-node^="source:"] [data-model-group-node-credits]').first();
      await balance.waitFor();
      const disabled = ui.data.creditsDisabled && ui.role !== 'before';
      const credits = new Intl.NumberFormat(ui.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(33804.31);
      const key = disabled ? 'modelGroups.overview.balance.creditsDisabled' : 'modelGroups.overview.balance.creditsLeft';
      assert.equal(await balance.textContent(), await ui.t(key, { left: 0, credits }));
      if (ui.role === 'before') assert.match(await balance.getAttribute('class'), /quota-bar-warn/);
      else {
        assert.match(await balance.locator('[data-source-quota-percent]').getAttribute('class'), /quota-bar-crit/);
        assert.match(await balance.locator('[data-source-credits-balance]').getAttribute('class'), disabled ? /text-secondary/ : /quota-bar-warn/);
      }
      await balance.hover();
      const card = page.locator('[data-smart-routing-quota-tooltip]:visible').getByTestId('quota-hover-card').first();
      await card.waitFor();
      const hint = card.getByText(await ui.t('modelGroups.overview.balance.creditsDisabledHint'), { exact: true });
      if (disabled) await hint.waitFor();
      else assert.equal(await hint.count(), 0);
      await ui.capture('single-account');
      return;
    }
    if (ui.data.exhausted) {
      const spent = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'week@example.com' });
      await spent.waitFor();
      if (ui.data.creditsQuotaReady) {
        const left = spent.locator('[data-model-group-node-left]');
        await spent.getByText('75%', { exact: true }).waitFor();
        if (ui.role !== 'before') {
          assert.match(await left.locator('[data-source-quota-percent]').getAttribute('class'), /text-secondary/);
          assert.match(await left.locator('[data-source-credits-balance]').getAttribute('class'), /text-secondary/);
        }
        await ui.capture('subscription-quota-ready');
        await page.locator('[data-model-group-node="route:auto:openai"]').click();
        const row = page.locator('[data-source-route-member="0"]');
        const percent = row.getByText('75%', { exact: true });
        await percent.waitFor();
        if (ui.role !== 'before') assert.match(await percent.getAttribute('class'), /text-secondary/);
        await ui.capture('subscription-quota-source');
        return;
      }
      if (ui.data.credits) {
        const left = spent.locator('[data-model-group-node-credits]');
        await left.waitFor();
        assert.match(await left.textContent(), /^0% · \S/);
        const disabled = ui.data.creditsDisabled && ui.role !== 'before';
        if (ui.role === 'before') assert.match(await left.getAttribute('class'), /quota-bar-warn/);
        else {
          assert.match(await left.locator('[data-source-quota-percent]').getAttribute('class'), /quota-bar-crit/);
          assert.match(await left.locator('[data-source-credits-balance]').getAttribute('class'), disabled ? /text-secondary/ : /quota-bar-warn/);
        }
        const balanceText = disabled
          ? await ui.t('modelGroups.overview.balance.creditsDisabled', { left: 0, credits: new Intl.NumberFormat(ui.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(33804.31) })
          : await ui.t('modelGroups.overview.balance.creditsLeft', { left: 0, credits: new Intl.NumberFormat(ui.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(33804.31) });
        assert.equal(await left.textContent(), balanceText);
        if (ui.role !== 'before' || !ui.case.endsWith('-narrow')) assert.ok(await left.evaluate(el => {
          const bounds = el.closest('button').getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          return [...range.getClientRects()].every(line => line.left >= bounds.left && line.right <= bounds.right
            && line.top >= bounds.top && line.bottom <= bounds.bottom);
        }), 'the entire balance must fit inside the account node');
        assert.doesNotMatch(await spent.getAttribute('aria-label'), /\d{2}:\d{2}/);
        assert.equal(await spent.locator(':scope > span').last().evaluate(el => getComputedStyle(el).opacity), '1');
        const ordinary = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'daily@example.com' });
        const ordinaryLeft = ordinary.locator('[data-model-group-node-left]');
        await ordinaryLeft.waitFor();
        assert.equal(await ordinaryLeft.textContent(), '70%');
        assert.equal(await ordinaryLeft.evaluate(el => getComputedStyle(el.parentElement).flexDirection), 'row');
        if (ui.role !== 'before') {
          const email = spent.getByText('week@example.com', { exact: true });
          const nameLayout = await email.evaluate(el => {
            const { textOverflow, whiteSpace } = getComputedStyle(el);
            return { textOverflow, whiteSpace, bottom: el.getBoundingClientRect().bottom, left: el.getBoundingClientRect().left };
          });
          const balanceLayout = await left.evaluate(el => ({ top: el.getBoundingClientRect().top, left: el.getBoundingClientRect().left }));
          assert.equal(nameLayout.textOverflow, 'ellipsis');
          assert.equal(nameLayout.whiteSpace, 'nowrap');
          assert.ok(balanceLayout.top >= nameLayout.bottom, 'Credits must be below the account name');
          assert.equal(balanceLayout.left, nameLayout.left);
        }
        await ui.capture('subscription-map');
        await spent.hover();
        const tooltip = page.locator('[data-smart-routing-quota-tooltip]:visible');
        await tooltip.getByTestId('quota-hover-card').first().waitFor();
        if (ui.role !== 'before') {
          const disabledText = await ui.t('modelGroups.overview.balance.creditsDisabledHint');
          const poolText = await ui.t('modelGroups.settings.poolCreditsNote');
          const card = tooltip.getByTestId('quota-hover-card').first();
          if (disabled || ui.data.creditsPool) {
            const note = card.getByText(disabled ? disabledText : poolText, { exact: true });
            await note.waitFor();
            const balance = await ui.t('todaySpend.codex.creditsLine', {
              credits: new Intl.NumberFormat(ui.locale, { maximumFractionDigits: 2 }).format(33804.31),
            });
            const previousLine = await note.evaluate(el => ({
              text: el.previousElementSibling?.textContent,
              above: el.previousElementSibling?.getBoundingClientRect().bottom <= el.getBoundingClientRect().top,
            }));
            assert.deepEqual(previousLine, { text: balance, above: true });
          }
          if (!disabled) assert.equal(await card.getByText(disabledText, { exact: true }).count(), 0);
          if (!ui.data.creditsPool) assert.equal(await card.getByText(poolText, { exact: true }).count(), 0);
        }
        await ui.capture('subscription-tip');
        await page.mouse.move(4, 4);
        await page.locator('[data-model-group-node="route:auto:openai"]').click();
        const row = page.locator('[data-source-route-member="0"]');
        await row.getByRole('switch').waitFor();
        if (ui.role !== 'before' && ui.data.creditsPool) {
          await row.getByText(await ui.t('modelGroups.settings.poolCreditsNote'), { exact: true }).waitFor();
          assert.equal(await row.getByRole('checkbox').count(), 0);
        } else if (!ui.data.creditsPool) {
          assert.equal(await row.getByText(/\d{2}:\d{2}/).count(), 0);
          const checkbox = row.getByRole('checkbox', { name: await ui.t('modelGroups.settings.allowCredits') });
          assert.equal(await checkbox.isChecked(), !ui.data.creditsDisabled);
        }
        await ui.capture('subscription-detail');
        return;
      }
      const left = spent.locator('[data-model-group-node-left]');
      if (ui.role === 'before') {
        assert.equal(await left.textContent(), '0%');
      } else {
        assert.match(await left.textContent(), /\d{2}:\d{2}/);
        assert.doesNotMatch(await left.textContent(), /0%/);
      }
      assert.match(await spent.getAttribute('aria-label'), /\d{2}:\d{2}/);
      assert.equal(await spent.locator(':scope > span').last().evaluate(el => getComputedStyle(el).opacity), '0.6');
      await ui.capture('subscription-map');
      await page.locator(ui.data.codex ? '[data-model-group-node="route:auto:openai"]' : '[data-model-group-node="route:auto:demo-claude"]').click();
      const row = page.locator('[data-source-route-member="0"]');
      await row.getByText(/\d{2}:\d{2}/).waitFor();
      if (ui.data.codex) assert.equal(await row.getByText('0%', { exact: true }).count(), ui.role === 'before' ? 1 : 0);
      assert.equal(await row.locator(':scope > span').first().evaluate(el => getComputedStyle(el).opacity), '0.6');
      assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'true');
      await ui.capture('subscription-detail');
      return;
    }
    if (ui.data.customBilling) {
      await page.locator('[data-model-group-node="route:custom-billing"]').click();
      const detail = page.getByTestId('model-group-route-detail');
      if (ui.case === 'alignment-hint') {
        const source = detail.locator('[data-model-group-candidate="1"]').getByRole('switch');
        await source.hover();
        if (ui.role !== 'before') {
          await page.getByRole('tooltip', { name: await ui.t('modelGroups.settings.sourceOffAlignmentHint') }).waitFor();
          assert.equal(await source.getAttribute('data-state'), 'checked');
        }
        await ui.capture('source-switch');
        return;
      }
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
      await agyMember.hover();
      assert.equal(await opusRef.getAttribute('data-model-group-related'), '');
      assert.equal(await sonnetRef.getAttribute('data-model-group-related'), null);
      assert.equal(await page.locator('[data-model-group-node="route:code"]').getAttribute('data-model-group-related'), null);
      await page.locator('[data-model-group-node="route:code"]').click();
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
      const reference = page.locator('[data-model-group-node^="source:"]').filter({ hasText: 'Anthropic' }).first();
      await reference.waitFor();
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
      await detail.locator('[data-model-group-candidate="1"]').getByText(await ui.t('modelGroups.settings.coveredByMerged', { name: 'OpenAI' })).waitFor();
      await ui.capture('added');
      return;
    }
    if (ui.case === 'mixed') {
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
      assert.equal(await page.locator('[data-rail-item="provider:sroute:auto:openai"] [data-pool-reset-soon]').count(), 1);
      assert.equal(await page.locator('[data-rail-item="provider:sroute:auto:anthropic"] [data-pool-reset-soon]').count(), 0);
      assert.equal(await page.locator('[data-rail-item] [data-quota-warning]').count(), 0, 'no low or exhausted mark on a mixed cell');
      assert.equal(await indicator('src:gpt-6-astra').getByTestId('task-usage-expiring').count(), 1);
      assert.equal(await indicator('mine').getByTestId('task-usage-expiring').count(), 1);
      assert.match(await indicator('src:gpt-6-astra').getByTestId('quota-expiring').textContent(), /ada@example\.com/);
      await page.locator('[data-mixed-elsewhere]').scrollIntoViewIfNeeded();
      await ui.capture('mixed-elsewhere');
      await page.locator('[data-rail-item="provider:sroute:auto:openai"]').hover();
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
      const candidate = detail.locator('[data-model-group-candidate="3"]');
      await candidate.getByText('OpenAI · Pi').waitFor();
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      await candidate.getByRole('button', { name: new RegExp(await ui.t('modelGroups.settings.editSource')) }).click();
      await page.getByRole('option', { selected: true }).filter({ hasText: 'GPT-6-Sol' }).first().click({ button: 'right' });
      assert.equal(await flyout.locator('[data-engine-capsule="pi"]').getAttribute('aria-pressed'), 'true');
      await flyout.locator('[data-engine-capsule="codex"]').click();
      await candidate.getByText('OpenAI · Codex').waitFor();
      const oldCandidate = detail.locator('[data-model-group-candidate="2"]');
      const remoteField = oldCandidate.locator('[data-model-field]');
      assert.match(await remoteField.getAttribute('aria-label'), /Shared Opus/);
      await remoteField.click();
      await page.locator('[data-rail-item="provider:openai"]').click();
      await page.getByRole('option').filter({ hasText: 'GPT-6-Luna' }).first().getByText('GPT-6-Luna', { exact: true }).click();
      await oldCandidate.getByText('OpenAI · Codex').waitFor();
      assert.equal(await detail.locator('[data-model-group-candidate]').count(), 4);
      return;
    }
    await cell('route:auto:anthropic').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-model-group-node^="account:"]').length === 10);
    const all = await nodes();
    assert.deepEqual(all.filter((id) => id.startsWith('route:')).map((id) => id.split('\u0000')[0]),
      ['route:mine', 'route:auto:openai', 'route:auto:anthropic', 'route:standalone']);
    assert.equal(all.filter((id) => id.startsWith('source:')).length, 9);
    assert.equal(all.filter((id) => id.startsWith('source:provider')).length, 6);
    assert.equal(all.filter((id) => id.startsWith('computer:')).length, 0);
    const parts = await page.locator('[data-testid="model-groups-map"] [data-model-group-kind]').evaluateAll((items) => items.map((item) => ({
      kind: item.getAttribute('data-model-group-kind'),
      cells: [...item.querySelectorAll('[data-model-group-node]')].map((cell) => cell.getAttribute('data-model-group-node').split('\u0000')[0]),
    })));
    assert.deepEqual(parts.map((part) => part.kind), ['model', 'provider']);
    assert.deepEqual(parts[0].cells.filter((id) => id.startsWith('route:')), ['route:mine']);
    assert.equal(parts[0].cells.some((id) => id.startsWith('source:provider')), false);
    assert.deepEqual(parts[1].cells.filter((id) => id.startsWith('route:')), ['route:auto:openai', 'route:auto:anthropic', 'route:standalone']);
    assert.equal(parts[1].cells.filter((id) => id.startsWith('source:')).every((id) => id.startsWith('source:provider')), true);
    assert.equal(parts.some((part) => part.cells.some((id) => id.startsWith('account:'))), false);
    assert.deepEqual(await page.locator('[data-testid="model-groups-map"] > [data-model-group-column]').evaluateAll((items) => items.map((item) =>
      `${item.getAttribute('data-model-group-column')}:${item.querySelectorAll('[data-model-group-node]').length}`)), ['accounts:10']);
    assert.equal(await page.locator('[data-model-group-kind="model"] > div').count(), 2);
    const connectors = page.locator('[data-testid="model-groups-map"] > div[aria-hidden] > svg > path');
    assert.equal(new Set(await connectors.evaluateAll((items) => items.map((item) => item.getAttribute('d')))).size, await connectors.count());
    assert.equal(await page.locator('[data-model-group-node^="source:provider"] [data-model-group-node-detail]').count(), 3);
    assert.match(await cell('route:auto:openai').locator('[data-model-group-node-detail]').textContent(), new RegExp(await ui.t('modelGroups.sources.autoTag')));
    assert.equal(await cell('route:auto:openai').locator('span.truncate').first().evaluate((item) => item.scrollWidth <= item.clientWidth), true);
    assert.equal(await cell('route:mine').locator('[data-model-group-node-detail]').count(), 0);
    assert.equal(await cell('route:auto:openai').locator('svg').count() > 0, true);
    assert.match(await cell('route:auto:openai').locator('[data-model-group-node-detail]').textContent(), /2/);
    assert.match(await cell('route:auto:anthropic').locator('[data-model-group-node-detail]').textContent(), /4/);
    const textOf = (id) => page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.textContent ?? null, id);
    const engine = 'acp-plugin:demo-engine:agy';
    const standaloneEngine = () => page.locator('[data-model-group-node^="route:standalone"]', { hasText: 'Antigravity' });
    assert.match(await textOf(`route:standalone\u0000${engine}`), /Antigravity/);
    assert.match(await textOf('account:openai\u0000b'), /lin@example\.com.*8%/);
    assert.match(await textOf(`account:${engine}\u0000default`), /kai@example\.com.*72%/);
    const lent = (await nodes()).find((id) => id.startsWith('source:provider\u0000same\u0000auto:anthropic'));
    assert.match(await textOf(lent), /Antigravity.*100%/);
    assert.match(await textOf(lent), /1/);
    const kai = `account:${engine}\u0000default`;
    await page.locator('[data-model-group-node]').evaluateAll((items, wanted) =>
      items.find((item) => item.getAttribute('data-model-group-node') === wanted)?.setAttribute('data-lent-cell', ''), lent);
    await page.locator('[data-lent-cell]').hover();
    assert.match(await textOf(kai), /kai@example\.com.*100%/);
    await standaloneEngine().hover();
    assert.match(await textOf(kai), /kai@example\.com.*72%/);
    await page.mouse.move(4, 4);
    assert.match(await textOf(kai), /kai@example\.com.*72%/);
    assert.match(await textOf('source:provider\u0000\u0000openai'), /37%/);
    assert.match(await textOf('source:provider\u0000\u0000anthropic'), /77%/);
    assert.equal(await cell('route:auto:openai').locator('[data-model-group-node-left]').textContent(), '44%');
    const lowBalance = page.locator('[data-model-group-node^="account:"]', { hasText: 'lin@example.com' })
      .locator('[data-model-group-node-left] [data-source-quota-percent]');
    assert.equal(await lowBalance.textContent(), '8%');
    assert.match(await lowBalance.getAttribute('class'), /quota-bar-crit/);
    const unread = 'account:anthropic\u0000computer\u0000device:studio';
    assert.match(await textOf(unread), /Studio/);
    assert.doesNotMatch(await textOf(unread), /%/);
    const remoteOnly = 'account:mini\u0000anthropic\u0000second';
    assert.match(await textOf(remoteOnly), /ops@example\.com.*55%.*Mac mini/);
    assert.equal((await nodes()).filter((id) => id.startsWith('account:') && id.includes('anthropic') && !id.includes('share:') && !id.includes('computer')).length, 3);
    assert.deepEqual((await page.evaluate(() => window.overviewFixture.calls.remoteReads)).sort(), ['mini:anthropic', 'studio:anthropic']);
    const adaAccounts = (await nodes()).filter((id) => id.startsWith('account:share:11111111'));
    assert.equal(adaAccounts.length, 2);
    assert.match(await textOf(adaAccounts[0]), /1.*47%.*Shared by Ada/);
    assert.match(await textOf(adaAccounts[1]), /2.*81%.*Shared by Ada/);
    assert.match(await textOf('source:provider\u0000share:11111111-1111-4111-8111-111111111111\u0000anthropic'), /64%/);
    assert.equal((await nodes()).some((id) => id.startsWith('account:share:22222222')), false);
    assert.deepEqual((await page.evaluate(() => window.overviewFixture.calls.shareReads)).sort(),
      ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']);
    assert.match(await textOf('account:anthropic\u0000third'), /sub3@example\.com.*80%/);
    const edges = await page.evaluate(() => [...document.querySelectorAll('[data-testid="model-groups-map"] svg path')].length);
    assert.equal(edges > 0, true);
    assert.equal(await page.locator('[data-testid="model-groups-map"] svg path[stroke-dasharray]').count() >= 1, true);
    await page.waitForFunction(() => ['byok-1', 'share:11111111-1111-4111-8111-111111111111\u0000anthropic', 'share:22222222-2222-4222-8222-222222222222\u0000anthropic']
      .every((key) => {
        const id = key.includes('\u0000') ? `source:provider\u0000${key}` : `source:provider\u0000\u0000${key}`;
        const item = [...document.querySelectorAll('[data-model-group-node]')].find((node) => node.getAttribute('data-model-group-node') === id);
        return /\d+%/.test(item?.textContent ?? '');
      }));
    assert.deepEqual([...new Set(await page.evaluate(() => window.overviewFixture.calls.accountReads))].sort(), [engine, 'anthropic', 'openai'].sort());
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.resolved), ['mine', 'src:gpt-6-astra', 'src:claude-opus']);
    const toggle = page.locator('[data-model-groups-recent-toggle]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('[data-model-group-decision]').count(), 0);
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
    const accountCell = page.locator('[data-model-group-node^="account:"]').filter({ hasText: 'lin@example.com' });
    await accountCell.hover();
    const VISIBLE_CARD = '[data-side] > [data-testid="quota-hover-card"], [data-side] > [data-model-group-tip-rows] > [data-testid="quota-hover-card"]';
    const tip = page.locator(VISIBLE_CARD);
    await tip.waitFor();
    assert.match(await tip.textContent(), /lin@example\.com/);
    assert.match(await tip.textContent(), /8%/);
    const coversRelated = () => page.evaluate((selector) => {
      const card = document.querySelector(selector).closest('[data-side]').getBoundingClientRect();
      const cells = [...document.querySelectorAll('[data-model-group-related]')];
      return cells.length < 2 || cells.some((cell) => {
        const box = cell.getBoundingClientRect();
        return Math.min(box.right, card.right) - Math.max(box.left, card.left) > 8 && box.top < card.bottom && box.bottom > card.top;
      });
    }, VISIBLE_CARD);
    assert.equal(await coversRelated(), false);
    await ui.capture('account-tip');
    await page.mouse.move(4, 4);
    await tip.waitFor({ state: 'detached' });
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
    await cell('route:auto:openai').hover();
    await tip.waitFor();
    assert.match(await tip.textContent(), /OpenAI-Codex/);
    assert.match(await tip.textContent(), /37%/);
    assert.match(await tip.textContent(), /60%/);
    assert.equal(await coversRelated(), false);
    await ui.capture('route-tip');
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
    await cell('route:auto:openai').click();
    assert.deepEqual(await page.evaluate(() => window.overviewFixture.calls.opened), ['source:auto:openai']);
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
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('[data-model-group-decision]').count(), 4);
    await ui.capture('unfolded');
    await toggle.click();
    await page.locator('[data-model-group-decision]').first().waitFor({ state: 'detached' });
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
    assert.equal((await nodes()).includes('account:anthropic\u0000third'), true);
    assert.match(await page.evaluate(() => localStorage.getItem('cindy.modelGroups.map.collapsed')), /route:auto:anthropic/);
    await page.mouse.move(4, 4);
    await ui.capture('folded-route');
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
    await cell('route:auto:anthropic').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await settled(['0.5']);
    await page.keyboard.press('Tab');
    await settled(['1']);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-model-group-fold')), 'expanded');
  },
};
