import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

const { ['src/renderer/hooks/useAccountUsage']: accountUsage, ['src/renderer/hooks/useRemoteDeviceUsage']: remoteUsage, ...stubs } = organizationQuota.stubs;
export default {
  name: 'codex-task-credits',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 485 },
  real: 'TodaySpendChip, SessionSubscriptionAccountProvider, quota formatting, translations and themes',
  notCovered: 'Subscription account and model calls are simulated. No OpenAI account is used.',
  stubs: {
    ...stubs,
    'src/renderer/lib/makerChatStore': 'const snapshot = { messages: [] }; export const makerChatStore = { getSnapshot: () => snapshot, hasClearedHistory: () => false, subscribe: () => () => {} };',
  },
  cases: {
    default: { about: 'The current account has run out of weekly quota and has credits' },
    mixed: { about: 'The current account has credits and the smart route has 0% subscription quota' },
    'no-credits': { about: 'Weekly quota is depleted and the account has no credits' },
    normal: { about: 'Weekly quota is available' },
  },
  async ready(page) {
    await page.getByTestId('task-usage-trigger').getByText(/0%/).first().waitFor();
  },
  async check(page, ui) {
    const trigger = page.getByTestId('task-usage-trigger');
    const showsCredits = ui.case === 'default' || ui.case === 'mixed';
    if (showsCredits) {
      const amount = await ui.t('modelGroups.overview.balance.creditsLeft', { left: 0, credits: new Intl.NumberFormat(ui.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(32804.31) });
      assert.match(await trigger.getByText(amount, { exact: true }).getAttribute('class'), /quota-bar-warn/);
      assert.equal(await trigger.locator('[class*="quota-bar-crit"]').count(), 0);
    } else {
      assert.equal(await trigger.locator('[class*="quota-bar-crit"]').count(), ui.case === 'no-credits' ? 1 : 0);
    }
    await ui.capture('footer');
    await trigger.hover();
    const card = page.getByTestId('quota-hover-card');
    await card.waitFor();
    if (showsCredits) {
      const balance = new Intl.NumberFormat(ui.locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(32804.31);
      await card.getByText(await ui.t('todaySpend.codex.creditsLine', { credits: balance }), { exact: true }).waitFor();
    }
    await ui.capture('details');
  },
};
