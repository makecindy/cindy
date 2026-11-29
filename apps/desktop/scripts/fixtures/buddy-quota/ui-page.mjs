import assert from 'node:assert/strict';
import claudeQuota from '../claude-quota-warning/ui-page.mjs';
export default {
  name: 'buddy-quota', entry: './fixture.tsx', viewport: { width: 720, height: 240 },
  real: 'BotQuotaSettingsRow, BotQuotaSummary, TodaySpendChip, preference synchronization, translations and themes',
  notCovered: 'Complete Buddy page, live accounts, remote transport and plugin engine quota; synthetic quota only.',
  stubs: claudeQuota.stubs,
  cases: { default: { about: 'Buddy quota enabled; task value is hidden' } },
  async ready(page) { await page.getByTestId('task-usage-trigger').getByText(/0%/).waitFor(); },
  async check(page, ui) {
    const trigger = page.getByTestId('task-usage-trigger');
    assert.match(await trigger.textContent(), /65%/);
    assert.doesNotMatch(await trigger.textContent(), /8.15/);
    const toggle = page.getByRole('switch', { name: await ui.t('settings.chipMetrics.botQuota.label'), exact: true });
    await toggle.click();
    await trigger.waitFor({ state: 'detached' });
    await toggle.click();
    await trigger.waitFor();
  },
};
