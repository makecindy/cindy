import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

// Static module source (no runtime interpolation) for the synthetic MiMo Token Plan provider.
const USE_PROVIDERS_STUB = `const providers = [{
  id: 'xiaomi-mimo-token-plan-cn',
  name: '小米 MiMo Token Plan',
  source: 'user',
  connected: true,
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  routing: {
    'claude-code': { upstream: 'https://token-plan-cn.xiaomimimo.com/anthropic' },
    codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1' },
    pi: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1' },
  },
}];
export const useProviders = () => ({ providers });`;

export default {
  name: 'mimo-token-plan-quota',
  entry: './mimo-token-plan-quota-fixture.tsx',
  viewport: { width: 560, height: 740 },
  real: 'ProviderAccountUsageModule, TodaySpendChip, useProviderAccountUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Live MiMo Token Plan credentials/API, actual remote transport and native macOS menu bar. Synthetic account only.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': USE_PROVIDERS_STUB,
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
  },
  cases: {
    default: { about: 'MiMo Token Plan credits, plan badge and reset time', data: {} },
    expired: { about: 'Expired non-renewing plan hides percentage and bar', data: { expired: true } },
    unavailable: { about: 'Rejected credentials show MiMo auth error without percentage', data: { error: true } },
    narrow: { about: 'MiMo Token Plan quota at 320px', viewport: { width: 320, height: 740 }, data: {} },
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    await settings.waitFor();
    if (ui.case === 'unavailable') {
      await settings.getByText(await ui.t('providerAccountUsage.mimo.error.auth'), { exact: true }).waitFor();
    } else if (ui.case === 'expired') {
      await settings.getByText(await ui.t('quotaCard.noWindows'), { exact: true }).waitFor();
    } else {
      await settings.getByText('85%', { exact: true }).waitFor();
    }
    const active = !['expired', 'unavailable'].includes(ui.case);
    assert.equal(await settings.locator('[role=progressbar]').count(), active ? 1 : 0);
    await page.waitForFunction(
      ({ active }) => !!document.querySelector('[data-testid="mimo-token-plan-task-chip"]')?.textContent?.includes('85%') === active,
      { active },
    );
    if (active) {
      const text = await settings.textContent();
      assert.ok(text?.includes('PRO'));
      assert.ok(text?.includes('credits'));
    }
  },
};
