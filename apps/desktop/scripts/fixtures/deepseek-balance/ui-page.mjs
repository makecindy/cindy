import assert from 'node:assert/strict';

export default {
  name: 'deepseek-balance',
  entry: './fixture.tsx',
  viewport: { width: 560, height: 420 },
  real: 'ProviderAccountUsageModule, useProviderAccountUsage, QuotaHoverCard, localization and themes',
  notCovered: 'Simulated account responses. No real API key, live refresh or native surfaces.',
  cases: {
    default: { about: 'A successful refresh updates the amount and timestamp. A failed refresh keeps both.', data: {} },
    expired: { about: 'An older balance retains its timestamp and shows the refresh error.', data: { expired: true } },
    error: { about: 'The initial read failed. No amount or timestamp is shown.', data: { error: true } },
    suspended: { about: 'A suspended provider does not offer an inactive refresh control.', data: { suspended: true } },
    'key-change': { about: 'On a provider change the card clears the old amount and date before showing the new account.', viewport: { width: 320, height: 480 }, data: {} },
    narrow: { about: 'The balance and refresh control fit a 320px settings pane.', viewport: { width: 320, height: 480 }, data: {} },
  },
  async check(page, ui) {
    const card = page.getByTestId('provider-usage-module');
    const timestamp = card.locator('time[datetime]');
    const refresh = card.getByRole('button', { name: await ui.t('providerAccountUsage.deepSeek.refresh') });
    const error = card.getByText(await ui.t('providerAccountUsage.deepSeek.refreshFailed'), { exact: true });
    if (ui.case === 'suspended') {
      await card.waitFor();
      assert.equal(await refresh.count(), 0);
      assert.equal(await timestamp.count(), 0);
      return;
    }
    if (ui.case === 'error') {
      await card.getByText(await ui.t('providerAccountUsage.error.server'), { exact: true }).waitFor();
      assert.equal(await timestamp.count(), 0);
      return;
    }
    await card.getByText(/194[.,]06/).waitFor();
    const before = await timestamp.getAttribute('datetime');
    assert.ok(before);
    assert.equal(await card.getByRole('progressbar').count(), 0);
    if (ui.case === 'expired') {
      await error.waitFor();
    } else if (ui.case === 'key-change') {
      assert.equal(await page.evaluate(() => window.__uiPage.emit('maker:provider:changed', {})), 1);
      await card.getByText(/194[.,]06/).waitFor({ state: 'detached' });
      assert.equal(await timestamp.count(), 0);
      assert.equal(await card.getByText(/80[.,]00/).count(), 0);
      await page.evaluate(() => window.__uiPage.emit('deepseek-fixture-balance-ready', {}));
      await card.getByText(/80[.,]00/).waitFor();
      assert.ok(Date.parse(await timestamp.getAttribute('datetime')) > Date.parse(before));
    } else if (ui.case === 'default') {
      await refresh.click();
      await card.getByText(/180[.,]00/).waitFor();
      const after = await timestamp.getAttribute('datetime');
      assert.ok(Date.parse(after) > Date.parse(before));
      await refresh.click();
      await error.waitFor();
      assert.equal(await timestamp.getAttribute('datetime'), after);
      await card.getByText(/180[.,]00/).waitFor();
    } else {
      assert.ok(await refresh.isVisible());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }
  },
};
