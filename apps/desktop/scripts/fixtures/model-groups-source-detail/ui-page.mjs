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
    'alignment-note': { about: 'Conversation system card explains which source was changed', data: { mode: 'alignment-note' } },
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
    if (ui.case === 'alignment-model-route') {
      await page.locator('[data-model-group-route="fixture-model-alignment"]').click();
      await page.locator('[data-model-group-alignment-entry]').click();
      const dialog = page.getByRole('dialog');
      const sourceNames = await dialog.locator('[data-alignment-source-changes] li [title]').allTextContents();
      assert.deepEqual(sourceNames, ['演示订阅 · 本机回环', 'OpenAI · 演示 MBP (9)']);
      const target = 'GPT-6-Luna · OpenAI · 演示 MBP (9)';
      assert.equal(await dialog.locator('[data-provider-task-planned-target]').textContent(), await ui.t('modelGroups.alignment.plannedTarget', { target }));
      await dialog.getByText('GPT-6 Luna', { exact: true }).waitFor();
      await ui.capture('model-route-alignment');
      await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('[data-model-alignment-task-list] [data-provider-tasks-pill] button').click();
      assert.equal(await dialog.locator('[data-provider-task-next-turn]').textContent(), await ui.t('settings.providers.tasksInUse.nextTurnTarget', { target }));
      await ui.capture('model-route-task-list');
      return;
    }
    if (ui.case === 'alignment-note') {
      await page.getByText(/按路由比例调整，从 OpenAI-Codex 换到 OpenAI 订阅/).waitFor();
      await ui.capture('switch-note');
      return;
    }
    if (ui.case.startsWith('alignment-')) {
      const entry = page.locator('[data-model-group-alignment-entry]');
      if (ui.data.alignmentState === 'activity-pool') {
        const dialog = page.getByRole('dialog');
        for (const [days, ratioCount] of [[1, 10], [3, 11], [7, 13]]) {
          if (days !== 1) await page.getByRole('radio', { name: await ui.t('modelGroups.alignment.activityDays', { count: days }) }).click();
          await entry.getByText(await ui.t('modelGroups.alignment.entry', { count: 43 + ratioCount }), { exact: true }).waitFor();
          await ui.capture(`activity-${days}-day-entry`);
          await entry.click();
          await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.ratioMoves', { count: ratioCount }), exact: true }).waitFor();
          await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.disabledMoves', { count: 43 }), exact: true }).waitFor();
          assert.equal(await dialog.locator('[data-alignment-ratio-moves] [data-provider-task-planned-target]').count(), ratioCount);
          const disabled = dialog.locator('[data-alignment-disabled-moves]');
          assert.equal(await disabled.locator('[data-provider-task-planned-target]').count(), 43);
          assert.equal(await disabled.locator('[data-alignment-source-changes] li').count(), 1);
          assert.equal(await dialog.locator('[data-alignment-unchanged-sources]').count(), 0);
          await ui.capture(`activity-${days}-day-dialog`);
          if (days === 3) {
            await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.cancel') }).click();
            continue;
          }
          await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).click();
          await entry.getByText(await ui.t('modelGroups.alignment.pendingEntry', { count: 43 + ratioCount }), { exact: true }).waitFor();
          await entry.click();
          assert.equal(await dialog.locator('[data-alignment-ratio-moves]').count(), 0);
          assert.equal(await disabled.locator('[data-alignment-source-changes] li').count(), 1);
          assert.equal(await disabled.getByRole('heading').count(), 0);
          assert.equal(await disabled.locator('[data-provider-task-planned-target]').count(), 0);
          await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.undo') }).click();
          await entry.getByText(await ui.t('modelGroups.alignment.entry', { count: 43 + ratioCount }), { exact: true }).waitFor();
        }
        return;
      }
      const manySources = ui.data.alignmentState === 'many-sources';
      const count = manySources ? 5 : ui.case === 'alignment-retiring' ? 2 : 3;
      if (['alignment-blocked', 'alignment-all-closed'].includes(ui.case)) {
        await page.waitForFunction(() => window.alignmentFixtureReady);
        await entry.waitFor();
        assert.equal(await entry.getAttribute('data-model-group-alignment-entry'), 'blocked');
        await ui.capture('blocked-entry');
        await entry.click();
        const dialog = page.getByRole('dialog');
        const reason = ui.case === 'alignment-all-closed' ? 'unavailable' : 'context';
        await dialog.getByText(await ui.t(`modelGroups.alignment.stay.${reason}`), { exact: true }).waitFor();
        assert.equal(await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).count(), 0);
        await ui.capture('blocked-dialog');
        return;
      }
      if (ui.case === 'alignment-activity-window') {
        const option = async days => page.getByRole('radio', { name: await ui.t('modelGroups.alignment.activityDays', { count: days }) });
        const dialog = page.getByRole('dialog');
        const rangeLabel = await ui.t('modelGroups.alignment.activityWindow');
        const label = page.getByText(rangeLabel, { exact: true });
        const weightHint = await ui.t('modelGroups.settings.weightHint');
        const checkHeader = async () => {
          await label.waitFor({ state: 'visible' });
          if (!/1\u2060?–\u2060?1000/.test(weightHint)) return;
          const section = label.locator('xpath=ancestor::section[1]');
          const hint = section.locator('p').filter({ hasText: /1\u2060?–\u2060?1000/ });
          const singleLine = await hint.evaluate(node => {
            const iterator = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            for (let text = iterator.nextNode(); text; text = iterator.nextNode()) {
              const found = /1\u2060?–\u2060?1000/.exec(text.textContent ?? '');
              if (!found) continue;
              const range = document.createRange();
              range.setStart(text, found.index);
              range.setEnd(text, found.index + found[0].length);
              return new Set(Array.from(range.getClientRects(), rect => rect.y)).size === 1;
            }
            return false;
          });
          assert.equal(singleLine, true);
        };
        await page.waitForFunction(() => window.alignmentFixtureReady);
        assert.equal(await (await option(1)).getAttribute('aria-checked'), 'true');
        assert.equal(await entry.count(), 0);
        await checkHeader();
        await ui.capture('balanced');
        for (const [days, moves] of [[3, 4], [7, 5]]) {
          await (await option(days)).click();
          await entry.getByText(await ui.t('modelGroups.alignment.entry', { count: moves })).waitFor();
          await checkHeader();
          await entry.click();
          await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.title', { count: moves }) }).waitFor();
          assert.equal(await dialog.getByRole('radio').count(), 0);
          assert.equal(await dialog.locator('[data-provider-task-planned-target]').count(), moves);
          const dayLabel = await ui.t('modelGroups.alignment.activityDays', { count: days });
          await dialog.getByText(rangeLabel + ' · ' + dayLabel, { exact: true }).waitFor();
          await dialog.getByText(await ui.t('modelGroups.alignment.taskCount', { count: moves + 3 }), { exact: true }).waitFor();
          await ui.capture(`range-${days}`);
          await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.cancel') }).click();
        }
        await page.evaluate(() => { location.hash = 'alternate'; });
        await (await option(1)).locator('xpath=self::*[@aria-checked="true"]').waitFor();
        assert.equal(await entry.count(), 0);
        await page.evaluate(() => { location.hash = ''; });
        await entry.getByText(await ui.t('modelGroups.alignment.entry', { count: 5 })).waitFor();
        assert.equal(await (await option(7)).getAttribute('aria-checked'), 'true');
        return;
      }
      await entry.waitFor();
      assert.equal(await entry.textContent(), await ui.t('modelGroups.alignment.entry', { count }));
      if (ui.case === 'alignment-preview' || ui.case === 'alignment-running') await ui.capture('entry');
      await entry.click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.title', { count }) }).waitFor();
      await dialog.getByText(await ui.t('modelGroups.alignment.applyDescription'), { exact: true }).waitFor();
      const planned = dialog.locator('[data-provider-task-planned-target]');
      assert.equal(await planned.count(), count);
      if (ui.case === 'alignment-retiring') {
        assert.equal(await dialog.locator('[data-alignment-ratio-moves]').count(), 0);
        assert.equal(await dialog.locator('[data-alignment-unchanged-sources]').count(), 0);
        assert.equal(await dialog.locator('[data-alignment-disabled-moves] [data-alignment-source-changes] li').count(), 1);
      }
      assert.equal(await dialog.locator('[data-provider-task-next-turn]').count(), 0);
      assert.equal(await planned.filter({ hasText: /GPT-6\.2-Sol/ }).count(), count);
      assert.equal(await dialog.getByText(/目标 2|目标 6/).count(), 0);
      const olderText = await ui.t('modelGroups.alignment.older', { count: 4 });
      const otherText = await ui.t('modelGroups.alignment.otherComputers', { count: 2 });
      assert.equal(await dialog.locator('[data-alignment-scope-note]').textContent(), olderText + (ui.locale?.startsWith('zh') || ui.locale === 'ja' ? '' : ' ') + otherText);
      if (manySources) {
        const changes = dialog.locator('[data-alignment-source-changes="list"]');
        const unchanged = dialog.locator('[data-alignment-unchanged-sources]');
        const unchangedList = dialog.locator(`[id="${await unchanged.getAttribute('aria-controls')}"]`);
        const body = dialog.locator('[data-provider-task-list-scroll]');
        const heading = dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.title', { count }) });
        const apply = dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') });
        assert.equal(await changes.getByRole('listitem').count(), 6);
        assert.match((await changes.getByRole('listitem').first().innerText()).replace(/\s+/g, ' '), /6\s*→\s*3/);
        assert.equal((await unchanged.innerText()).trim(), await ui.t('modelGroups.alignment.unchangedSources', { count: 4 }));
        assert.equal(await unchangedList.isVisible(), false);
        const measureArea = () => dialog.evaluate(element => {
          const panel = element.getBoundingClientRect();
          const scroll = element.querySelector('[data-provider-task-list-scroll]').getBoundingClientRect();
          const rows = [...element.querySelectorAll('.provider-task-row')].filter(row => row.querySelector('[data-provider-task-planned-target]'));
          return {
            height: panel.height, windowHeight: window.innerHeight,
            visibleRows: rows.filter(row => {
              const bounds = row.getBoundingClientRect();
              return bounds.top >= scroll.top && bounds.bottom <= scroll.bottom + 1;
            }).length,
          };
        });
        const area = await measureArea();
        assert.ok(area.visibleRows >= 2, `only ${area.visibleRows} complete task rows are visible`);
        if (ui.case === 'alignment-short-window') assert.ok(area.height <= area.windowHeight - 23);
        else assert.ok(area.height > 640 && area.height <= area.windowHeight * 0.85 + 1);
        await ui.capture('alignment-dialog');
        if (ui.case === 'alignment-short-window') {
          await changes.press('End');
          await page.waitForFunction(() => document.querySelector('[data-alignment-source-changes="list"]').scrollTop > 0);
          await changes.press('Home');
        } else assert.ok(await changes.evaluate(element => element.scrollHeight <= element.clientHeight + 1));
        await unchanged.click();
        assert.equal(await unchangedList.getByRole('listitem').count(), 4);
        if (ui.case === 'alignment-short-window') assert.ok((await measureArea()).visibleRows >= 2);
        await unchanged.click();
        if (ui.case === 'alignment-short-window') {
          const before = await Promise.all([heading.boundingBox(), apply.boundingBox()]);
          await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
          assert.ok(await body.evaluate(element => element.scrollTop > 0));
          assert.deepEqual(await Promise.all([heading.boundingBox(), apply.boundingBox()]), before);
        }
        return;
      }
      if (ui.case === 'alignment-running') {
        assert.equal(await dialog.locator('[data-alignment-source-changes="cards"] li').count(), 3);
        assert.equal(await dialog.locator('[data-alignment-unchanged-sources]').count(), 0);
        const targets = await planned.allTextContents();
        assert.equal(targets.filter(text => text.includes('演示电脑')).length, 1);
        assert.equal(targets.filter(text => text.includes('Alex')).length, 2);
        await ui.capture('remote-and-shared-destinations');
        await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).click();
        await dialog.waitFor({ state: 'hidden' });
        await page.locator('[data-route-tasks-total] button').click();
        await dialog.getByText('核对订单摘要', { exact: true }).waitFor();
        const next = dialog.locator('[data-provider-task-next-turn]');
        if (ui.role === 'before') assert.equal(await next.count(), 0);
        else {
          assert.equal(await next.count(), count);
          const withoutLabel = async (texts, key) => {
            const [prefix, suffix] = (await ui.t(key, { target: '__target__' })).split('__target__');
            return texts.map(text => {
              assert.ok(text.startsWith(prefix) && text.endsWith(suffix), text);
              return text.slice(prefix.length, text.length - suffix.length).trim();
            }).sort();
          };
          const expected = await withoutLabel(targets, 'modelGroups.alignment.plannedTarget');
          const actual = await withoutLabel(await next.allTextContents(), 'settings.providers.tasksInUse.nextTurnTarget');
          assert.deepEqual(actual, expected);
        }
        await ui.capture('ordinary-task-list');
        return;
      }
      if (ui.case === 'alignment-pending') {
        await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.apply') }).click();
        const pending = page.locator('[data-model-group-alignment-entry="pending"]');
        await pending.waitFor();
        await ui.capture('pending-entry');
        await pending.click();
        await dialog.getByRole('heading', { name: await ui.t('modelGroups.alignment.pendingTitle') }).waitFor();
        assert.equal(await dialog.locator('[data-provider-task-next-turn]').count(), 3);
        assert.equal(await planned.count(), 0);
        await ui.capture('pending');
        await dialog.getByRole('button', { name: await ui.t('modelGroups.alignment.undo') }).click();
        await page.locator('[data-model-group-alignment-entry="proposed"]').waitFor();
      } else {
        assert.equal(await dialog.getByText('检查跨端消息').count(), 0);
        await dialog.locator('button[aria-expanded=false]').click();
        await dialog.getByText('检查跨端消息').waitFor();
        await dialog.locator('button[aria-expanded=true]').click();
        await ui.capture('confirmation');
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
