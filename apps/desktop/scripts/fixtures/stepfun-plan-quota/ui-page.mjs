import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

const provider = {
  id: 'stepfun-plan', name: 'Step Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { pi: { upstream: 'https://api.stepfun.com/step_plan' } },
};

export default {
  name: 'stepfun-plan-quota',
  entry: './stepfun-plan-quota-fixture.tsx',
  viewport: { width: 560, height: 740 },
  real: 'ProviderAccountUsageModule, TodaySpendChip, useProviderAccountUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Live Step Plan credentials/API, actual remote transport and native macOS menu bar. Synthetic account only.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });`,
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
  },
  cases: {
    default: { about: 'Step Plan credits and remaining percentage', data: {} },
    expired: { about: 'Expired allowance has no percentage or reset', data: { expired: true } },
    unavailable: { about: 'Rejected credentials show an error without a percentage', data: { error: true } },
    narrow: { about: 'Step Plan allowance at 320px', viewport: { width: 320, height: 740 }, data: {} },
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    await settings.waitFor();
    if (ui.case === 'unavailable') await settings.getByText(await ui.t('providerAccountUsage.error.auth'), { exact: true }).waitFor();
    else if (ui.case === 'expired') await settings.getByText(await ui.t('quotaCard.noWindows'), { exact: true }).waitFor();
    else await settings.getByText('55%', { exact: true }).waitFor();
    const active = !['expired', 'unavailable'].includes(ui.case);
    assert.equal(await settings.locator('[role=progressbar]').count(), active ? 1 : 0);
    const chip = page.getByTestId('stepfun-plan-task-chip');
    await page.waitForFunction(({ active }) => !!document.querySelector('[data-testid="stepfun-plan-task-chip"]')?.textContent?.includes('55%') === active, { active });
    if (active) assert.ok((await settings.textContent()).includes('Credits'));
  },
};
