import assert from 'node:assert/strict';
import settings from '../provider-share-sources/ui-page.mjs';

const { ['src/renderer/components/settings/ProviderAccountUsageModule']: _usage, ...stubs } = settings.stubs;
const show = (page, id) => page.locator(`[data-listed-source="local:${id}"]`).click();
const requests = page => page.evaluate(() => window.providerSourcesFixture.requests);
const replyLog = page => page.evaluate(() => window.providerSourcesFixture.replies);
const refreshFinished = (page, label) => page.waitForFunction(text =>
  [...document.querySelectorAll('[data-testid=provider-usage-module] button')]
    .some(button => button.textContent === text && !button.disabled), label);

export default {
  name: 'mixed-provider-account-usage',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 800 },
  real: 'ProvidersSection, provider detail navigation, ProviderAccountUsageModule, useProviderAccountUsage, QuotaHoverCard, localization and themes',
  notCovered: 'Synthetic provider catalog and controlled host responses matching resolver selection; actual network requests, credential storage and native integration are tested separately.',
  stubs,
  cases: {
    default: { about: 'A mixed Claude Code DeepSeek and Pi OpenCode Go provider displays only the selected DeepSeek balance; refresh updates it.' },
    'single-upstream': { about: 'DeepSeek-only and OpenCode Go-only detail cards retain their respective balance or quota actions.' },
    switch: { about: 'A delayed DeepSeek refresh cannot overwrite the OpenCode Go card when the user switches suppliers.' },
  },
  async ready(page, ui) {
    await page.locator('[data-listed-source="local:qa-mixed"]').waitFor();
  },
  async check(page, ui) {
    const card = page.getByTestId('provider-usage-module');
    const balanceRefresh = card.getByRole('button', { name: await ui.t('providerAccountUsage.deepSeek.refresh') });
    const quotaRefresh = card.getByRole('button', { name: await ui.t('providerAccountUsage.kimi.refresh') });
    if (ui.case === 'single-upstream') {
      await show(page, 'qa-deepseek');
      await card.getByText(/194[.,]06/).waitFor();
      assert.equal(await quotaRefresh.count(), 0);
      await ui.capture('deepseek');
      await show(page, 'qa-opencode');
      await card.getByText('70%', { exact: true }).waitFor();
      assert.equal(await balanceRefresh.count(), 0);
      await quotaRefresh.click();
      await card.getByText('60%', { exact: true }).waitFor();
      await ui.capture('opencode');
      assert.deepEqual((await requests(page)).filter(r => r.forceRefresh).map(r => r.providerId), ['qa-opencode']);
      return;
    }
    await show(page, 'qa-mixed');
    await page.waitForFunction(() => window.providerSourcesFixture.requests.some(r => r.providerId === 'qa-mixed'));
    await card.locator('button').first().waitFor();
    if (await balanceRefresh.count()) await card.getByText(/194[.,]06/).waitFor();
    else await refreshFinished(page, await ui.t('providerAccountUsage.kimi.refresh'));
    await ui.capture('detail-before-refresh');
    const hadBalanceRefresh = await balanceRefresh.count() === 1;
    await (hadBalanceRefresh ? balanceRefresh : quotaRefresh).click();
    if (ui.case === 'switch') {
      await page.waitForFunction(() => window.providerSourcesFixture.refreshPending);
      await show(page, 'qa-opencode');
      await card.getByText('70%', { exact: true }).waitFor();
      await page.evaluate(() => window.providerSourcesFixture.releaseRefresh());
      await page.waitForFunction(() => window.providerSourcesFixture.replies.some(r => r.providerId === 'qa-mixed' && r.forceRefresh));
      await ui.capture('detail-after-late-refresh');
      assert.equal(await balanceRefresh.count(), 0);
      assert.equal(await card.getByText(/180[.,]00/).count(), 0);
      assert.ok(await quotaRefresh.isVisible());
      assert.ok(await card.getByText('70%', { exact: true }).isVisible());
      await show(page, 'qa-mixed');
      if (hadBalanceRefresh) await card.getByText(/180[.,]00/).waitFor();
      await ui.capture('reopen-original');
      assert.equal(hadBalanceRefresh, true);
    } else {
      if (hadBalanceRefresh) await card.getByText(/180[.,]00/).waitFor();
      else await refreshFinished(page, await ui.t('providerAccountUsage.kimi.refresh'));
      await ui.capture('detail-after-refresh');
      console.log('controlled host requests', JSON.stringify(await requests(page)), 'replies', JSON.stringify(await replyLog(page)));
      assert.equal(hadBalanceRefresh, true, 'mixed provider must offer DeepSeek balance refresh, not OpenCode Go quota refresh');
      assert.equal(await quotaRefresh.count(), 0);
      assert.ok(await card.getByText(/180[.,]00/).isVisible());
      assert.equal(await card.locator('time[datetime]').count(), 1);
    }
    assert.deepEqual((await requests(page)).filter(r => r.forceRefresh).map(r => r.providerId), ['qa-mixed']);
    assert.deepEqual((await replyLog(page)).filter(r => r.forceRefresh), [{ providerId: 'qa-mixed', forceRefresh: true, kind: 'deepseek-balance' }]);
  },
};
