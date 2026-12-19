import assert from 'node:assert/strict';

export default {
  name: 'usage-history',
  entry: './fixture.tsx',
  viewport: { width: 1100, height: 1080 },
  real: 'Desktop Usage History, date and device controls, history hook, and reference value rendering',
  notCovered: 'Live ACP, host accounting and currency conversion. The preload bridge serves fixture histories.',
  stubs: {
    'src/renderer/contexts/AuthContext': `
      export const useAuth = () => ({ user: { id: 'usage-history-fixture' } });
      export const useOptionalDataOwnerGeneration = () => 0;
    `,
  },
  cases: { default: { about: 'Separate currencies, paid usage, unavailable prices and a quoted zero' } },
  async check(page, ui) {
    const label = await ui.t('usageHistory.subscriptionValue');
    const partial = await ui.t('usageHistory.partialEstimate');
    const missing = await ui.t('usageHistory.estimateUnavailable');
    const overview = page.locator('dl').filter({ has: page.getByText(label, { exact: true }) });
    const engines = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: label }) });
    const antigravity = engines.getByRole('row').filter({ hasText: 'Antigravity' });
    const amount = (container, text) => container.getByText(text, { exact: true });

    await amount(overview, '$3.00').waitFor();
    await amount(overview, '¥4.00').waitFor();
    await amount(overview, partial).waitFor();
    await amount(antigravity, '$2.00').waitFor();
    await amount(antigravity, '¥4.00').waitFor();
    await amount(antigravity, partial).waitFor();
    await amount(engines.getByRole('row').filter({ hasText: 'Zero quote' }), '$0.00').waitFor();
    assert.equal(await amount(overview, '$87.00').count(), 0);
    await ui.capture('all-devices');

    const date = page.getByLabel(await ui.t('usageHistory.range.date'));
    await date.fill('2026-11-19');
    await amount(overview, '$2.00').waitFor();
    await amount(antigravity, '$2.00').waitFor();
    assert.equal(await amount(overview, '¥4.00').count(), 0);

    await page.getByLabel(await ui.t('usageHistory.device.ariaLabel')).click();
    await page.getByText('Studio Mac', { exact: true }).click();
    await amount(overview, missing).waitFor();
    await amount(antigravity, missing).waitFor();
    assert.equal(await amount(overview, '$2.00').count(), 0);
    await ui.capture('peer-unpriced-day');
  },
};
