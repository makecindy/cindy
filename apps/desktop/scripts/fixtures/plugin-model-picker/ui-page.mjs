import assert from 'node:assert/strict';

export default {
  name: 'plugin-model-picker',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 760 },
  real: 'PluginModelPickerDialog, PluginModelPickerPopover, GhostCardModelSelect, ModelRouteSelectorContent and the unified model panel',
  notCovered:
    'Plugin transport, native WebView embedding, real provider entitlement, account changes, mobile and paid inference',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial:
        'export function useAuth() { return { deviceId: null, user: null, mode: "local" }; }',
    },
  },
  cases: {
    'card-dialog-config': {
      about: 'PR card model configuration stays above the containing dialog and its scrim',
    },
    'card-inline-config': {
      about: 'Inline card model configuration remains clickable without a dialog',
    },
    default: { about: 'Plugin picker with a complete initial configuration' },
    'plugin-config': { about: 'Plugin picker with a complete initial configuration' },
    'plugin-narrow': {
      about: 'Plugin picker in a narrow viewport',
      viewport: { width: 360, height: 740 },
    },
    'route-effort': { about: 'Set and reset a per-task effort on a selected smart route in the plugin dialog' },
    'page-popover-route-effort': { about: 'Choose a route and effort in one step from a plugin page' },
    'page-popover': { about: 'Plugin page button opens the real Host popover' },
    'page-popover-narrow': {
      about: 'Host popover in a narrow plugin panel',
      viewport: { width: 360, height: 740 },
    },
    'page-popover-bottom': { about: 'Bottom anchor flips within the viewport' },
  },
  async check(page, ui) {
    if (!ui.case.startsWith('page-popover') && ui.case !== 'card-inline-config')
      await page.getByRole('alertdialog').waitFor();
    if (ui.case.startsWith('card-'))
      await page.getByRole('button', { name: 'Demo Model', exact: true }).click();
    await page
      .getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') })
      .waitFor();
    if (ui.case.endsWith('route-effort')) {
      const row = page.locator('[data-model-group="route:writing"]');
      if (!(await row.isVisible())) await page.locator('[data-rail-item="model-groups"]').click();
      await row.waitFor();
      const button = row.locator('[data-model-group-row-effort]');
      if (ui.role === 'before' && !(await button.count())) {
        await ui.capture('route-effort');
        return;
      }
      await button.click();
      const slider = page.locator('[data-effort-quick-menu]').getByRole('slider');
      await slider.waitFor();
      await ui.capture('route-effort');
      await slider.press('ArrowRight');
      if (ui.case.startsWith('page-popover')) {
        await page.waitForFunction(() => window.pickedPluginRoute);
        assert.deepEqual(await page.evaluate(() => window.pickedPluginRoute), {
          agentKind: 'codex', providerId: 'example', model: 'demo', modelGroup: 'writing',
          effort: 'high', routeTaskEffort: 'high', fastMode: false,
        });
      } else {
        const reset = page.locator('[data-effort-quick-reset]');
        await reset.waitFor();
        assert.equal((await button.innerText()).trim(), await ui.t('effortLevels.high'));
        await ui.capture('route-effort-changed');
        await reset.click();
        await reset.waitFor({ state: 'hidden' });
        assert.equal((await button.innerText()).trim(), await ui.t('effortLevels.medium'));
      }
      return;
    }
    await page.getByText('Demo Model').first().waitFor();
    await ui.capture('picker');
    if (ui.case.startsWith('card-')) {
      const model = page.locator('[data-unified-anchor]').filter({ hasText: 'Demo Model' }).first();
      await model.hover();
      await model.locator('[data-row-customize]').click();
      const flyout = page.getByTestId('unified-model-config-flyout');
      await flyout.waitFor();
      await ui.capture('configuration');
      const slider = flyout.getByRole('slider');
      await slider.click();
      await slider.press('End');
      if (
        (await slider.getAttribute('aria-valuenow')) !==
        (await slider.getAttribute('aria-valuemax'))
      ) {
        throw new Error('Model effort could not be changed in the card configuration');
      }
      await slider.press('Escape');
      await flyout.waitFor({ state: 'hidden' });
      await page.getByRole('listbox').waitFor();
    }
  },
};
