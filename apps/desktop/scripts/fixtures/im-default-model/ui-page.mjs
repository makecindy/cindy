import assert from 'node:assert/strict';

export default {
  name: 'im-default-model',
  entry: './fixture.tsx',
  viewport: { width: 660, height: 520 },
  real: 'IM defaults settings, real model selector, automatic model resolution and the automatic first row',
  notCovered: 'Account sign-in, live credentials and model discovery; host supplies a catalog and settings writes',
  stubs: {
    // Account sign-in is outside this settings fixture; keep the real selectors.
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: 'local', dataOwnerId: 'fixture-account', user: null });` },
  },
  cases: {
    default: { about: 'Automatic selection shows the actual model' },
    'im-automatic': { about: 'Automatic selection shows the actual model' },
    'im-fixed': { about: 'Explicit choice can return to automatic without resetting permissions' },
    'im-unavailable': { about: 'No usable provider is explained without inventing a default' },
    'im-narrow': { about: 'Automatic selection at 320px', viewport: { width: 320, height: 640 } },
  },
  async ready(page) {
    await page.locator('section').waitFor();
  },
  async check(page, ui) {
    const trigger = page.locator('button[aria-haspopup="listbox"]').first();
    if (ui.case === 'im-fixed') {
      // 「自动选择」是列表首行(model-selector-unified §1.2)，不再是选择器上方的独立按钮。
      await trigger.click();
      const follow = page.locator('[data-follow-session-row]');
      assert.ok((await follow.textContent())?.includes(await ui.t('newChat.modelSelector.follow.automatic')));
      await follow.click();
      await page.locator('[data-follow-session-row]').waitFor({ state: 'detached' });
    }
    if (ui.case === 'im-unavailable') {
      assert.ok(
        await page
          .getByText(await ui.t('settings.imBot.defaults.automaticUnavailable'), { exact: true })
          .isVisible(),
      );
    } else {
      // 跟随自动选择时，按钮写解析出的模型名 + 「自动」小标。
      assert.ok(await trigger.getByText('GPT-6.1-Sol', { exact: true }).isVisible());
      assert.equal(
        (await trigger.locator('[data-follow-badge]').textContent())?.trim(),
        await ui.t('newChat.modelSelector.follow.badgeAuto'),
      );
    }
  },
};
