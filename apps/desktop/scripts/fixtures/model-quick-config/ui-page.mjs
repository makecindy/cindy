import assert from 'node:assert/strict';

// Quick-config footer of the composer model panel: Harness · tier-coloured mini slider · speed,
// single click keeps the panel open, double-click closes, remote computer name on the left.
// The panel has no fixed width (300–460px), so the footer must fit both extremes in every language.
export default {
  name: 'model-quick-config',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'ModelSelector, UnifiedModelPanel, UnifiedQuickConfigFooter, EffortSlider (mini), Harness and speed menus, MorphPopover, themes and translations',
  notCovered: 'Real accounts, live session writes and remote device-link reads; the catalog and the remote device list are fixture data, unit tests cover the write paths',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => window.__uiPage.ctx.data.devices ?? null;`,
    },
  },
  cases: {
    default: { about: 'Codex model with Ultrafast: engine mark, slider and speed menu; 配置模型 on the left' },
    narrow: { about: 'Narrowest panel (300px): 配置模型 folds to an icon before the slider shrinks', viewport: { width: 348, height: 620 } },
    wide: { about: 'Long model names widen the panel to its 460px cap', data: { long: true } },
    'two-engines': { about: 'A model on two engines: the engine menu lists both and switching sticks', data: { providerId: 'relay', modelId: 'gpt-5.6', engine: 'codex' } },
    'max-tier': { about: 'Opus 5 at max: the purple top tier', data: { providerId: 'anthropic', modelId: 'claude-opus-5', engine: 'cc', effort: 'max' } },
    remote: { about: 'Remote control: the computer name replaces 配置模型', data: { device: 'Mac Studio', devices: [{ deviceId: 'studio', name: 'Mac Studio', online: true }] } },
    'remote-offline-long': { about: 'Long offline computer name in the narrowest panel: slider gives room first, then the name truncates',
      viewport: { width: 348, height: 620 },
      data: { device: 'Design team meeting room Mac Studio', devices: [{ deviceId: 'studio', name: 'Design team meeting room Mac Studio', online: false }] } },
  },
  async check(page, ui) {
    await page.locator('[data-quick-trigger] button').first().click();
    const footer = page.locator('[data-model-quick-config]');
    await footer.waitFor();
    const panel = page.locator('[data-unified-model-panel]');
    const panelBox = await panel.boundingBox();
    const footerBox = await footer.boundingBox();
    assert.ok(panelBox && footerBox, 'panel and footer are laid out');
    // The footer never widens the panel and never overflows it.
    assert.ok(footerBox.x >= panelBox.x - 0.5 && footerBox.x + footerBox.width <= panelBox.x + panelBox.width + 0.5,
      `footer ${JSON.stringify(footerBox)} overflows panel ${JSON.stringify(panelBox)}`);
    const overflow = await footer.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, `footer content overflows by ${overflow}px`);
    const slider = footer.getByRole('slider');
    const sliderBox = await slider.boundingBox();
    assert.ok(sliderBox && sliderBox.width >= 71.5, `slider kept its 72px minimum: ${sliderBox?.width}`);

    if (ui.data.device) {
      const label = footer.locator('[data-quick-config-device]');
      assert.ok((await label.innerText()).length > 0);
      assert.equal(await footer.getByRole('button', { name: await ui.t('newChat.modelSelector.source.connect') }).count(), 0);
      if (ui.case === 'remote-offline-long') {
        assert.ok((await label.innerText()).includes(await ui.t('taskMove.offline')), 'offline is stated');
        // Name first: once the computer name is truncated, the slider must already be at its 72px minimum.
        const nameCut = await label.evaluate((el) => {
          const name = el.querySelector('.truncate');
          return name ? name.scrollWidth - name.clientWidth : 0;
        });
        assert.ok(nameCut <= 0 || sliderBox.width <= 72.5,
          `computer name cut by ${nameCut}px while the slider is still ${sliderBox.width}px`);
      }
      await ui.capture('remote');
      return;
    }
    if (ui.case === 'narrow') {
      // At the 300px minimum a long 配置模型 folds to an icon; a short one may stay text, but never clipped.
      const connect = footer.getByRole('button', { name: await ui.t('newChat.modelSelector.source.connect') });
      const clipped = await connect.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(clipped <= 1, `configure models is clipped by ${clipped}px`);
    }

    // Slider: keyboard step lands and stays; hover shows the level bubble inside the panel.
    const before = Number(await slider.getAttribute('aria-valuenow'));
    await slider.focus();
    await slider.press(before > 0 ? 'ArrowLeft' : 'ArrowRight');
    await page.waitForFunction(([value]) => document.querySelector('[data-model-quick-config] [role="slider"]')?.getAttribute('aria-valuenow') !== value, [String(before)]);
    const connectLabel = async () => (ui.data.device ? '' : (await footer.getByRole('button', { name: await ui.t('newChat.modelSelector.source.connect') }).innerText()).trim());
    const labelBefore = await connectLabel();
    await slider.press('End');
    await slider.hover();
    const bubble = footer.locator('[data-effort-bubble]');
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-effort-bubble]')).opacity) > 0.9);
    const bubbleBox = await bubble.boundingBox();
    assert.ok(bubbleBox && bubbleBox.x + bubbleBox.width <= panelBox.x + panelBox.width - 4, 'bubble stays inside the panel');
    // Showing the bubble must not reflow the footer (the 配置模型 label keeps its form).
    assert.equal(await connectLabel(), labelBefore, 'hovering the slider changed the left label');
    await ui.capture('slider-top');

    if (ui.case === 'two-engines') {
      const engine = footer.locator('[data-quick-config-engine]');
      await engine.click();
      await page.getByRole('menuitemradio', { name: /Claude Code/ }).waitFor();
      await ui.capture('engine-menu');
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-quick-trigger] button').first().getAttribute('aria-expanded'), 'true', 'Escape keeps the model selector open');
      assert.equal(await engine.evaluate((el) => el === document.activeElement), true, 'Escape restores focus to the Harness trigger');
      await engine.click();
      await page.getByRole('menuitemradio', { name: /Claude Code/ }).click();
      await page.waitForFunction(() => document.querySelector('[data-model-quick-config] [data-quick-config-engine]')?.getAttribute('data-quick-config-engine') === 'cc');
      assert.ok(await panel.isVisible(), 'engine switch keeps the panel open');
      return;
    }
    if (ui.case === 'default') {
      const speed = footer.locator('[data-quick-config-speed]');
      await speed.click();
      await page.getByRole('menu').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-quick-trigger] button').first().getAttribute('aria-expanded'), 'true', 'Escape keeps the model selector open');
      assert.equal(await speed.evaluate((el) => el === document.activeElement), true, 'Escape restores focus to the speed trigger');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      await page.locator('[data-quick-trigger] button').first().click();
      await speed.click();
      await page.getByRole('menuitemradio', { name: await ui.t('newChat.modelSelector.speed.ultrafast'), exact: true }).click();
      await page.waitForFunction(() => document.querySelector('[data-quick-config-speed]')?.getAttribute('data-quick-config-speed') === 'ultrafast');
      await ui.capture('ultrafast');
      // Single click on another row selects it and keeps the panel; double-click closes.
      const row = page.locator('[data-unified-anchor="model::openai::gpt-5.5"]');
      // Click the model name: the row centre can be the hover-revealed Customise button.
      await row.getByText('GPT-5.5', { exact: true }).click();
      await page.waitForFunction(() => document.querySelector('[data-unified-anchor="model::openai::gpt-5.5"]')?.getAttribute('data-model-selected') === 'true');
      assert.ok(await panel.isVisible(), 'single click keeps the panel open');
      assert.ok(await footer.locator('[data-quick-config-fast]').isVisible(), 'footer now tunes GPT-5.5 (plain Fast toggle)');
      await ui.capture('picked');
      await row.getByText('GPT-5.5', { exact: true }).dblclick();
      await panel.waitFor({ state: 'detached' });
    }
  },
};
