import assert from 'node:assert/strict';

export default {
  name: 'model-groups-source-detail', entry: './fixture.tsx', viewport: { width: 820, height: 1080 },
  real: 'Production source and model route settings, task alignment and provider task lists',
  notCovered: 'Main-process automatic route deduplication (covered by sourceRoutes.test.ts) and live provider IPC',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ mode: "local", dataOwnerId: null, user: null });' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.sourceDetailFixture.local;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = () => window.sourceDetailFixture.remote;' },
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useSelectableDevices = () => window.sourceDetailFixture.selectable;' },
    'src/renderer/features/provider-share/useProviderShareAgentDevices': { partial: 'export const useProviderShareAgentDevices = () => window.sourceDetailFixture.shareName;' },
    'src/renderer/hooks/useModelRouteDevices': { partial: 'export const useModelRouteDevices = () => window.sourceDetailFixture.modelRouteDevices;' },
    'src/renderer/hooks/usePluginEngines': {
      partial: 'export const usePluginEngines = () => window.sourceDetailFixture.pluginEngines; export const useDevicesPluginEngines = () => window.sourceDetailFixture.devicesPluginEngines; export const useRemotePluginEngines = () => [];',
    },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => window.sourceDetailFixture.localGroups;' },
  },
  cases: {
    default: { about: 'Flat 4-source provider route (2 local accounts, BYOK, share) with flat Test preview open' },
    weighted: { about: 'Weighted strategy with one local account toggled off and skipped in Test preview', data: { mode: 'weighted' } },
    'source-coverage': { about: 'Task counts for accounts, provider groups, their listed members, plugin engines, and the whole route', data: { mode: 'source-coverage' } },
    'next-turn-source-changes': { about: 'A disabled share shows only a recorded destination, and tasks follow the effective device on update and reload', data: { mode: 'next-turn-source-changes' } },
    'source-tasks': { about: 'Managed sessions on a local provider and a shared provider with the task list open', data: { mode: 'source-tasks' } },
    'source-task-model-filter': { about: 'The shared task dialog filters by the model used next and hides the filter for a single model', data: { mode: 'source-task-model-filter' } },
    credits: { about: 'Exhausted subscription accounts with and without credits authorization', data: { mode: 'credits' } },
    'credits-quota-ready': { about: 'Credits authorization does not displace an account with subscription quota', data: { mode: 'credits', firstAccountHasQuota: true } },
    'alignment-activity-window': { about: 'Activity range updates the plan and remembers the entry count when switching routes', data: { mode: 'alignment', alignmentState: 'activity-window' } },
    'alignment-preview': { about: 'Alignment entry and confirmation with move reasons', data: { mode: 'alignment' } },
    'alignment-retiring': { about: 'Tasks on a disabled source use the same entry and confirmation', data: { mode: 'alignment', alignmentState: 'retiring' } },
    'alignment-activity-pool': { about: 'The 1, 3 and 7-day ratios exclude all disabled-source tasks', data: { mode: 'alignment', alignmentState: 'activity-pool' } },
    'alignment-activity-pool-short': { about: 'The separate activity and disabled-source groups in a short window', viewport: { width: 760, height: 440 }, data: { mode: 'alignment', alignmentState: 'activity-pool' } },
    'alignment-source-label': { about: 'Source names and device subtitles in mixed and reopened alignment', data: { mode: 'alignment', labelDemo: 'mixed' } },
    'alignment-source-label-edge': { about: 'Two sources on the same device and a long source name', viewport: { width: 640, height: 840 }, data: { mode: 'alignment', labelDemo: 'edge' } },
    'alignment-ui-polish': { about: 'Stable range switching and applied state with local, remote and two disabled sources', data: { mode: 'alignment', alignmentState: 'ui-polish' } },
    'alignment-note': { about: 'Conversation system card explains which source was changed', data: { mode: 'alignment-note' } },
    'remote-task-source-name': { about: 'Remote task route note uses the renamed local source', viewport: { width: 660, height: 180 }, data: { mode: 'remote-task-source-name' } },
    'alignment-blocked': { about: 'Alignment cannot move enough tasks', data: { mode: 'alignment', alignmentState: 'blocked' } },
    'alignment-all-closed': { about: 'The entry explains why tasks cannot move when all sources are disabled', data: { mode: 'alignment', alignmentState: 'all-closed' } },
    'alignment-running': { about: 'Remote and shared destinations, including a running task', data: { mode: 'alignment', alignmentState: 'remote-running' } },
    'alignment-model-route': { about: 'Model route alignment and task list share a label for a device whose name is duplicated', data: { mode: 'alignment-model-route' } },
    'alignment-many-sources': { about: 'Six of ten sources change, with the unchanged sources collapsed', data: { mode: 'alignment', alignmentState: 'many-sources' } },
    'alignment-short-window': { about: 'The same ten sources in a short window with tasks visible', viewport: { width: 760, height: 440 }, data: { mode: 'alignment', alignmentState: 'many-sources' } },
    'alignment-pending': { about: 'Apply and undo a pending alignment', data: { mode: 'alignment', alignmentState: 'pending' } },
    'mixed-tier': { about: 'Mixed billing defaults to primary and the user can select any of the three tiers', data: { mode: 'mixed-tier' } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (ui.case === 'remote-task-source-name') {
      const card = page.getByRole('main').getByText(/GPT-5\.4/);
      await card.waitFor();
      await ui.capture('source-name');
      if (ui.role === 'after') {
        const label = await card.innerText();
        assert.match(label, /OpenAI.*剪辑室/);
        assert.doesNotMatch(label, /STUDIO-PC|渲染室/);
      }
      return;
    }
    if (ui.case === 'alignment-note') {
      await page.getByText(/按路由比例调整，从 OpenAI-Codex 换到 OpenAI 订阅/).waitFor();
      await ui.capture('switch-note');
      return;
    }
    if (ui.case.startsWith('alignment-')) {
      const t = (name, values) => ui.t(`modelGroups.alignment.${name}`, values);
      const entry = page.locator('[data-model-group-alignment-entry]');
      const bar = page.locator('[data-alignment-entry-bar]');
      const dialog = page.getByRole('dialog');
      const inner = dialog.locator('.alignment-plan-body');
      const ready = () => dialog.locator('.alignment-plan-body[aria-busy="false"]').waitFor();
      const action = async name => dialog.locator('.alignment-plan-actions').getByRole('button', { name: await t(name), exact: true });
      const chooseDays = async (scope, count) => scope.getByRole('radio', { name: await t('activityDays', { count }), exact: true }).click();
      const tab = async name => dialog.getByRole('tab', { name: new RegExp(await t(name)) }).click();
      const changes = dialog.locator('[data-alignment-source-changes]');
      const proposed = inner.locator('[data-alignment-task-row="proposed"]');
      const pending = inner.locator('[data-alignment-task-row="pending"]');
      const expectEntry = (state, count) => t(state, { count }).then(text => entry.getByText(text, { exact: true }).waitFor());
      const open = async () => { await entry.click(); await ready(); };
      const capture = name => ui.capture(name, { locator: dialog });
      if (ui.data.labelDemo) {
        const device = 'MBP-DemoUser (9)';
        const edge = ui.data.labelDemo === 'edge';
        const measure = () => bar.getByRole('radiogroup').evaluate(element => element.getBoundingClientRect().left);
        await entry.waitFor();
        const left = await measure();
        await chooseDays(bar, 7);
        await bar.locator('[data-model-group-alignment-entry]:disabled').waitFor();
        const during = await measure();
        assert.equal(during - left, 0);
        console.log(`alignment source labels ${ui.theme}: left before=${left}px during=${during}px delta=${during - left}px`);
        await open();
        const cards = changes.locator('li');
        assert.equal(await cards.count(), 3);
        const numberBottoms = await changes.locator('[data-alignment-source-target]').evaluateAll(nodes =>
          nodes.map(node => node.getBoundingClientRect().bottom));
        assert.equal(new Set(numberBottoms).size, 1);
        const nextTarget = pending.locator('[data-provider-task-next-turn]');
        const sameModelTarget = edge ? 'OpenAI API · 团队测试专用的超长来源显示名称示例' : 'OpenAI';
        assert.match(await nextTarget.getAttribute('title'), /^GPT-6\.2[- ]Sol · /);
        assert.ok((await nextTarget.getAttribute('title')).includes(`${sameModelTarget} · ${device}`));
        assert.equal(await nextTarget.getByText(device, { exact: true }).count(), 1);
        const label = proposed.locator('[data-provider-task-planned-target]');
        if (edge) {
          assert.match(await label.first().getAttribute('title'), /GPT-6\.2[- ]Astra · OpenAI API/);
          assert.equal(await cards.nth(0).getByText('OpenAI', { exact: true }).count(), 1);
          assert.equal(await cards.nth(1).getByText('OpenAI API', { exact: true }).count(), 1);
          assert.equal(await cards.nth(2).locator('span[title]').first().evaluate(node => node.scrollWidth > node.clientWidth), true);
          await capture('same-device-edge');
          return;
        }
        assert.equal(await cards.nth(0).getByText('user@example.com', { exact: true }).count(), 1);
        assert.equal(await cards.nth(1).getByText('OpenAI API', { exact: true }).count(), 1);
        assert.equal(await cards.nth(2).getByText(device, { exact: true }).count(), 1);
        await capture('ratio-mixed');
        await tab('retiringTab');
        const summary = inner.locator('[data-alignment-retiring-summary]');
        assert.ok((await summary.textContent()).includes(`OpenAI · ${device}（2\u00a0个）`));
        const countStaysTogether = () => summary.evaluate(element => {
          const text = element.firstChild;
          const count = '（2\u00a0个）';
          const start = text.textContent.indexOf(count);
          const range = document.createRange();
          range.setStart(text, start);
          range.setEnd(text, start + count.length);
          return range.getClientRects().length === 1 && element.scrollWidth <= element.clientWidth;
        });
        await page.setViewportSize({ width: 400, height: 850 });
        assert.equal(await countStaysTogether(), true);
        await page.setViewportSize({ width: 820, height: 1080 });
        assert.equal(await proposed.getByText(device, { exact: true }).count(), 2);
        await capture('retiring');
        await dialog.getByRole('button', { name: await t('applyAll', { count: 3 }), exact: true }).click();
        await dialog.locator('[data-alignment-applied]').waitFor();
        await (await action('close')).click();
        await dialog.waitFor({ state: 'hidden' });
        await open();
        await tab('ratioTab');
        assert.equal(await changes.locator('[data-alignment-source-queue]').count(), 3);
        await capture('reopened-applied');
        return;
      }
      if (ui.case === 'alignment-model-route') {
        await page.locator('[data-model-group-route="fixture-model-alignment"]').click();
        await open();
        assert.deepEqual(await changes.locator('li span[title]').filter({ hasText: /演示订阅|OpenAI/ }).evaluateAll(nodes => nodes.map(node => node.title)), ['演示订阅 · 本机回环', 'OpenAI · 演示 MBP (9)']);
        const targetLabel = proposed.locator('[data-provider-task-planned-target]');
        assert.equal(await targetLabel.getByText('演示 MBP (9)', { exact: true }).count(), 1);
        assert.equal(await targetLabel.getByText('GPT-6-Luna · OpenAI', { exact: true }).count(), 1);
        assert.equal(await dialog.getByRole('tablist').count(), 0);
        await capture('model-route-alignment');
        await (await action('apply')).click();
        await dialog.locator('[data-alignment-applied]').waitFor();
        await (await action('close')).click();
        await dialog.waitFor({ state: 'hidden' });
        await page.locator('[data-model-alignment-task-list] [data-provider-tasks-pill] button').click();
        const target = 'GPT-6-Luna · OpenAI · 演示 MBP (9)';
        assert.equal(await dialog.locator('[data-provider-task-next-turn]').textContent(), await ui.t('settings.providers.tasksInUse.nextTurnTarget', { target }));
        return;
      }
      if (ui.data.alignmentState === 'ui-polish' || ui.data.alignmentState === 'activity-pool') {
        const polish = ui.data.alignmentState === 'ui-polish';
        const count = polish ? 41 : 43;
        const ranges = polish ? [[1, 15, 22], [3, 21, 28], [7, 23, 30]] : [[1, 10, 21], [3, 11, 24], [7, 13, 26]];
        await expectEntry('entry', count + ranges[0][1]);
        if (polish) {
          const measure = () => bar.getByRole('radiogroup').evaluate(element => element.getBoundingClientRect().left);
          const left = await measure();
          const previousEntry = await entry.elementHandle();
          await chooseDays(bar, 7);
          await bar.locator('[data-model-group-alignment-entry]:disabled').waitFor();
          assert.equal(await entry.evaluate((button, previous) => button === previous, previousEntry), true);
          const during = await measure();
          assert.equal(during - left, 0);
          console.log(`alignment window ${ui.theme}: left before=${left}px during=${during}px delta=${during - left}px`);
          await expectEntry('entry', 64);
          await ui.capture('entry-before', { locator: bar.locator('xpath=ancestor::section[1]') });
          await chooseDays(bar, 1);
        }
        await open();
        for (const [days, moves, target] of ranges) {
          if (days !== 1) await chooseDays(dialog, days);
          if (polish && days !== 1) {
            await dialog.locator('.alignment-plan-body[aria-busy="true"]').waitFor();
            assert.equal(await proposed.count(), 4);
            assert.equal(await dialog.locator('.alignment-plan-actions button').last().isDisabled(), true);
          }
          await ready();
          await expectEntry('entry', count + moves);
          assert.equal(await proposed.count(), 4);
          assert.equal(await changes.locator('[data-alignment-source-target]').first().textContent(), await t('taskCount', { count: target }));
          await tab('retiringTab');
          await ready();
          assert.equal(await dialog.getByRole('radiogroup').count(), 0);
          assert.equal(await proposed.count(), 4);
          assert.equal(await changes.locator('li').count(), polish ? 2 : 1);
          if (polish && days === 7) {
            assert.match(await inner.locator('[data-alignment-retiring-summary]').textContent(), /41/);
            await page.mouse.move(1, 1);
            await capture('retiring-before');
          }
          await tab('ratioTab');
        }
        if (polish) {
          await page.mouse.move(1, 1);
          await capture('ratio-before');
          await inner.getByRole('button', { name: await t('expandTasks', { count: 19 }), exact: true }).click();
          assert.equal(await proposed.count(), 23);
          await inner.getByRole('button', { name: await t('collapseTasks', { count: 19 }), exact: true }).click();
          await inner.locator('summary').click();
          assert.equal(await inner.locator('[data-alignment-task-row="unchanged"]:visible').count(), 37);
          await inner.locator('summary').click();
        }
        const total = count + ranges[2][1];
        await dialog.getByRole('button', { name: await t('applyAll', { count: total }), exact: true }).click();
        await dialog.locator('[data-alignment-applied]').waitFor();
        await ready();
        await expectEntry('pendingEntry', total);
        assert.equal(await dialog.getByRole('tab').count(), 2);
        assert.equal(await pending.count(), 4);
        const toast = page.getByText(await t('applySuccess', { count: total }), { exact: true });
        if (polish) await toast.waitFor();
        await (await action('close')).click();
        await dialog.waitFor({ state: 'hidden' });
        if (polish) {
          await toast.waitFor({ state: 'hidden' });
          await ui.capture('entry-after', { locator: bar.locator('xpath=ancestor::section[1]') });
        }
        await open();
        assert.equal(await changes.locator('[data-alignment-source-queue]').count(), 2);
        if (polish) {
          await page.mouse.move(1, 1);
          assert.equal(await toast.count(), 0);
          await capture('ratio-reopened');
        }
        await tab('retiringTab');
        await ready();
        assert.equal(await changes.locator('[data-alignment-source-queue]').count(), polish ? 2 : 1);
        if (polish) await capture('retiring-reopened');
        await (await action('undo')).click();
        await ready();
        await expectEntry('entry', total);
        assert.equal(await dialog.locator('[data-alignment-applied]').count(), 0);
        if (polish) {
          await tab('ratioTab');
          await chooseDays(dialog, 1);
          await ready();
          await dialog.getByRole('button', { name: await t('applyAll', { count: 56 }), exact: true }).click();
          await dialog.locator('[data-alignment-applied]').waitFor();
          await chooseDays(dialog, 7);
          await ready();
          await inner.getByRole('heading', { name: await t('newMoves', { count: 8 }), exact: true }).waitFor();
          await inner.getByRole('heading', { name: await t('pendingList', { count: 15 }), exact: true }).waitFor();
          for (const name of ['undo', 'cancel']) await (await action(name)).waitFor();
          await dialog.getByRole('button', { name: await t('applyAll', { count: 8 }), exact: true }).waitFor();
          await page.mouse.move(1, 1);
          await capture('mixed-ratio');
          await tab('retiringTab');
          assert.equal(await proposed.count(), 0);
          assert.equal(await pending.count(), 4);
          await capture('mixed-retiring');
        }
        return;
      }
      if (ui.case === 'alignment-activity-window') {
        await page.waitForFunction(() => window.alignmentFixtureReady);
        assert.equal(await entry.count(), 0);
        for (const [days, count] of [[3, 4], [7, 5]]) {
          await chooseDays(bar, days);
          await expectEntry('entry', count);
          await open();
          assert.equal(await dialog.getByRole('radio').count(), 3);
          assert.equal(await proposed.count(), 4);
          await capture(`range-${days}`);
          await (await action('cancel')).click();
        }
        await page.evaluate(() => { location.hash = 'alternate'; });
        await bar.locator('[role=radio][aria-checked=true]').filter({ hasText: await t('activityDays', { count: 1 }) }).waitFor();
        assert.equal(await entry.count(), 0);
        await page.evaluate(() => { location.hash = ''; });
        await expectEntry('entry', 5);
        await bar.locator('[role=radio][aria-checked=true]').filter({ hasText: await t('activityDays', { count: 7 }) }).waitFor();
        return;
      }
      await open();
      if (['alignment-blocked', 'alignment-all-closed'].includes(ui.case)) {
        assert.equal(await entry.getAttribute('data-model-group-alignment-entry'), 'blocked');
        await dialog.locator('.provider-task-list-header').getByText(await t(`stay.${ui.case === 'alignment-all-closed' ? 'unavailable' : 'context'}`), { exact: true }).waitFor();
        assert.equal(await (await action('apply')).count(), 0);
        await capture('blocked-dialog');
        return;
      }
      assert.equal(await dialog.getByRole('tablist').count(), 0);
      const many = ui.data.alignmentState === 'many-sources';
      assert.equal(await proposed.count(), many ? 4 : ui.case === 'alignment-retiring' ? 2 : 3);
      if (ui.case === 'alignment-retiring') assert.equal(await dialog.getByRole('radiogroup').count(), 0);
      if (ui.case === 'alignment-short-window') {
        const scrolls = await inner.evaluate(element => [...element.querySelectorAll('*')].filter(node =>
          /^(auto|scroll)$/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight).length);
        assert.equal(scrolls, 0);
      }
      if (many) {
        assert.equal(await changes.getByRole('listitem').count(), 10);
        assert.equal(await changes.evaluate(element => getComputedStyle(element).borderTopStyle), 'dashed');
      }
      await capture('confirmation');
      if (ui.case === 'alignment-preview') {
        const id = await proposed.first().getAttribute('data-alignment-session');
        await proposed.first().click();
        await dialog.waitFor({ state: 'hidden' });
        await page.locator(`[data-fixture-path="/cc-agent/${id}"]`).waitFor();
      }
      if (ui.case === 'alignment-pending' || ui.case === 'alignment-running' || ui.case === 'alignment-many-sources') {
        await (await action('apply')).click();
        await dialog.locator('[data-alignment-applied]').waitFor();
        if (many) {
          assert.equal(await changes.evaluate(element => getComputedStyle(element).borderTopStyle), 'solid');
          assert.equal(await changes.locator('svg.lucide-clock').count(), 6);
          assert.equal(await changes.locator('svg.lucide-circle-check').count(), 4);
        }
        if (ui.case === 'alignment-running') {
          await (await action('close')).click();
          await page.locator('[data-route-tasks-total] button').click();
          assert.equal(await dialog.locator('[data-provider-task-next-turn]').count(), 3);
        }
        if (ui.case === 'alignment-pending') {
          assert.equal(await pending.count(), 3);
          await (await action('undo')).click();
          await expectEntry('entry', 3);
        }
      }
      return;
    }

    if (ui.case === 'credits-quota-ready') {
      const label = await ui.t('modelGroups.settings.allowCredits');
      const checkbox = page.locator('[data-source-route-member="1"]').getByRole('checkbox', { name: label });
      const button = page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]');
      const preview = page.getByTestId('model-group-preview');
      for (const checked of [true, false]) {
        await checkbox.setChecked(checked);
        await button.click();
        const picked = preview.locator('[data-model-group-trace="picked"]').filter({ hasText: 'account-a@example.com' });
        await picked.waitFor();
        assert.equal(await picked.count(), 1);
        await ui.capture(checked ? 'quota-ready-opt-in' : 'quota-ready-default');
      }
      return;
    }
    if (ui.case === 'credits') {
      const first = page.locator('[data-source-route-member="0"]');
      const second = page.locator('[data-source-route-member="1"]');
      const label = await ui.t('modelGroups.settings.allowCredits');
      const firstBox = first.getByRole('checkbox', { name: label });
      const secondBox = second.getByRole('checkbox', { name: label });
      await secondBox.waitFor();
      assert.equal(await firstBox.isChecked(), false);
      assert.equal(await secondBox.isChecked(), true);
      assert.equal(await page.getByRole('checkbox', { name: label }).count(), 2);
      const boxPositions = await Promise.all([firstBox.boundingBox(), secondBox.boundingBox()]);
      assert.equal(boxPositions[0]?.x, boxPositions[1]?.x);
      const titleOpacity = (row) => row.locator(':scope > span:nth-child(2) > span:first-child > span:first-child')
        .evaluate(node => getComputedStyle(node).opacity);
      assert.equal(await titleOpacity(first), '0.6');
      assert.equal(await titleOpacity(second), '1');
      const previewButton = page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]');
      const preview = page.getByTestId('model-group-preview');
      await previewButton.click();
      await preview.getByText(await ui.t('modelGroups.why.creditsFallbackSource', { source: 'OpenAI · account-b@example.com' })).waitFor();
      await ui.capture('credits-authorized');
      const initialRouting = await page.evaluate(async () => ({
        retry: window.inspectCreditsRouting(),
        disabled: await window.inspectTurnRouting('disabled'),
      }));
      assert.equal(initialRouting.retry.selected.accountId, 'second');
      assert.equal(initialRouting.retry.selected.why, 'creditsFallback');
      assert.equal(initialRouting.disabled.action, 'switch');
      assert.equal(initialRouting.disabled.cause, 'source-disabled');
      assert.equal(initialRouting.disabled.target.accountId, 'second');
      assert.equal(initialRouting.disabled.usesCredits, true);
      if (ui.role === 'before') return;
      await secondBox.uncheck();
      await previewButton.click();
      await preview.getByText(await ui.t('modelGroups.settings.try.unavailable')).waitFor();
      assert.equal(await preview.locator('[data-model-group-trace="picked"]').count(), 0);
      assert.equal(await preview.locator('[data-model-group-trace="skipped"]').count(), 4);
      const routing = await page.evaluate(async () => ({
        retry: window.inspectCreditsRouting(),
        disabled: await window.inspectTurnRouting('disabled'),
        unavailable: await window.inspectTurnRouting('unavailable'),
        ready: await window.inspectTurnRouting('ready'),
      }));
      assert.equal(routing.retry.selected.providerId, 'byok-1');
      assert.equal(routing.retry.selected.why, 'soonest');
      assert.deepEqual(routing.disabled, { action: 'keep', reason: 'no-alternative' });
      assert.deepEqual(routing.unavailable, { action: 'keep', reason: 'no-alternative' });
      assert.equal(routing.ready.action, 'switch');
      assert.equal(routing.ready.cause, 'preflight-unavailable');
      assert.equal(routing.ready.target.accountId, 'second');
      await ui.capture('credits-not-authorized');
      return;
    }
    if (ui.case === 'next-turn-source-changes') {
      const pill = (row) => page.locator(`[data-source-route-member="${row}"] [data-provider-tasks-pill] button`);
      const dialog = page.getByRole('dialog');
      await pill(3).click();
      const pending = dialog.locator('[data-provider-task-next-turn]');
      assert.equal(await pending.count(), 0);
      await ui.capture('closed-share-without-target');
      await page.evaluate(() => window.markSourceTransfer());
      await pending.waitFor();
      assert.match(await pending.innerText(), /GPT-6.2-Sol · .+/);
      assert.equal(await pending.getByRole('button').count(), 0);
      await ui.capture('recorded-source-target');
      await page.evaluate(() => window.settleSourceTransfers());
      await dialog.getByText('检查接口超时', { exact: true }).waitFor();
      assert.equal(await dialog.getByText('整理发布记录', { exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      await pill(2).click();
      await dialog.getByText('整理发布记录', { exact: true }).waitFor();
      assert.equal(await dialog.locator('[data-provider-task-next-turn]').count(), 0);
      await page.reload();
      await pill(2).click();
      await dialog.getByText('整理发布记录', { exact: true }).waitFor();
      assert.equal(await dialog.locator('[data-provider-task-next-turn]').count(), 0);
      await ui.capture('settled-on-local-source');
      return;
    }
    if (ui.case === 'source-task-model-filter') {
      const pill = (row) => page.locator(`[data-source-route-member="${row}"] [data-provider-tasks-pill] button`);
      const dialog = page.getByRole('dialog');
      const select = dialog.getByRole('combobox', { name: await ui.t('settings.providers.tasksInUse.modelFilter') });
      const rows = dialog.locator('.provider-task-row');
      const all = await ui.t('settings.providers.tasksInUse.modelFilterAll');
      const routing = await ui.t('settings.providers.tasksInUse.smartRouting');
      const menu = page.getByRole('listbox');
      const options = menu.getByRole('option');
      const openMenu = async () => {
        const outer = await dialog.boundingBox();
        const trigger = await select.boundingBox();
        await select.click();
        await menu.waitFor();
        const inner = await menu.boundingBox();
        assert.ok(outer && trigger && inner);
        assert.ok(Math.abs(inner.x - trigger.x) <= 1);
        assert.ok(inner.x >= outer.x && inner.y >= outer.y);
        assert.ok(inner.x + inner.width <= outer.x + outer.width + 1);
        assert.ok(inner.y + inner.height <= outer.y + outer.height + 1);
      };
      await pill(2).click();
      await select.waitFor();
      assert.equal(await rows.count(), 4);
      assert.equal(await select.textContent(), all);
      await openMenu();
      assert.deepEqual(await options.allTextContents(), [all, `GPT-6.2-Sol${routing}2`, 'GPT-6.2-Astra1', 'GPT-6.2-Sol1']);
      await ui.capture('model-options');
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await dialog.isVisible(), true);
      await select.and(page.locator(':focus')).waitFor();
      await openMenu();
      await options.nth(1).click();
      await dialog.getByText(await ui.t('settings.providers.tasksInUse.modelFilterTotal', { shown: '2', total: '4' }), { exact: true }).waitFor();
      assert.equal(await rows.count(), 2);
      assert.equal(await select.textContent(), `GPT-6.2-Sol${routing}`);
      assert.equal(await dialog.getByRole('heading', { level: 3 }).textContent(), (await ui.t('settings.providers.tasksInUse.idleGroup', { count: 2 })).replace(/<\/?qty>/g, ''));
      await ui.capture('model-selected');
      await openMenu();
      await options.nth(2).click();
      const pending = rows.filter({ hasText: '检查新模型表现' });
      await pending.waitFor();
      assert.equal(await rows.count(), 1);
      assert.match(await pending.innerText(), /GPT-6\.2-Sol/);
      assert.match(await pending.locator('[data-provider-task-next-turn]').innerText(), /GPT-6\.2-Astra/);
      await page.evaluate(() => window.settleTaskModelFilterSwitch());
      await select.getByText(all, { exact: true }).waitFor();
      assert.equal(await rows.count(), 4);
      await openMenu();
      await options.nth(2).click();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('[data-source-route-member="2"] [data-provider-tasks-pill] button:focus').waitFor();
      await pill(2).click();
      await select.waitFor();
      assert.equal(await select.textContent(), all);
      assert.equal(await rows.count(), 4);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await pill(3).click();
      await dialog.getByText('整理发布记录').waitFor();
      assert.equal(await rows.count(), 2);
      assert.equal(await select.count(), 0);
      await ui.capture('single-model');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 380, height: 720 });
      await page.evaluate(() => window.addLongModelFilterTask());
      await pill(2).click();
      await select.waitFor();
      await openMenu();
      const longOption = options.filter({ hasText: /GPT-6\.2-Enterprise-Long/ });
      await longOption.waitFor();
      assert.match(await longOption.getAttribute('title'), /Document-Review-And-Audit$/);
      assert.equal(await longOption.locator('.truncate').evaluate(node => node.scrollWidth > node.clientWidth
        && getComputedStyle(node).textOverflow === 'ellipsis'), true);
      return;
    }
    if (ui.case === 'source-coverage') {
      const pill = row => page.locator(`[data-source-route-member="${row}"] [data-provider-tasks-pill] button`);
      const total = page.locator('[data-route-tasks-total] [data-provider-tasks-pill] button');
      const dialog = page.getByRole('dialog');
      await total.getByText('7 个任务在用', { exact: true }).waitFor();
      for (const [row, count] of [[0, 1], [2, 2], [3, 1], [4, 1], [5, 1], [6, 1]]) {
        assert.equal(await pill(row).innerText(), `${count} 个任务在用`);
      }
      assert.equal(await pill(1).count(), 0);
      await ui.capture('route-source-counts');
      for (const [row, titles] of [[0, ['检查线上配额']], [2, ['整理构建脚本', '核对接口文档']], [3, ['复核部署差异']], [4, ['验证插件输出']]]) {
        await pill(row).click();
        for (const title of titles) await dialog.getByText(title, { exact: true }).waitFor();
        assert.equal(await dialog.locator('.provider-task-row').count(), titles.length);
        await page.locator('[role="tooltip"]').first().waitFor({ state: 'detached' });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
      await total.click();
      await dialog.getByRole('heading', { name: '「OpenAI」路由的任务' }).waitFor();
      assert.equal(await dialog.locator('.provider-task-row').count(), 7);
      const groups = dialog.locator('[data-route-task-source-group]');
      assert.equal(await groups.count(), 6);
      assert.equal(await groups.filter({ has: page.getByRole('heading', { name: '研发电脑组 2' }) }).locator('.provider-task-row').count(), 2);
      assert.equal(await dialog.getByText('直接使用 OpenAI-Codex').count(), 0);
      await ui.capture('route-tasks-by-source');
      const select = dialog.getByRole('combobox', { name: await ui.t('settings.providers.tasksInUse.modelFilter') });
      await select.click();
      await page.getByRole('option').filter({ hasText: 'GPT-6.2-Astra' }).click();
      assert.equal(await dialog.locator('.provider-task-row').count(), 1);
      assert.equal(await groups.count(), 1);
      await groups.first().getByRole('heading', { name: '演示插件引擎 1' }).waitFor();
      await dialog.getByText('1 / 7 个', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.matches('[data-route-tasks-total] [data-provider-tasks-pill] button'));
      return;
    }
    if (ui.case === 'source-tasks') {
      const pill = (row) => page.locator(`[data-source-route-member="${row}"] [data-provider-tasks-pill] button`);
      await pill(2).waitFor();
      await pill(3).waitFor();
      assert.equal(await pill(0).count(), 0);
      assert.equal(await pill(1).count(), 0);
      await ui.capture('source-tasks');
      await pill(2).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('检查接口超时').waitFor();
      assert.equal(await dialog.locator('.provider-task-row').count(), 1);
      assert.equal(await dialog.getByText('直接使用 OpenAI-Codex').count(), 0);
      assert.equal(await dialog.locator('[data-settings-search-action="Opens the smart route bound to this task"]').count(), 1);
      await ui.capture('source-tasks-dialog');
      return;
    }
    if (ui.case === 'mixed-tier') {
      const source = page.locator('[data-source-route-provider="mixed-kimi"]');
      const control = source.locator('[data-model-group-source-tier]');
      await control.getByRole('combobox').waitFor();
      await ui.capture('mixed-tier');
      assert.equal(await control.getAttribute('data-model-group-source-tier'), 'primary');
      const tiers = ['primary', 'secondary', 'fallback'];
      const labels = await Promise.all(tiers.map(tier => ui.t(`modelGroups.settings.tierOptions.${tier}`)));
      for (const tier of ['secondary', 'fallback', 'primary']) {
        await control.getByRole('combobox').click();
        const options = page.getByRole('listbox').getByRole('option');
        assert.deepEqual(await options.allTextContents(), labels);
        await options.nth(tiers.indexOf(tier)).click();
        await source.locator(`[data-model-group-source-tier="${tier}"]`).waitFor();
      }
      return;
    }
    const members = [0, 1, 2, 3].map((i) => page.locator(`[data-source-route-member="${i}"]`));
    await members[0].waitFor();
    await page.getByText('account-a@example.com').waitFor();
    await page.getByText('account-b@example.com').waitFor();
    assert.doesNotMatch((await members[0].textContent()) ?? '', /OpenAI · account-a@example\.com/);
    assert.doesNotMatch((await members[1].textContent()) ?? '', /OpenAI · account-b@example\.com/);
    assert.equal(await page.locator('[data-auto-route^="accounts:"]').count(), 0);
    assert.equal(await page.locator('[data-auto-route^="computers:"]').count(), 0);
    for (const member of members) {
      assert.equal(await member.locator('[role="switch"]').count(), 1);
    }
    await page.locator('[data-settings-search-action="Previews which source a route would pick; changes no setting"]').click();
    const preview = page.getByTestId('model-group-preview');
    await preview.waitFor();
    const previewText = await preview.textContent();
    assert.match(previewText ?? '', /OpenAI · account-a@example\.com/);
    assert.match(previewText ?? '', /OpenAI · account-b@example\.com/);
    assert.match(previewText ?? '', /OpenAI-Codex/);
    if (ui.case === 'weighted') {
      assert.equal(await preview.locator('[data-model-group-trace="skipped"]').count(), 1);
    } else {
      assert.equal(await preview.locator('[data-model-group-trace="picked"]').count(), 1);
      assert.equal(await preview.locator('[data-model-group-trace="standby"]').count(), 3);
    }
    await ui.capture(ui.case === 'weighted' ? 'weighted' : 'default');
  },
};
