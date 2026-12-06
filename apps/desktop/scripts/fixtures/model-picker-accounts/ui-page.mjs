export default {
  name: 'model-picker-accounts',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 400 },
  real: 'Production ModelSelector popup and shared ModelSourceUsageProvider, ModelSourceDetails, UnifiedModelRail and ModelPoolQuotaSummary',
  notCovered:
    'Native login, real quotas, dispatch and mobile rendering; host account snapshots are fixtures',
  cases: {
    'retained-codex': { about: 'Same workspace retained Astra with the last confirmed update time' },
    'unconfirmed-codex': { about: 'A saved Astra task during a first subscription model-list timeout' },
    'official-plan-name': { about: 'Model source details preserve official Ultra from the selected pro-coded account' },
    'official-plan-name-narrow': { about: 'Official Ultra model source details at 320-pixel content width', viewport: { width: 320, height: 400 } },
    'quota-low': { about: 'Single account nearly exhausted' },
    'quota-exhausted': { about: 'Single account recovery countdown' },
    'quota-pool': { about: 'Pool exhausted; earliest usable account recovery' },
    'quota-partial': { about: 'Partially exhausted pool stays quiet' },
    'legacy-remote': { about: '#10561: a remote single-account mirror retains its reset countdown without pool support' },
    'full-panel': { about: 'Full production ModelSelector popup with pooled accounts, 5 hours to the weekly reset (use-freely teal, never red)' },
    'full-panel-warning': { about: 'Full production ModelSelector popup with pooled accounts, 12 hours to the weekly reset (use-freely teal)' },
    default: { about: 'Paused first account; unique eligible second account' },
    bound: { about: 'Existing task remains bound to the paused first account' },
    'session-bound': { about: 'Executing host resolves the native session to the second account, overriding the picker preview' },
    ambiguous: { about: 'Two accounts; average once in provider heading and separate details' },
    'reset-soon': { about: 'One account retains 80% with 12 hours until weekly reset; time is the use-freely teal' },
    'reset-urgent': { about: 'One account retains 80% with 5 hours until weekly reset; time stays the same teal, never red' },
    unknown: { about: 'Unknown account prevents a misleading average but not a known reset reminder' },
  },
  async check(page, ui) {
    if (ui.case === 'unconfirmed-codex' || ui.case === 'retained-codex') {
      const trigger = page.getByRole('button').filter({ hasText: await ui.t('newChat.modelSelector.source.unconfirmed') });
      await trigger.waitFor();
      await ui.capture('saved-route');
      await trigger.click();
      await page.getByRole('button', { name: await ui.t('newChat.modelSelector.retryRemoteModels') }).waitFor();
      if (ui.case === 'retained-codex') await page.locator('time[datetime]').waitFor();
      await ui.capture('retry');
      return;
    }
    if (ui.case === 'legacy-remote') {
      await page.locator('[data-weekly-remaining="60"]').waitFor();
      await page.getByRole('button', { name: 'Anthropic', exact: true }).hover();
      const tooltip = page.getByRole('tooltip');
      await tooltip.waitFor();
      await ui.capture('remote-reset');
      // The countdown reads "1h" or "1h 1m" depending on the second the page was built, so match its two ends.
      const hour = `1${await ui.t('todaySpend.unit.hour')}`;
      const [resetBefore, resetAfter = ''] = (await ui.t('quotaCard.resetIn', { duration: '{time}' })).split('{time}');
      const tooltipText = (await tooltip.textContent()) ?? '';
      if (!tooltipText.includes(hour) || !tooltipText.includes(resetBefore.trim()) || !tooltipText.includes(resetAfter.trim()))
        throw new Error('Remote rail lost the single-account reset countdown');
      return;
    }
    if (ui.case.startsWith('quota-')) {
      const summary = page.locator('[data-pool-quota-summary]');
      await summary.waitFor();
      if (ui.case === 'quota-partial') {
        if (await summary.locator('[data-quota-warning]').count()) throw new Error('Partial pool must not warn');
      } else await summary.locator('[data-quota-warning]').waitFor();
      await ui.capture('quota-summary');
      await summary.click();
      await page.getByRole('tooltip').filter({hasText:'second@example.test'}).waitFor();
      await ui.capture('quota-details');
      return;
    }
    if (ui.case.startsWith('full-panel')) {
      await page.locator('[data-full-picker-trigger] button').first().click();
      await page.locator('[data-morph-side][data-state="open"]').waitFor();
      await page.locator('[data-rail-item="provider:anthropic"]').click();
      await page.locator('[data-pool-quota-summary]').filter({hasText:'42%'}).waitFor();
      // The rail cell and the group header both carry the mark.
      await page.locator('[data-pool-reset-soon]').first().waitFor();
      // Settle the production MorphPopover width animation before measuring or capturing.
      await page.waitForTimeout(350);
      const heading = page.locator('[data-group-provider="anthropic"]');
      const title = heading.locator(':scope > span').first();
      if (await title.evaluate(el => el.clientWidth < el.scrollWidth)) throw new Error('Provider heading is truncated by quota summary');
      await page.mouse.move(0, 0);
      await ui.capture('full-picker');
      await page.locator('[data-pool-quota-summary]').hover();
      await page.getByRole('tooltip').filter({hasText:'second@example.test'}).waitFor();
      await ui.capture('account-details');
      await page.mouse.move(0, 0);
      await page.getByRole('tooltip').waitFor({state:'hidden'});
      return;
    }
    const pool = ['ambiguous', 'reset-soon', 'reset-urgent', 'unknown'].includes(ui.case);
    const identity =
      ui.case === 'bound'
        ? 'first@example.test'
        : pool
          ? await ui.t('providerGroup.member.accountCount', { count: 2 })
          : 'second@example.test';
    await page.locator('[data-model-source-details]').filter({ hasText: pool ? 'Anthropic' : identity }).waitFor();
    if (ui.case.startsWith('official-plan-name')) {
      await page.locator('[data-model-source-details]').getByText(/ · Ultra$/).waitFor();
      await ui.capture('official-plan-name');
      return;
    }
    await page.getByRole('button', { name: `Anthropic · ${identity}`, exact: true }).waitFor();
    if (!pool)
      await page.locator(`[data-weekly-remaining="${ui.case === 'bound' ? 34 : 80}"]`).waitFor();
    else {
      // Capacity-weighted (owner decision 2026-12-05): Max at 34% weighs five times Pro at 80%, so the pool reads 42%, not the plain average 57%.
      const label = ui.case === 'unknown' ? await ui.t('subscriptionAccounts.quotaUpdating') : '42%';
      await page.locator('[data-pool-quota-summary]').filter({hasText:label}).waitFor();
      if (ui.case !== 'unknown') await page.locator('[data-weekly-remaining="42"]').waitFor();
      if (ui.case === 'reset-soon' || ui.case === 'reset-urgent' || ui.case === 'unknown') await page.locator('[data-pool-reset-soon]').first().waitFor();
      // 2026-12-05: quota left at reset is an invitation to use it freely; one teal however near the reset is.
      if (ui.case !== 'ambiguous') await page.locator('[data-pool-reset-time][class*="quota-bar-spare"]').waitFor();
      await ui.capture('overview');
      await page.locator('[data-pool-quota-summary]').click();
      await page.getByRole('tooltip').filter({hasText:'second@example.test'}).waitFor();
      await ui.capture('details');
      await page.keyboard.press('Escape');
    }
    await page.getByRole('button', { name: `Anthropic · ${identity}`, exact: true }).hover();
    if (pool) {
      await page.getByRole('tooltip').filter({ hasText: 'first@example.test' }).waitFor();
      await page.getByRole('tooltip').filter({ hasText: 'second@example.test' }).waitFor();
    }
    await ui.capture('accounts');
  },
};
