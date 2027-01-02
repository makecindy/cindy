import assert from 'node:assert/strict';
import qianfan from '../qianfan-personal-quota/ui-page.mjs';

const provider = {
  id: 'minimax-plan', name: 'MiniMax', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://api.minimaxi.com/v1' } },
};

export default {
  ...qianfan,
  name: 'minimax-plan-quota',
  entry: './fixture.tsx',
  real: 'ProviderAccountUsageModule, TodaySpendChip, BillingSettingsSection, QuotaHoverCard and their translations',
  notCovered: 'Live MiniMax accounts, main/preload transport and purchase flows. Provider discovery and account responses use synthetic fixtures.',
  stubs: { ...qianfan.stubs, 'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: ${JSON.stringify([provider, { ...provider, id: 'minimax-personal', name: 'MiniMax Personal' }, { ...provider, id: 'minimax-metered', name: 'MiniMax Metered' }])} });` },
  cases: {
    default: { about: 'Vendor-reported remaining quota in provider detail and task', data: {} },
    narrow: { about: 'Missing weekly values stay absent at 320px', viewport: { width: 320, height: 740 }, data: { partial: true } },
    billing: { about: 'Actual billing section separates two plan accounts from Cindy balances and hides a metered account', viewport: { width: 1040, height: 900 }, data: { billing: true } },
    'billing-narrow': { about: 'Actual billing quota section at 320px', viewport: { width: 320, height: 900 }, data: { billing: true } },
  },
  async ready(page) {
    await page.getByTestId('provider-usage-module').first().waitFor();
  },
  async check(page, ui) {
    if (ui.data.billing) {
      const heading = page.getByText(await ui.t('providerAccountUsage.minimax.thirdPartyTitle'), { exact: true });
      await heading.waitFor();
      const quota = heading.locator('xpath=ancestor::section[1]');
      const accounts = quota.locator('[data-slot=provider-account-usage]');
      await accounts.getByText('73%', { exact: true }).waitFor();
      await accounts.getByText('46%', { exact: true }).waitFor();
      assert.equal(await accounts.count(), 2);
      assert.equal(await quota.getByText('MiniMax Personal', { exact: true }).count(), 1);
      assert.equal(await quota.getByText('MiniMax Metered', { exact: true }).count(), 0);
      assert.equal(await accounts.getByRole('button').count(), 0);
      const balance = page.getByText(await ui.t('billing.balance.title'), { exact: true }).locator('xpath=ancestor::section[1]');
      assert.equal(await balance.locator('[data-slot=provider-account-usage]').count(), 0);
      await heading.scrollIntoViewIfNeeded();
      await ui.capture('third-party-quota');
      return;
    }
    const settings = page.getByTestId('provider-usage-module');
    await settings.getByText('73%', { exact: true }).waitFor();
    await page.getByTestId('minimax-task-chip').getByText(/73%/).waitFor();
    assert.equal(await settings.getByText(await ui.t('providerAccountUsage.zhipuCodingPlan.usage')).count(), 0);
    assert.equal(await settings.getByRole('progressbar').count(), ui.data.partial ? 1 : 2);
  },
};
