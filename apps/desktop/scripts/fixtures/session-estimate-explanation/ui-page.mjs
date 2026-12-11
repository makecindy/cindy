import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

export default {
  name: 'session-estimate-explanation',
  entry: './fixture.tsx',
  viewport: { width: 1100, height: 700 },
  authRegion: 'cn',
  real: 'TodaySpendChip, QuotaHoverCard, translations and themes',
  notCovered:
    'Synthetic balance and session usage hook; does not test live reads, session switching, receipt ordering, or real billing.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': `
      const providers = [{
        id: 'deepseek', name: 'DeepSeek', source: 'user', connected: true,
        auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['pi'], models: {},
        routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
      }];
      export const useProviders = () => ({ providers });`,
    'src/renderer/hooks/useSessionUsageMoney': `
      const actual = { amount: 1.50, currency: 'CNY', approximate: false, kind: 'actual-cost' };
      const estimate = { amount: 0.68, currency: 'USD', approximate: true, kind: 'value-estimate' };
      export const useSessionUsageMoney = (sessionId) => ({
        actualMoney: sessionId === 'estimate' ? null : actual,
        estimatedValueMoney: sessionId === 'actual' ? null : estimate,
        totalMoney: sessionId === 'mixed' ? null : sessionId === 'estimate' ? estimate : actual,
        actualAmounts: sessionId === 'estimate' ? [] : [actual],
        estimatedAmounts: sessionId === 'actual' ? [] : [estimate],
      });`,
    'src/renderer/hooks/useModelAccessCreditUsage': `export const useModelAccessCreditUsage = () => ({
      available: '100.36', plan: { remaining: '100.36', used: '0', total: '100.36' },
      purchased: { remaining: '0', used: '0', total: '0' }, promotional: { remaining: '0', used: '0', total: '0' },
      promotionalGrants: [], promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED',
      ledgerUpdatedAt: null, scale: 9, observedAt: new Date().toISOString(),
    });`,
    'src/renderer/lib/makerChatStore': `
      const snapshot = { messages: [], historyLoaded: false };
      export const makerChatStore = {
        getSnapshot: () => snapshot,
        hasClearedHistory: () => false,
        subscribe: () => () => {},
      };`,
  },
  cases: {
    default: {
      about:
        'Synthetic balance and estimated, actual, and mixed session usage with native currencies',
    },
    narrow: { about: 'Same usage lines at 320 pixels', viewport: { width: 320, height: 700 } },
  },
  async check(page, ui) {
    const estimated = page.locator('[data-scenario="estimate"]');
    const actual = page.locator('[data-scenario="actual"]');
    const mixed = page.locator('[data-scenario="mixed"]');
    for (const card of [estimated, actual, mixed]) {
      await card.getByRole('button').waitFor();
      assert.match(await card.innerText(), /¥100\.36/);
    }
    assert.match(await estimated.innerText(), /\$0\.68/);
    assert.match(await actual.innerText(), /¥1\.50/);
    assert.match(await mixed.innerText(), /\$0\.68/);
    assert.match(await mixed.innerText(), /¥1\.50/);
    await ui.capture('usage-lines');
    await ui.capture('estimate-line', { locator: estimated });
    await ui.capture('actual-line', { locator: actual });
    await ui.capture('mixed-line', { locator: mixed });
    await estimated.getByRole('button').focus();
    const detail = page.getByTestId('quota-hover-card');
    await detail.waitFor();
    await detail.getByText('GPT', { exact: true }).waitFor();
    assert.match(await detail.innerText(), /\$0\.68/);
    await ui.capture('estimate-detail');
    await page.keyboard.press('Escape');
    await actual.getByRole('button').focus();
    await detail.getByText('Model A', { exact: true }).waitFor();
    assert.match(await detail.innerText(), /¥1\.50/);
    await ui.capture('actual-detail');
    await page.keyboard.press('Escape');
    await mixed.getByRole('button').focus();
    await detail.getByText('Model A', { exact: true }).waitFor();
    await detail.getByText('GPT', { exact: true }).waitFor();
    assert.match(await detail.innerText(), /¥1\.50/);
    assert.match(await detail.innerText(), /\$0\.68/);
    await ui.capture('mixed-detail');
  },
};
