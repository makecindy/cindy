import assert from 'node:assert/strict';

// Reasoning effort + speed from one small menu, reached two ways: the effort button beside the
// composer model pill, and the trailing effort mark of every row in the model panel. Clicking a
// row selects it and closes the panel; the panel footer only keeps its left entry.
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

    // ── Effort button beside the model pill ──────────────────────────────────
    // Remote control in this fixture has no local effort button; the panel part still applies.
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

    // ── Model panel ──────────────────────────────────────────────────────────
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
    // A row's trailing effort mark opens the same menu without selecting the row or closing the panel.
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
    // Escape closes the small menu first, the panel stays.
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await panel.isVisible(), 'Escape closes only the row menu');
    // The row's settings flyout carries the same slider + speed control.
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
    // One click on a row selects it and closes the panel.
    await row.getByText('GPT-5.6', { exact: true }).click();
    await panel.waitFor({ state: 'detached' });
    await ui.capture('picked');
  },
};
