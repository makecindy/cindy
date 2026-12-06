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
  real: 'ProviderAccountUsageModule, TodaySpendChip, QuotaHoverCard and their translations',
  notCovered: 'Live MiniMax accounts and purchase flows. The billing page integration has a separate rendered test.',
  stubs: { ...qianfan.stubs, 'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });` },
  cases: {
    default: { about: 'Vendor-reported remaining quota in provider detail and task', data: {} },
    narrow: { about: 'Missing weekly values stay absent at 320px', viewport: { width: 320, height: 740 }, data: { partial: true } },
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    await settings.getByText('73%', { exact: true }).waitFor();
    await page.getByTestId('minimax-task-chip').getByText(/73%/).waitFor();
    assert.equal(await settings.getByText(await ui.t('providerAccountUsage.zhipuCodingPlan.usage')).count(), 0);
    assert.equal(await settings.getByRole('progressbar').count(), ui.data.partial ? 1 : 2);
  },
};
