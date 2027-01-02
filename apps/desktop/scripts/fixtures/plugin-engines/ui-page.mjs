export default {
  name: 'plugin-engines',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 640 },
  real: 'ModelSelectorContent, ModelSelector trigger, PluginEnginesSection (available and unknown engines, with unavailable candidates hidden) and the plugin-engine task panel',
  notCovered:
    'Engine processes, ACP sessions, task creation and sending, and the full composer and sidebar',
  cases: {
    'antigravity-custom': { about: 'A custom Gemini connection is named beside the model and uses the Antigravity harness', viewport: { width: 840, height: 600 } },
    'byok-droid-upstream': { about: 'A locked BYOK supplier exposes application guidance for pure and mixed models' },
    'byok-droid-effort': { about: 'Plugin-only enterprise BYOK model uses its catalog reasoning levels' },
    'byok-droid-ready': { about: 'Plugin-only BYOK model: direct engine selection, favorites and the engine options' },
    'byok-droid-not-installed': { about: 'Plugin-only BYOK model: missing Droid CLI and plugin settings action' },
    'byok-droid-not-signed-in': { about: 'BYOK model with a built-in engine: Droid sign-in guidance in the configuration flyout' },
    default: { about: 'New-task picker shows available and unknown engines and hides an unavailable candidate' },
    'antigravity-quota': { about: 'Antigravity engine shows one calm rail quota bar (no red dot), single focused pool in header, calm neutral exhausted sub-lines on limited rows, and single-pool tooltip alongside a single-group plugin engine' },
    'shared-quota': { about: 'An exhausted account cap limits a model with remaining five-hour quota' },
    'scoped-quota': { about: 'The task picker follows the selected model when two different windows share a group name' },
    'draft-selected': { about: 'An engine model is the draft choice: its row carries the selected fill, no built-in model row is selected' },
    'effort-config': { about: 'A plugin engine model with reasoning levels: level at the row end and its configuration flyout with the level slider' },
    'agent-modes': { about: 'Permission menu of an engine whose agent publishes its own modes: the agent modes in its order, then Full access', viewport: { width: 560, height: 640 } },
    'task-icons': { about: 'Sidebar task identity: grey while idle and original colours while breathing', viewport: { width: 320, height: 200 } },
    task: { about: 'Task running on a plugin engine: trigger shows engine · model · level; the panel lists only that engine' },
    'quick-draft': { about: 'Composer draft on an Antigravity model: the row-end level opens the level slider, and moving it changes the draft level' },
    'quick-task': { about: 'Composer task running on Antigravity: the effort button beside the model pill changes the task level; the engine panel is as wide as the unified panel' },
    'task-engine-gone': { about: 'The plugin providing the task engine was removed: generic engine label and built-in models for switching' },
  },
  async check(page, ui) {
    if (ui.case === 'antigravity-custom') {
      const trigger = page.getByRole('button', { name: /Gemini Neon/ });
      if (ui.role === 'after') {
        await trigger.getByText('Orchid API', { exact: true }).waitFor();
        if (!(await trigger.getAttribute('aria-label'))?.includes('Antigravity · Orchid API · Gemini Neon'))
          throw new Error('The model trigger must identify the harness, provider and model');
      }
      await trigger.click();
      await page.locator('[data-rail-item="provider:orchid"]').click();
      const row = page.getByRole('option', { name: /Gemini Neon/ });
      await row.hover();
      if (ui.role === 'after') await row.locator('[data-unified-triple]').getByText('Antigravity', { exact: true }).waitFor();
      await ui.capture('provider-row');
      await row.locator('[data-row-customize]').click();
      const harness = page.locator('[data-engine-capsule="acp:_root__cindy-antigravity-acp:agy"][aria-pressed="true"]');
      await harness.waitFor();
      if (ui.role === 'after' && (await harness.innerText()).trim() !== 'Antigravity')
        throw new Error('The routed harness should show its engine name');
      return;
    }
    if (ui.case === 'byok-droid-upstream') {
      await page.locator('[data-rail-item="all"]').click();
      const row = page.getByRole('option', { name: /Sonnet 5.5 · Droid/ });
      await row.waitFor();
      await ui.capture('locked-all-models');
      await page.locator('[data-rail-item="provider:byok-acme"]').click();
      const list = page.getByRole('listbox');
      await list.locator('[data-upstream-application-guide="group"]').waitFor();
      if (await list.locator('[data-upstream-application-guide="row"]').count())
        throw new Error('The supplier tab already shows the application action');
      await ui.capture('locked-supplier-tab');
      await row.click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByText(await ui.t('newChat.modelSelector.upstreamApplication.pluginPreparation')).waitFor();
      await ui.capture('locked-plugin-only-guide');
      await dialog.getByRole('button', { name: await ui.t('newChat.modelSelector.upstreamApplication.dismiss') }).click();
      await page.getByRole('option', { name: /^Sonnet 5.5(?! · Droid)/ }).click();
      await dialog.getByText(await ui.t('newChat.modelSelector.upstreamApplication.pluginPreparationMixed')).waitFor();
      await ui.capture('locked-mixed-model-guide');
      return;
    }
    if (ui.case.startsWith('byok-droid-')) {
      await page.locator('[data-rail-item="all"]').click();
      const catalog = page.getByRole('group', { name: 'Acme BYOK', exact: true });
      const modelRows = catalog.getByRole('option');
      const first = modelRows.filter({ hasText: 'Sonnet 5.5 · Droid' });
      const second = modelRows.filter({ hasText: 'Haiku · Droid' });
      await first.getByText('claude-sonnet-droid').waitFor();
      await second.getByText('claude-haiku-droid').waitFor();
      await first.locator('[data-price-tier]').getByText('¥', { exact: true }).waitFor();
      await second.getByText(await ui.t('newChat.modelSelector.pricing.free')).waitFor();
      if (await modelRows.count() !== 3) throw new Error('Expected one group of three Acme BYOK models');
      if (ui.case === 'byok-droid-ready') {
        await first.hover();
        await ui.capture('provider-group');
        await first.click();
        if (ui.role === 'before') {
          await page.getByRole('button', { name: 'Factory Droid', exact: true }).waitFor();
          await ui.capture('select-model');
          return;
        }
        await first.locator('xpath=self::*[@aria-selected="true"]').waitFor();
        await ui.capture('select-model');
        await first.hover();
        await first.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.addFavorite') }).click();
        await page.locator('[data-picker-sub-tab=":favorites"]').click();
        const favorite = page.getByRole('option').filter({ hasText: 'Sonnet 5.5 · Droid' });
        await favorite.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.removeFavorite') }).waitFor();
        await favorite.locator('xpath=self::*[@aria-selected="true"]').waitFor();
        await ui.capture('favorites');
        return;
      }
      await ui.capture('provider-group');
      if (ui.case === 'byok-droid-effort') {
        await first.hover();
        await first.locator('[data-row-customize]').click();
        const slider = page.getByRole('slider');
        await slider.waitFor();
        if (await slider.getAttribute('aria-valuetext') !== await ui.t('effortLevels.high')) {
          throw new Error('The BYOK model must use its catalog default');
        }
        await ui.capture('byok-default-effort');
        await slider.press('End');
        if (await slider.getAttribute('aria-valuetext') !== await ui.t('effortLevels.max')) {
          throw new Error('The BYOK model must accept another catalog level');
        }
        await ui.capture('byok-max-effort');
        return;
      }
      if (ui.case === 'byok-droid-not-signed-in') {
        const row = modelRows.filter({ has: page.getByText('Sonnet 5.5', { exact: true }) });
        await row.hover();
        await row.locator('[data-row-customize]').click();
      } else {
        await first.click();
      }
      const droid = page.getByRole('group', { name: 'Factory Droid', exact: true });
      const engine = droid.getByRole('button', { name: 'Factory Droid', exact: true });
      if (!(await engine.isDisabled()) || !(await engine.locator('img').isVisible()))
        throw new Error('Droid must have its own disabled engine row and plugin icon');
      const action = droid.getByRole('button', { name: await ui.t('pluginUi.settings'), exact: true });
      await action.waitFor();
      const reason = ui.case === 'byok-droid-not-installed' ? '未找到 Droid' : 'Droid 尚未登录';
      if (!(await droid.getByText(reason, { exact: false }).isVisible())) throw new Error('Droid’s reason is not visible');
      const box = await action.boundingBox();
      const width = await page.evaluate(() => window.innerWidth);
      if (!box || box.height < 36 || box.width < 36 || box.x < 0 || box.x + box.width > width)
        throw new Error(`Plugin settings click target is too small or clipped: ${JSON.stringify(box)}`);
      if (await page.getByRole('option', { name: 'Factory Droid' }).count())
        throw new Error('Droid is unavailable and must not be selectable');
      await ui.capture('unavailable');
      return;
    }
    if (ui.case === 'quick-draft' || ui.case === 'quick-task') {
      const menu = page.locator('[data-effort-quick-menu]');
      const high = await ui.t('effortLevels.high');
      const xhigh = await ui.t('effortLevels.xhigh');
      const raise = async () => {
        await menu.waitFor();
        const slider = menu.locator('[role="slider"]');
        const before = await slider.getAttribute('aria-valuetext');
        if (before !== high) throw new Error(`level should start at high, got ${before}`);
        await ui.capture('level-menu');
        await slider.focus();
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          ([sel, label]) => document.querySelector(sel)?.getAttribute('aria-valuetext') === label,
          ['[data-effort-quick-menu] [role="slider"]', xhigh],
        );
        if (await menu.getByRole('radio').count() !== 0) throw new Error('plugin engines have no speed row');
      };
      if (ui.case === 'quick-task') {
        await page.locator('[data-composer-effort-trigger]').click();
        await raise();
        await ui.capture('level-raised');
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
        if (!(await page.locator('[data-composer-effort-trigger]').innerText()).includes(xhigh)) {
          throw new Error('the effort button should show the raised level');
        }
        const trigger = page.locator('[data-plugin-engine-trigger]').locator('xpath=..');
        await trigger.click();
        const panel = page.locator('[data-plugin-engine-session-panel]');
        await panel.waitFor();
        const width = Math.round((await panel.boundingBox())?.width ?? 0);
        if (width !== 460) throw new Error(`plugin engine task panel should be 460px wide, got ${width}`);
        if (await panel.locator('[data-model-quick-config] [role="slider"]').count() !== 0) throw new Error('the task panel footer has no slider');
        await ui.capture('task-panel');
        return;
      }
      const row = page.locator('[data-plugin-engine-model="acp-plugin:_root__cindy-antigravity-acp:agy#gemini-4-neon"]').first();
      await row.hover();
      await row.locator('[data-row-quick-config]').click();
      await raise();
      await row.locator('[data-plugin-engine-effort="xhigh"]').waitFor();
      if (await page.locator('[data-model-quick-config] [role="slider"]').count() !== 0) throw new Error('the panel footer has no slider');
      await ui.capture('level-raised');
      return;
    }
    if (ui.case === 'scoped-quota') {
      const trigger = page.locator('[data-plugin-engine-trigger]').locator('xpath=..');
      const header = page.locator('[data-plugin-engine-quota]');
      const weekly = await ui.t('quotaCard.weeklyLabel');
      const short = await ui.t('quotaCard.fiveHourLabel');
      const checkQuota = async (name, expected, excluded) => {
        await trigger.click();
        await header.click();
        const details = page.getByRole('tooltip').filter({ hasText: expected });
        await details.waitFor();
        if (ui.role !== 'before' && (await details.textContent()).includes(excluded))
          throw new Error(`Unexpected ${excluded} window for ${name}`);
        await ui.capture(name);
      };
      await checkQuota('gemini', weekly, short);
      await page.getByRole('option').getByText('Claude Sonnet 5.5', { exact: true }).click();
      await header.waitFor({ state: 'hidden' });
      await checkQuota('claude', short, weekly);
      await page.getByRole('option').getByText('Gemini 4 Neon', { exact: true }).click();
      await header.waitFor({ state: 'hidden' });
      await checkQuota('gemini-again', weekly, short);
      return;
    }
    if (ui.case === 'shared-quota') {
      await page.getByRole('button', { name: 'Antigravity', exact: true }).click();
      const header = page.locator('[data-plugin-engine-quota-group="label:gemini models"]');
      const model = page.getByRole('option', { name: /Gemini 4 Neon/ });
      await header.waitFor();
      if (ui.role !== 'before') {
        const weekly = await ui.t('quotaCard.weeklyLabel');
        await header.locator('[data-quota-warning]').filter({ hasText: weekly }).waitFor();
        await model.locator('[data-plugin-model-exhausted]').filter({ hasText: weekly }).waitFor();
      }
      await ui.capture('shared-weekly-limit');
      await header.click();
      await page.getByRole('tooltip').filter({ hasText: '90%' }).waitFor();
      await ui.capture('gemini-details');
      return;
    }
    if (ui.case === 'antigravity-quota') {
      const agyQuota = page.locator('[data-plugin-engine-quota="acp-plugin:_root__cindy-antigravity-acp:agy"]');
      await agyQuota.waitFor();
      const groupParts = agyQuota.locator('[data-plugin-engine-quota-group]');
      if ((await groupParts.count()) !== 1) {
        throw new Error(`expected 1 focused Antigravity quota pool in header, found ${await groupParts.count()}`);
      }
      const agyTab = page.getByRole('button', { name: 'Antigravity', exact: true });
      const railBars = agyTab.locator('[data-weekly-remaining]');
      if ((await railBars.count()) !== 1) {
        throw new Error(`expected 1 single rail quota bar for Antigravity, found ${await railBars.count()}`);
      }
      if ((await agyTab.locator('[data-quota-warning="limited"]').count()) !== 0) {
        throw new Error('Antigravity rail tab should not show a red exhausted warning dot');
      }
      await ui.capture('antigravity-all');
      await agyTab.click();
      if ((await agyTab.getAttribute('aria-pressed')) !== 'true') {
        throw new Error('Antigravity rail tab did not activate');
      }
      await page.locator('[data-plugin-model-exhausted]').first().waitFor();
      await ui.capture('antigravity-tab');
      await agyQuota.click();
      const tooltip = page.getByRole('tooltip').filter({ hasText: 'Gemini' });
      await tooltip.waitFor();
      if ((await tooltip.textContent())?.includes('Claude')) {
        throw new Error('Gemini focused tooltip must not show unrelated Claude & GPT pool');
      }
      await ui.capture('antigravity-details');
      return;
    }
    if (ui.case === 'agent-modes') {
      await page.getByRole('button').first().click();
      const labels = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'];
      for (const id of labels) await page.getByText(await ui.t(`newChat.permissionSelector.modes.acp.${id}.label`), { exact: true }).last().waitFor();
      await ui.capture('menu');
      return;
    }
    if (ui.case === 'task-icons') {
      const icons = page.locator('[data-task-icons]');
      await icons.locator('[data-plugin-icon="silhouette"]').nth(1).waitFor();
      await icons.locator('.session-status-breathing [data-plugin-icon="original"]').waitFor();
      if ((await icons.locator('img').count()) !== 1) {
        throw new Error('only the running plugin task should show the original icon');
      }
      await ui.capture('icons');
      return;
    }
    if (ui.case.startsWith('task')) {
      const trigger = page.locator('[data-plugin-engine-trigger]').locator('xpath=..');
      await trigger.waitFor();
      const text = await trigger.textContent();
      if (/Claude|Codex/.test(text ?? '')) throw new Error(`plugin engine task trigger names a built-in Harness: ${text}`);
      await ui.capture('trigger');
      await trigger.click();
      if (ui.case === 'task-engine-gone') {
        await page.getByText('Opus 5', { exact: true }).first().waitFor();
      } else {
        await page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') }).waitFor();
        await page.getByText('OpenCode Small').waitFor();
      }
      await ui.capture('panel');
      return;
    }
    const group = page.getByRole('group', { name: await ui.t('newChat.pluginEngines.group') });
    await group.waitFor();
    if (ui.case === 'effort-config') {
      const row = page.locator('[data-plugin-engine-model="acp-plugin:opencode-plugin:opencode#oc-large"]').first();
      await row.scrollIntoViewIfNeeded();
      if ((await row.locator('[data-plugin-engine-effort]').getAttribute('data-plugin-engine-effort')) !== 'max') {
        throw new Error('plugin engine row does not show the chosen level');
      }
      await row.hover();
      await row.locator('[data-row-customize]').click();
      await page.locator('[data-plugin-engine-config] [role="slider"]').waitFor();
      await ui.capture('effort-flyout');
      return;
    }
    const unavailable = page.locator('[data-plugin-engine="acp-plugin:gemini-plugin:gemini"]');
    const unavailableTab = page.getByRole('button', { name: 'Gemini CLI', exact: true });
    if (await unavailable.count() || await unavailableTab.count()) {
      throw new Error('unavailable plugin engine remains in the model list or source rail');
    }
    await group.scrollIntoViewIfNeeded();
    await ui.capture('engines');
    const tab = page.getByRole('button', { name: 'DeepSeek Harness', exact: true });
    if ((await tab.locator('img').count()) !== 1) throw new Error('engine rail tab does not show the plugin icon');
    await tab.click();
    if ((await tab.getAttribute('aria-pressed')) !== 'true') throw new Error('engine rail tab did not activate');
    const list = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
    if ((await list.getByText('Opus 5').count()) !== 0) throw new Error('engine tab still lists built-in models');
    if ((await list.getByText('OpenCode Large').count()) !== 0) throw new Error('engine tab lists another engine');
    await ui.capture('engines-tab');
  },
};
