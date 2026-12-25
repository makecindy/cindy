import assert from 'node:assert/strict';

export default {
  name: 'model-quick-config',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'ModelSelector, UnifiedModelPanel, UnifiedModelRow, EffortQuickMenu, EffortSlider, SegmentedControl, UnifiedQuickConfigFooter (left entry), MorphPopover, themes and translations',
  notCovered: 'Real accounts, live session writes and remote device-link reads; the catalog and the remote device list are fixture data, unit tests cover the write paths',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => window.__uiPage.ctx.data.devices ?? null;`,
    },
  },
  cases: {
    default: { about: 'Codex model with Ultrafast: effort button opens the slider + three speeds; row marks open the same menu' },
    'glm-codex': { about: '百炼 GLM-5.4 · Codex 推理档位', data: { providerId: 'token-plan', modelId: 'glm-5.4', engine: 'codex', effort: 'high' }, viewport: { width: 440, height: 320 } },
    'glm-claude': { about: '百炼 GLM-5.4 · Claude Code 推理档位', data: { providerId: 'token-plan', modelId: 'glm-5.4', engine: 'cc', effort: 'high' }, viewport: { width: 440, height: 320 } },
    'glm-codex-disabled': { about: '百炼 GLM-5.4 · Codex 上游明确不支持推理', data: { providerId: 'token-plan', modelId: 'glm-5.4', engine: 'codex', effort: 'high', noReasoning: true }, viewport: { width: 440, height: 320 } },
    'glm-claude-disabled': { about: '百炼 GLM-5.4 · Claude Code 上游明确不支持推理', data: { providerId: 'token-plan', modelId: 'glm-5.4', engine: 'cc', effort: 'high', noReasoning: true }, viewport: { width: 440, height: 320 } },
    narrow: { about: 'Narrowest window (348px): both menus stay inside the window', viewport: { width: 348, height: 620 } },
    'fast-only': { about: 'A model with plain Fast: two speeds', data: { providerId: 'openai', modelId: 'gpt-5.5', effort: 'high' } },
    'max-tier': { about: 'Opus 5 at max: the purple top tier, no speed row', data: { providerId: 'anthropic', modelId: 'claude-opus-5', engine: 'cc', effort: 'max' } },
    remote: { about: 'Remote control: the computer name replaces 配置模型 in the footer', data: { device: 'Mac Studio', devices: [{ deviceId: 'studio', name: 'Mac Studio', online: true }] } },
  },
  async check(page, ui) {
    const modelTrigger = page.locator('[data-quick-trigger] button').first();
    const effortTrigger = page.locator('[data-composer-effort-trigger]');
    const menu = page.locator('[data-effort-quick-menu]');
    const panel = page.locator('[data-unified-model-panel]');
    const inWindow = async (locator, what) => {
      const box = await locator.boundingBox();
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5,
        `${what} ${JSON.stringify(box)} leaves the window`);
    };

    if (ui.data.providerId === 'token-plan') {
      await modelTrigger.waitFor();
      if (ui.data.noReasoning && ui.role !== 'before') {
        assert.equal(await effortTrigger.count(), 0);
        return;
      }
      if (ui.role !== 'before' || await effortTrigger.isVisible()) {
        await effortTrigger.click();
        await inWindow(menu, 'GLM effort menu');
        const slider = menu.getByRole('slider');
        assert.equal(await slider.getAttribute('aria-valuemax'), '2');
        for (const [key, value] of [['Home', 'low'], ['ArrowRight', 'high'], ['End', 'max']]) {
          await slider.press(key);
          await menu.locator(`[data-effort-quick-value="${value}"]`).waitFor();
        }
      }
      return;
    }

    if (!ui.data.device) {
      await effortTrigger.click();
      await menu.waitFor();
      await inWindow(menu, 'effort menu');
      const slider = menu.getByRole('slider');
      const before = Number(await slider.getAttribute('aria-valuenow'));
      await slider.focus();
      await slider.press(before > 0 ? 'ArrowLeft' : 'ArrowRight');
      await page.waitForFunction(([value]) =>
        document.querySelector('[data-effort-quick-menu] [role="slider"]')?.getAttribute('aria-valuenow') !== value, [String(before)]);
      assert.ok(await menu.isVisible(), 'changing the level keeps the menu open');
      await slider.press('End');
      await ui.capture('effort-menu');
      if (ui.case === 'default' || ui.case === 'fast-only') {
        const speeds = menu.getByRole('radio');
        assert.equal(await speeds.count(), ui.case === 'default' ? 3 : 2);
        await speeds.last().click();
        await page.waitForFunction(() =>
          document.querySelector('[data-effort-quick-menu] [role="radio"]:last-of-type')?.getAttribute('aria-checked') === 'true');
        assert.ok(await menu.isVisible(), 'changing the speed keeps the menu open');
        await ui.capture('speed');
      } else if (ui.case === 'max-tier') {
        assert.equal(await menu.getByRole('radio').count(), 0, 'no speed row for a model without Fast');
      }
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
    }

    await modelTrigger.click();
    await panel.waitFor();
    const footer = page.locator('[data-model-quick-config]');
    assert.equal(await footer.getByRole('slider').count(), 0, 'the footer has no slider');
    assert.equal(await footer.locator('[data-quick-config-controls]').count(), 0, 'the footer has no Harness / speed controls');
    if (ui.data.device) {
      assert.ok((await footer.locator('[data-quick-config-device]').innerText()).length > 0);
      await ui.capture('remote');
      return;
    }
    const allTab = panel.locator('[data-rail-item="all"]');
    if ((await allTab.count()) > 0 && (await allTab.getAttribute('aria-pressed')) !== 'true') {
      await allTab.click();
    }
    const row = page.locator('[data-unified-anchor="model::relay::gpt-5.6"]');
    await row.hover();
    await ui.capture('row-hover');
    await row.locator('[data-row-quick-config]').click();
    await menu.waitFor();
    await inWindow(menu, 'row menu');
    assert.ok(await panel.isVisible(), 'opening the row menu keeps the panel open');
    assert.notEqual(await row.getAttribute('data-model-selected'), 'true', 'opening the row menu does not select the row');
    const rowSlider = menu.getByRole('slider');
    await rowSlider.focus();
    await rowSlider.press('End');
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      return node?.getAttribute('aria-valuenow') === node?.getAttribute('aria-valuemax');
    });
    assert.ok(await panel.isVisible(), 'changing a row level keeps the panel open');
    await ui.capture('row-menu');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await panel.isVisible(), 'Escape closes only the row menu');
    const rowQuickBtn = row.locator('[data-row-quick-config]');
    const btnBox = await rowQuickBtn.boundingBox();
    assert.ok(btnBox, 'row quick config button should have a bounding box');
    const startX = btnBox.x + btnBox.width / 2;
    const startY = btnBox.y + btnBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.waitForTimeout(230);
    await menu.waitFor();
    assert.equal(await rowQuickBtn.getAttribute('data-scrubbing'), 'true', 'row button enters scrubbing on long-press');
    await page.mouse.move(startX - 96, startY, { steps: 6 });
    const draggedVal = await menu.locator('[data-effort-quick-value]').getAttribute('data-effort-quick-value');
    assert.ok(draggedVal && draggedVal !== 'high', `expected scrubbing left to change effort preview, got ${draggedVal}`);
    await page.mouse.up();
    await menu.waitFor({ state: 'detached' });
    assert.ok(await panel.isVisible(), 'releasing row effort drag keeps the model panel open');
    assert.notEqual(await row.getAttribute('data-model-selected'), 'true', 'releasing row effort drag does not select the row');
    await row.hover();
    await row.locator('[data-row-customize]').click();
    const flyout = page.locator('[data-testid="unified-model-config-flyout"]');
    await flyout.waitFor();
    assert.equal(await flyout.locator('[data-effort-quick-menu]').getByRole('slider').count(), 1, 'settings flyout has the slider');
    assert.ok(await flyout.getByRole('radio').count() >= 2, 'settings flyout can change the speed');
    await flyout.getByRole('radio').last().click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="unified-model-config-flyout"] [role="radio"]:last-of-type')?.getAttribute('aria-checked') === 'true');
    assert.ok(await panel.isVisible(), 'changing the speed in settings keeps the panel open');
    await ui.capture('row-settings');
    await page.keyboard.press('Escape');
    await flyout.waitFor({ state: 'detached' });
    await row.getByText('GPT-5.6', { exact: true }).click();
    await panel.waitFor({ state: 'detached' });
    await ui.capture('picked');
  },
};
