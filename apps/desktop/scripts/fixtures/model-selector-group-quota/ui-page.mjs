import assert from 'node:assert/strict';

export default {
  name: 'model-selector-group-quota', entry: './fixture.tsx', viewport: { width: 720, height: 520 },
  real: 'Production ModelSelector, UnifiedModelPanel, UnifiedModelRow, quota badge and Radix Popover',
  notCovered: 'Live auth, live model-access server, and OS browser navigation',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useOptionalAuthUser = () => ({ id: "fixture-user", membershipKind: "org", orgId: "fixture-org" });' },
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: false, availableModels: [], effortLevels: [{ id: "medium", displayName: "Medium" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.groupQuotaFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = () => window.groupQuotaFixture.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.groupQuotaFixture.empty]));' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => ({});' },
  },
  cases: {
    default: { about: 'Only the exact limited model in the unlocked organization catalog shows a badge' },
    enterprise: { about: 'Managed and plugin-only rows share the two periods without affecting a personal model with the same ID' },
    'managed-only': { about: 'A managed model alone can request its group quota' },
    'plugin-only': { about: 'A bound plugin model alone can request its group quota' },
    weekly: { about: 'Only a weekly allowance is configured for this model' },
    triple: { about: 'One badge opens daily, weekly and monthly quotas with independent resets' },
    dual: { about: 'Daily exhaustion and remaining monthly balance for the same model' },
    locked: { about: 'An application-locked organization catalog shows its application banner without requesting quota' },
    states: { about: 'All four quota states including the usage link when exhausted' },
  },
  async check(page, ui) {
    const calls = () => page.evaluate(() => window.groupQuotaFixture.calls);
    assert.equal((await calls()).requests, 0);
    await page.locator('[data-quota-picker-trigger] button').first().click();
    await page.locator('[data-rail-item="all"]').click();
    await page.locator('[data-picker-sub-tab=":all"]').click();
    const list = page.getByRole('listbox');
    const badges = list.locator('[data-byok-group-quota]');
    const detail = page.locator('[data-byok-group-quota-details]');
    const locked = ui.case === 'locked';
    const states = ui.case === 'states';
    if (['enterprise', 'plugin-only', 'managed-only'].includes(ui.case)) {
      const mixed = ui.case === 'enterprise';
      const names = mixed ? ['GPT-5.5', 'Sonnet'] : [ui.case === 'plugin-only' ? 'Sonnet' : 'GPT-5.5'];
      for (const name of names) {
        const row = list.getByRole('option', { name: new RegExp(name) });
        const badge = row.locator('[data-byok-group-quota]');
        await badge.filter({ hasText: /今日余.*15/ }).click();
        await detail.getByText('今日已用 / 日上限').waitFor();
        await detail.getByText('本月已用 / 总额').waitFor();
        assert.equal(await detail.getByText(/重置时间/).count(), 2);
        const title = row.getByText(name, { exact: true }).first();
        assert.ok(await title.evaluate(el => el.clientWidth >= el.scrollWidth && el.clientWidth > 0), name);
        if (mixed) {
          for (const label of ['Cindy AI · GPT-5.5', 'Studio · Sonnet']) {
            const model = detail.locator('li').filter({ hasText: label });
            assert.equal(await model.count(), 1);
            assert.ok(await model.locator('svg').count() > 0);
          }
          await list.getByRole('option', { name: /Personal GPT/ }).waitFor();
          assert.equal(await list.getByRole('option', { name: /Personal GPT/ }).locator('[data-byok-group-quota]').count(), 0);
          assert.equal(await badges.count(), 3);
          await ui.capture(name === 'Sonnet' ? 'plugin-row' : 'managed-row');
        } else {
          await ui.capture(ui.case);
        }
        await page.keyboard.press('Escape');
        await detail.waitFor({ state: 'hidden' });
      }
      assert.equal((await calls()).requests, 1);
      assert.deepEqual((await calls()).choices, []);
      return;
    }
    await list.getByRole('option', { name: /GPT-6.3 Astra/ }).waitFor();
    await list.getByRole('option', { name: /GPT-5.5/ }).waitFor();
    if (locked) {
      assert.equal(await list.locator('[data-upstream-application-row]').count(), 3);
      await list.getByRole('button', { name: '去申请' }).waitFor();
      assert.equal((await calls()).requests, 0);
      assert.equal(await badges.count(), 0);
      await ui.capture('locked');
      return;
    }
    if (states) await page.getByRole('button', { name: 'OpenAI-Codex', exact: true }).click();
    if (ui.case === 'weekly') {
      assert.equal(await badges.count(), 1);
      await badges.filter({ hasText: /本周余.*45/ }).click();
      await detail.getByText('本周已用 / 周上限').waitFor();
      assert.equal(await detail.getByRole('progressbar').count(), 1);
      await detail.getByText(/重置时间.*00:00/).waitFor();
      await ui.capture('weekly-only');
      return;
    }
    if (ui.case === 'dual' || ui.case === 'triple') {
      const count = ui.case === 'triple' ? 3 : 2;
      await badges.filter({ hasText: '今日已用尽' }).click();
      await detail.getByText('今日已用 / 日上限').waitFor();
      await detail.getByText('本月已用 / 总额').waitFor();
      if (ui.case === 'triple') await detail.getByText('本周已用 / 周上限').waitFor();
      assert.equal(await detail.getByRole('progressbar').count(), count);
      const resets = detail.getByText(/重置时间/);
      assert.equal(await resets.count(), count);
      const panel = await detail.boundingBox();
      const lastReset = await resets.last().boundingBox();
      assert.ok(panel && lastReset && lastReset.y + lastReset.height <= panel.y + panel.height);
      assert.equal((await calls()).requests, 1);
      assert.deepEqual((await calls()).choices, []);
      await ui.capture(ui.case === 'triple' ? 'daily-weekly-monthly' : 'daily-and-monthly');
      return;
    }
    const green = badges.filter({ hasText: /本月余.*1,180/ });
    await green.waitFor();
    assert.equal(await badges.count(), states ? 4 : 1);
    if (!states) await ui.capture('unlocked');
    if (states) {
      const exhausted = list.locator('[data-byok-group-quota="exhausted"]');
      await exhausted.scrollIntoViewIfNeeded();
      await ui.capture('four-states');
      await exhausted.click();
      await detail.getByRole('button', { name: '查看用量' }).waitFor();
      const bounds = await detail.boundingBox();
      const height = await page.evaluate(() => window.innerHeight);
      assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height);
      await ui.capture('exhausted');
      await detail.getByRole('button', { name: '查看用量' }).click();
      assert.equal((await calls()).external.length, 1);
      assert.deepEqual((await calls()).choices, []);
      return;
    }
    await green.hover();
    await detail.getByText('OpenAI-Codex · GPT-6.3 Astra').waitFor();
    await detail.getByText('GPT-6.3 Astra Preview').waitFor();
    assert.equal(await detail.getAttribute('data-side'), 'top');
    await green.click();
    await page.mouse.move(4, 4);
    await ui.capture('details');
    assert.equal(await detail.count(), 1);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'hidden' });
    await list.waitFor();
    for (const key of ['Enter', 'Space']) {
      await green.focus();
      await page.keyboard.press(key);
      await detail.waitFor();
      await page.keyboard.press('Escape');
      await detail.waitFor({ state: 'hidden' });
    }
    assert.equal((await calls()).requests, 1);
    assert.deepEqual((await calls()).choices, []);
  },
};
