import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

export default {
  name: 'command-code-quota',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 740 },
  real: 'ProviderAccountUsageModule, TodaySpendChip, useProviderAccountUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Real provider credentials, account requests, remote connections and native surfaces.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [{
      id: 'command-code', name: 'Command Code', source: 'user', connected: true,
      auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { codex: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' } },
    }] });`,
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
  },
  cases: {
    default: { about: 'Three quota windows and the reported monthly credits', data: {} },
    narrow: { about: 'Command Code quota at 320px', viewport: { width: 320, height: 740 }, data: {} },
  },
  async check(page) {
    const settings = page.getByTestId('provider-usage-module');
    const trigger = page.getByTestId('task-usage-trigger');
    await settings.getByText('75%', { exact: true }).waitFor();
    assert.equal(await settings.getByRole('progressbar').count(), 3);
    await trigger.getByText(/60%/).waitFor();
    await trigger.focus();
    const card = page.locator('[data-testid=quota-hover-card]:not([data-testid=provider-usage-module] *)');
    await card.getByText('GOAT', { exact: true }).waitFor();
    await card.getByText(/75\s*\/\s*100/).waitFor();
    assert.equal(await card.getByRole('progressbar').count(), 3);
  },
};
