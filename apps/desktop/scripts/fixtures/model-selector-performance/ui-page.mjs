import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

export default {
  name: 'model-selector-performance', entry: './fixture.tsx',
  viewport: { width: 1100, height: 800 },
  real: 'Production ModelSelector, UnifiedModelPanel/Row, MorphPopover, fonts and themes',
  notCovered: 'Real accounts, network discovery, whole-app load, macOS native input and GPU presentation',
  cases: {
    recommendations: {
      about: 'An existing task keeps every provider intact in All and can hide the Recommended tab',
      viewport: { width: 560, height: 560 },
      data: { count: 4, recommendations: true },
    },
    'groups-unused': { about: 'No configured modes: no model-groups rail entry', data: { count: 20, groups: false } },
    'groups-configured': { about: 'Configured mode: model-groups rail remains usable', data: { count: 20, groups: true } },
    'groups-other-computer': { about: "Another computer's modes in its own cell, chosen mode in the trigger", data: { count: 20, groups: true, device: 'short', selected: true } },
    'groups-other-computer-long': { about: 'Long computer and mode names in that cell', data: { count: 20, groups: true, device: 'long' } },
    default: { about: '20 models; open All, then filter OpenAI with the hidden width probe', data: { count: 20 } },
    large: { about: '200 models across two engines', data: { count: 200 } },
    stress: { about: '600 models across two engines', data: { count: 600 } },
    scale: { about: '2,000 models across two engines', data: { count: 2000 } },
    'opening-click': { about: 'Click the same visible model coordinates across two opening frames', data: { count: 20 } },
    keyboard: { about: 'A selected model deep in a long list, keyboard traversal and Chinese search', data: { count: 200, keyboard: true } },
    threshold: { about: 'Favoriting from an open configuration keeps the anchor when crossing the virtualization threshold', data: { count: 79 } },
    'offline-favorites': { about: 'Tab reaches a selectable model below a viewport of unavailable remote favorites', data: { count: 200, offlineFavorites: true } },
    'offline-favorites-readable': { about: 'The field picker (settings width rule) retains keyboard access below unavailable remote favorites', data: { count: 200, offlineFavorites: true, readable: true } },
    'offline-favorites-removal': { about: 'Removing a focused favorite leaves focus at the visible list', data: { count: 200, offlineFavorites: true, removeFavorite: true } },
    'offline-favorites-immediate-removal': { about: 'Removing a favorite before the next scroll event keeps focus in view', data: { count: 200, offlineFavorites: true, removeFavorite: true, immediateRemoval: true } },
    'compaction-switch': { about: 'A model selection waiting for compaction closes the picker and shows progress', data: { compactionSwitch: true } },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => document.fonts.ready);
    const trigger = page.locator('[data-perf-trigger] button').first();
    if (ui.data.recommendations) {
      await trigger.click();
      await page.locator('[data-rail-item="all"]').click();
      const list = page.getByRole('listbox');
      const recommended = page.locator('[data-picker-sub-tab=":recommended"]');
      await list.locator('[data-unified-anchor="model::openai::openai-model-0"]').waitFor();
      await page.mouse.move(0, 0);
      await ui.capture('all');
      if (ui.role === 'before') return;
      const toggle = page.getByRole('switch', { name: await ui.t('newChat.modelSelector.unified.showRecommendedTab') });
      const providers = () => list.locator('[data-group-provider]').evaluateAll(nodes => nodes.map(node => node.dataset.groupProvider));
      assert.deepEqual(await providers(), ['anthropic', 'openai']);
      assert.equal(await list.getByRole('option').count(), 4);
      await recommended.click();
      await page.mouse.move(0, 0);
      assert.equal(await list.getByRole('option').count(), 2);
      assert.equal(await list.getByRole('option').first().getAttribute('data-model-selected'), 'true');
      await ui.capture('recommended');
      await toggle.click();
      await page.mouse.move(0, 0);
      assert.equal(await recommended.count(), 0);
      assert.deepEqual(await providers(), ['anthropic', 'openai']);
      assert.equal(await list.getByRole('option').count(), 4);
      await ui.capture('hidden');
      await toggle.click();
      await recommended.waitFor();
      return;
    }
    if (ui.case === 'opening-click') {
      const point = await trigger.evaluate(button => new Promise((resolve, reject) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => {
          controller.abort();
          reject(new Error('Model panel did not start its opening fade'));
        }, 5000);
        document.addEventListener('transitionrun', event => {
          const panel = event.target;
          if (!panel.matches('[data-morph-side][data-state="open"]') || event.propertyName !== 'opacity') return;
          controller.abort();
          clearTimeout(timeout);
          try {
            const transitions = panel.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition);
            if (!transitions.some(a => a.effect.target === panel && a.transitionProperty === 'opacity')) {
              throw new Error('Expected the opening fade to be active');
            }
            for (const animation of transitions) {
              animation.pause();
              animation.currentTime = 85;
            }
            const row = panel.querySelector('[role="option"][data-unified-anchor="model::openai::openai-model-1"]');
            const rect = row.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            if (!row.contains(document.elementFromPoint(x, y))) throw new Error('Model row is outside the visible menu');
            for (const animation of transitions) animation.currentTime = 145;
            if (!row.contains(document.elementFromPoint(x, y))) throw new Error('Model row moved away from the click');
            resolve({ x, y });
          } catch (error) {
            reject(error);
          }
        }, { signal: controller.signal });
        button.click();
      }));
      await page.mouse.click(point.x, point.y);
      await trigger.getByText('GPT Model 1 Coding', { exact: true }).waitFor();
      await page.getByRole('listbox').waitFor({ state: 'hidden' });
      return;
    }
    if (ui.data.compactionSwitch) {
      const list = page.getByRole('listbox');
      const progress = ui.role === 'before' ? null
        : page.getByText(await ui.t('newChat.chatInput.agentSwitch.waitingForCompaction'));
      await trigger.click();
      await list.getByRole('option', { name: /Claude Model 0 Coding/ }).click();
      if (progress) {
        await list.waitFor({ state: 'hidden' });
        await progress.waitFor();
      } else {
        await list.getByRole('option', { name: /Claude Model 0 Coding/ }).and(page.locator('[aria-disabled="true"]')).waitFor();
      }
      await ui.capture('switch-waiting');
      await page.getByRole('button', { name: 'Finish compaction' }).click();
      await list.waitFor({ state: 'hidden' });
      await trigger.getByText('Claude Model 0 Coding').waitFor();
      await progress?.waitFor({ state: 'hidden' });
      return;
    }
    if (ui.data.offlineFavorites) {
      const list = page.getByRole('listbox');
      const scroller = page.locator('[data-model-list-scroll]');
      await trigger.click();
      const search = page.getByPlaceholder(await ui.t('newChat.modelSelector.search.placeholderAll'));
      await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label,
        await search.getAttribute('aria-label'));
      await list.locator('[data-unified-anchor^="fav::"][aria-disabled="true"]').first().waitFor();
      const before = await scroller.evaluate(el => {
        const viewport = el.getBoundingClientRect();
        const rows = [...el.querySelectorAll('[data-unified-anchor]')];
        const visible = rows.filter(row => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > viewport.top && rect.top < viewport.bottom;
        });
        return { visibleCount: visible.length, allUnavailable: visible.every(row => row.getAttribute('aria-disabled') === 'true') };
      });
      assert.ok(before.visibleCount > 0 && before.allUnavailable,
        `Expected a viewport of unavailable favorites: ${JSON.stringify(before)}`);
      await search.focus();
      await page.keyboard.press('Tab');
      const activeModel = () => page.evaluate(() => document.activeElement?.getAttribute('data-unified-anchor'));
      const first = await activeModel();
      if (ui.data.removeFavorite) {
        assert.ok(first?.startsWith('fav::'), 'Tab did not focus the available favorite');
        const favorite = list.locator(`[data-unified-anchor="${first}"]`);
        const remove = favorite.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.removeFavorite'), exact: true });
        if (ui.data.immediateRemoval) {
          await page.evaluate(() => new Promise(requestAnimationFrame));
          const offset = await remove.evaluate(button => {
            const scroll = button.closest('[data-model-list-scroll]');
            const previous = scroll.scrollTop;
            scroll.scrollTop = 0;
            button.click();
            return previous;
          });
          assert.ok(offset > 0, 'Tab did not scroll to the focused favorite');
        } else {
          await scroller.evaluate(el => { el.scrollTop = 0; });
          await list.locator('[data-unified-anchor^="fav::"][aria-disabled="true"]').first().waitFor();
          await remove.evaluate(button => button.click());
        }
        await favorite.waitFor({ state: 'detached' });
        assert.equal(await list.evaluate(el => el === document.activeElement), true, 'Focus moved to an offscreen model after removal');
        await page.keyboard.press('Tab');
        assert.ok((await activeModel())?.startsWith('model::'), 'Tab could not move from the recovered list focus to a selectable model');
        return;
      }
      assert.ok(first?.startsWith('model::'), 'Tab skipped all selectable model rows');
      const entryScroll = await scroller.evaluate(el => {
        const viewport = el.getBoundingClientRect();
        const focused = document.activeElement.getBoundingClientRect();
        return { offset: el.scrollTop, height: el.clientHeight,
          rowVisible: focused.bottom > viewport.top && focused.top < viewport.bottom };
      });
      assert.equal(entryScroll.rowVisible, true, 'Tab did not scroll the focused model into view');
      await ui.capture('keyboard-after-disabled-favorites');
      await page.keyboard.press('End');
      await page.waitForFunction(previous => {
        const active = document.activeElement?.getAttribute('data-unified-anchor');
        return active?.startsWith('model::') && active !== previous;
      }, first, { timeout: 2_000 });
      assert.ok(await scroller.evaluate(el => el.scrollTop) > entryScroll.offset + entryScroll.height,
        'End did not scroll beyond the entry viewport');
      await page.keyboard.press('Home');
      await page.waitForFunction(expected => document.activeElement?.getAttribute('data-unified-anchor') === expected, first, { timeout: 2_000 });
      await page.keyboard.press('Shift+Tab');
      assert.equal(await search.evaluate(el => el === document.activeElement), true, 'Shift+Tab could not return to the search field');
      await page.keyboard.press('Tab');
      assert.ok((await activeModel())?.startsWith('model::'), 'Tab could not reenter the list');
      const focusedInList = () => page.evaluate(() => !!document.activeElement?.closest('[role="listbox"]'));
      for (let index = 0; index < 4 && await focusedInList(); index++) {
        await page.keyboard.press('Tab');
      }
      assert.equal(await focusedInList(), false, 'Tab could not leave the list');
      return;
    }
    if (ui.case === 'keyboard' || ui.case === 'threshold') {
      const search = page.getByPlaceholder(await ui.t('newChat.modelSelector.search.placeholderAll'));
      const list = page.getByRole('listbox');
      const scroller = page.locator('[data-model-list-scroll]');
      const row = (id) => list.locator(`[data-unified-anchor="model::openai::openai-model-${id}"]`);
      const assertFocused = async (locator) => assert.equal(
        await locator.evaluate(el => el === document.activeElement), true,
        `Expected focus on ${locator}`,
      );
      await trigger.click();
      await search.evaluate(el => new Promise(resolve => {
        if (document.activeElement === el) resolve();
        else el.addEventListener('focus', resolve, { once: true });
      }));
      const config = page.getByTestId('unified-model-config-flyout');
      if (ui.case === 'threshold') {
        await row(0).focus();
        await page.keyboard.press('ArrowLeft');
        await config.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.addFavorite'), exact: true }).click();
        await list.locator('[data-unified-anchor^="fav::"]').waitFor();
        await page.keyboard.press('Escape');
        await config.waitFor({ state: 'detached' });
        await assertFocused(row(0));
        return;
      }
      await row(78).waitFor();
      await page.waitForFunction(() => {
        const selected = document.querySelector('[data-unified-anchor="model::openai::openai-model-78"]');
        const viewport = selected?.closest('[data-model-list-scroll]')?.getBoundingClientRect();
        if (!selected || !viewport?.height) return false;
        const row = selected.getBoundingClientRect();
        const alignment = ((row.top + row.bottom) / 2 - viewport.top) / viewport.height;
        return Math.abs(alignment - 0.35) < 0.06;
      }, undefined, { timeout: 2_000 });
      const openAI = page.getByRole('button', { name: 'OpenAI', exact: true });
      await openAI.click();
      const focusedInList = () => list.evaluate(el => el.contains(document.activeElement));
      for (let i = 0; i < 10 && !(await focusedInList()); i++) {
        await page.keyboard.press('Tab');
      }
      assert.equal(await focusedInList(), true, 'Tab could not enter the model list');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await focusedInList(), false, 'Shift+Tab could not leave the model list');
      await page.keyboard.press('Tab');
      assert.equal(await focusedInList(), true);
      await page.keyboard.press('Home');
      await assertFocused(row(0));
      await page.keyboard.press('End');
      await assertFocused(row(99));
      await page.keyboard.press('ArrowUp');
      await assertFocused(row(98));
      await page.keyboard.press('Home');
      await assertFocused(row(0));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await assertFocused(row(3));
      await page.keyboard.press('ArrowLeft');
      await config.waitFor();
      await ui.capture('keyboard-configuration');
      const flyoutTop = await config.evaluate(el => el.getBoundingClientRect().top);
      await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await row(99).waitFor();
      await page.waitForFunction(top => {
        const flyout = document.querySelector('[data-testid="unified-model-config-flyout"]');
        return flyout && Math.abs(flyout.getBoundingClientRect().top - top) > 20;
      }, flyoutTop, { timeout: 2_000 });
      assert.equal(await config.isVisible(), true, 'Scrolling dismissed the configuration');
      await page.keyboard.press('Escape');
      await config.waitFor({ state: 'detached' });
      await assertFocused(row(3));
      await search.fill('中文目标');
      await row(78).waitFor();
      assert.equal(await list.locator('[data-unified-anchor]').count(), 1);
      await assertFocused(search);
      await page.keyboard.press('Home');
      await assertFocused(search);
      await page.keyboard.press('ArrowLeft');
      assert.equal(await search.evaluate(el => el.selectionStart), 3, 'ArrowLeft left the search field instead of moving its caret');
      await assertFocused(search);
      await page.keyboard.press('Escape');
      await list.waitFor({ state: 'detached' });
      await assertFocused(trigger);
      return;
    }
    if (ui.case.startsWith('groups-')) {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await trigger.click();
      await page.getByRole('listbox').waitFor();
      const rail = page.locator('[data-rail-item="model-groups"]');
      assert.equal(await rail.count(), ui.case === 'groups-unused' ? 0 : 1);
      if (ui.case.startsWith('groups-other-computer')) {
        const cell = page.locator('[data-rail-item="model-groups:desk-2"]');
        await cell.waitFor();
        await cell.click();
        await page.getByText('Review', { exact: true }).waitFor();
        assert.equal(await page.locator('[data-model-group-favorite]').count(), 0);
        assert.equal(await page.locator('[data-model-groups-manage]').count(), 0);
      } else if (ui.case === 'groups-configured') {
        await rail.click();
        await page.getByText('Daily mode', { exact: true }).waitFor();
      }
      await ui.capture('model-groups-visibility');
      return;
    }
    const session = await page.context().newCDPSession(page);
    await session.send('Performance.enable');
    const metrics = async () => Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
    const samples = [];
    const rounds = process.env.CINDY_MODEL_PERF_OUTPUT ? Number(process.env.CINDY_MODEL_PERF_ROUNDS || 14) : 1;
    let shape, allShape;
    const readShape = () => page.evaluate(() => {
      const panel = document.querySelector('[data-morph-side]');
      const sizer = document.querySelector('[data-width-sizer]');
      return { width: panel.getBoundingClientRect().width, height: panel.getBoundingClientRect().height,
        nodes: panel.querySelectorAll('*').length,
        mountedRows: panel.querySelectorAll('[role="listbox"] [data-unified-anchor]').length,
        sizingNodes: sizer?.querySelectorAll('*').length ?? 0,
        sizingRows: sizer?.querySelectorAll('[data-unified-triple]').length ?? 0,
        sizingButtons: sizer?.querySelectorAll('button').length ?? 0 };
    });
    try {
      for (let i = 0; i < rounds; i++) {
        const before = await metrics();
        const timing = await trigger.evaluate(async el => {
          const start = performance.now();
          el.click();
          const visible = await new Promise((resolve, reject) => {
            let frameMs;
            let openingWidth;
            let openingFrameQueued = false;
            const tick = () => {
              if (performance.now() - start > 5000) { reject(new Error('Model panel did not open')); return; }
              const panel = document.querySelector('[data-morph-side]');
              if (panel?.getAttribute('data-state') === 'open') {
                if (!openingFrameQueued) {
                  openingFrameQueued = true;
                  openingWidth = Number.parseFloat(panel.style.width);
                  requestAnimationFrame(() => { frameMs = performance.now() - start; });
                }
                if (panel.querySelector('[role="option"]:not([aria-disabled="true"])')) {
                  const openingWidthInFlight = panel.getAnimations().some(animation =>
                    animation.transitionProperty === 'width' && animation.playState === 'running');
                  requestAnimationFrame(() => resolve({
                    openingWidth, openingWidthInFlight, frameMs, firstRowFrameMs: performance.now() - start,
                  }));
                  return;
                }
              }
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          return visible;
        });
        await page.waitForTimeout(280);
        const after = await metrics();
        allShape = await readShape();
        assert.ok(Math.abs(timing.openingWidth - allShape.width) <= 1,
          `Opening targeted ${timing.openingWidth}px but the list settled at ${allShape.width}px`);
        assert.equal(timing.openingWidthInFlight, false, 'Selectable models moved during the opening transition');
        const filterBefore = await metrics();
        const filterFrameMs = await page.getByRole('button', { name: 'OpenAI', exact: true }).evaluate(async el => {
          const start = performance.now();
          el.click();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return performance.now() - start;
        });
        await page.waitForTimeout(280);
        const filterAfter = await metrics();
        shape = await readShape();
        samples.push({ ...timing, layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
          layoutCount: after.LayoutCount - before.LayoutCount,
          scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
          taskMs: (after.TaskDuration - before.TaskDuration) * 1000,
          filterFrameMs, filterLayoutMs: (filterAfter.LayoutDuration - filterBefore.LayoutDuration) * 1000,
          filterLayoutCount: filterAfter.LayoutCount - filterBefore.LayoutCount,
          filterScriptMs: (filterAfter.ScriptDuration - filterBefore.ScriptDuration) * 1000 });
        if (i < rounds - 1) {
          await page.locator('[data-rail-item="all"]').click();
          await page.waitForTimeout(280);
          const closeBefore = await metrics();
          const closeAction = i % 2 ? 'outside' : 'select';
          if (closeAction === 'outside') await page.mouse.click(3, 3);
          else await page.getByRole('listbox').getByRole('option').nth(1).click();
          await page.locator('[data-morph-side]').waitFor({ state: 'detached' });
          const closeAfter = await metrics();
          Object.assign(samples.at(-1), { closeAction, closeTaskMs: (closeAfter.TaskDuration - closeBefore.TaskDuration) * 1000 });
        }
      }
      if (process.env.CINDY_MODEL_PERF_OUTPUT) {
        appendFileSync(process.env.CINDY_MODEL_PERF_OUTPUT, JSON.stringify({ case: ui.case, theme: ui.theme,
          count: ui.data.count, allShape, shape, cold: samples[0], samples: samples.slice(2) }) + '\n');
      }
      assert.ok(shape.sizingRows <= 1 && shape.sizingNodes < 40,
        `Filtering mounted ${shape.sizingRows} width-probe rows (${shape.sizingNodes} nodes)`);
      assert.equal(shape.sizingButtons, 0, 'Width measurement exposed interactive buttons');
      assert.ok(allShape.mountedRows <= 24 && shape.mountedRows <= 24,
        `Mounted ${allShape.mountedRows} All / ${shape.mountedRows} filtered rows for ${ui.data.count} models`);
      await ui.capture('provider-filter');
      const width = shape.width;
      await page.locator('[data-rail-item="all"]').click();
      await page.waitForTimeout(280);
      const allWidth = await page.locator('[data-morph-side]').evaluate(el => el.getBoundingClientRect().width);
      assert.ok(Math.abs(width - allWidth) <= 1, `Switching rail changed width: ${width} -> ${allWidth}`);
      await ui.capture('all-models');
      await page.keyboard.press('Escape');
      await page.locator('[data-morph-side]').waitFor({ state: 'detached' });
      await trigger.click();
      await page.waitForTimeout(280);
      const initialWidth = (await readShape()).width;
      const search = page.getByPlaceholder(await ui.t('newChat.modelSelector.search.placeholderAll'));
      for (const query of ['Model 0', 'no-match-9403', '']) {
        await search.fill(query);
        await page.waitForTimeout(280);
        const searchWidth = (await readShape()).width;
        assert.ok(Math.abs(searchWidth - initialWidth) <= 1,
          `Search ${JSON.stringify(query)} changed width: ${initialWidth} -> ${searchWidth}`);
        if (query === 'Model 0') await ui.capture('first-search');
      }
      assert.ok(Math.abs(shape.width - allShape.width) <= 1,
        `First provider filter changed width: ${allShape.width} -> ${shape.width}`);
      await page.getByRole('button', { name: await ui.t('newChat.modelSelector.unified.railFavorites'), exact: true }).click();
      await page.waitForTimeout(280);
      assert.ok(Math.abs((await readShape()).width - initialWidth) <= 1,
        `Empty favorites changed width: ${initialWidth} -> ${(await readShape()).width}`);
      await ui.capture('empty-favorites');
      await page.keyboard.press('Escape');
      await page.locator('[data-morph-side]').waitFor({ state: 'detached' });
      await trigger.evaluate(async el => {
        el.click();
        const start = performance.now();
        await new Promise((resolve, reject) => {
          const tick = () => {
            if (document.querySelector('[data-morph-side]')?.getAnimations()
              .some(animation => animation.transitionProperty === 'opacity'
                && animation.playState === 'running')) { resolve(); return; }
            if (performance.now() - start > 5000) { reject(new Error('No opening opacity transition')); return; }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      });
      await page.keyboard.press('Escape');
      await page.locator('[data-morph-side]').waitFor({ state: 'detached' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await trigger.click();
      await page.locator('[data-morph-side][data-state="open"]').waitFor();
      assert.equal(await page.locator('[data-morph-side]').evaluate(el => el.getAnimations()
        .some(animation => animation.transitionProperty === 'opacity' || animation.transitionProperty === 'width')), false);
      await page.keyboard.press('Escape');
      await page.locator('[data-morph-side]').waitFor({ state: 'detached' });
    } finally { await session.detach(); }
  },
};
