import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

const useProviders = `import { providerPresetOAuth } from '@cindy/model-providers';
const providers = [{
  id: 'fixture-copilot', name: 'GitHub Copilot', source: 'user', connected: true,
  auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot') },
  routing: { codex: { upstream: 'https://api.business.githubcopilot.com' } },
}];
export const useProviders = () => ({ providers });`;

export default {
  name: 'copilot-quota',
  entry: './copilot-quota-fixture.tsx',
  viewport: { width: 560, height: 740 },
  real: 'ProviderAccountUsageModule, TodaySpendChip, useProviderAccountUsage, QuotaHoverCard and themes',
  notCovered: 'Synthetic account. No real GitHub OAuth or native platform execution.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': useProviders,
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
  },
  cases: {
    default: { about: 'Business personal AI Credits', data: {} },
    shared: { about: 'Organization pool without a personal number', data: { shared: true } },
    stale: { about: 'Retained quota is labelled stale; the task chip hides old numbers', data: { stale: true } },
    expired: { about: 'Expired allowance hides its amount', data: { expired: true } },
    unavailable: { about: 'Rejected OAuth credential', data: { error: true } },
    narrow: { about: '320px narrow viewport', viewport: { width: 320, height: 740 }, data: {} },
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    await settings.waitFor();
    const states = {
      unavailable: 'providerAccountUsage.error.auth',
      expired: 'quotaCard.noWindows',
      shared: 'providerAccountUsage.copilot.shared',
    };
    const state = states[ui.case];
    const expected = state ? await ui.t(state) : '85%';
    await settings.getByText(expected, { exact: true }).waitFor();
    assert.equal(await settings.locator('[role=progressbar]').count(), state ? 0 : 1);
    if (!state) {
      const chip = page.getByTestId('copilot-task-chip');
      if (ui.case === 'stale') {
        await settings.getByText(await ui.t('providerAccountUsage.kimi.stale'), { exact: true }).waitFor();
        await chip.getByTestId('task-usage-trigger').focus();
        await page.getByTestId('quota-hover-card').last().getByText(await ui.t('providerAccountUsage.kimi.stale'), { exact: true }).waitFor();
        assert.doesNotMatch(await chip.getByTestId('task-usage-trigger').textContent(), /85%/);
      } else {
        await chip.getByText(/85%/).waitFor();
      }
      assert.match(await settings.textContent(), /850 AI Credits/);
    }
    if (ui.case === 'shared') assert.doesNotMatch(await settings.textContent(), /0%|850/);
  },
};
