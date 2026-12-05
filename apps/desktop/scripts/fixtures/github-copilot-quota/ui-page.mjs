import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

const provider = {
  id: 'github-copilot',
  name: 'GitHub Copilot',
  source: 'user',
  connected: true,
  auth: {
    method: 'oauth',
    oauth: {
      flow: 'device-code',
      deviceAuthorizationUrl: 'https://github.com/login/device/code',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      clientId: 'Iv1.b507a08c87ecfe98',
      scopes: 'read:user',
    },
  },
  routing: { pi: { upstream: 'https://api.business.githubcopilot.com' } },
};

export default {
  name: 'github-copilot-quota',
  entry: './github-copilot-quota-fixture.tsx',
  viewport: { width: 560, height: 740 },
  real: 'ProviderAccountUsageModule, TodaySpendChip, useProviderAccountUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Live GitHub Copilot credentials/API and full settings navigation. Synthetic account only.',
  stubs: {
    ...organizationQuota.stubs,
    'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });`,
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
  },
  cases: {
    default: { about: 'Business plan: legacy Premium Requests individual budget bar, remaining count and Included buckets', data: {} },
    'ai-credits': { about: 'Business plan: token-based AI Credits individual budget aligns Settings and session chip', data: { aiCredits: true } },
    pooled: { about: 'Business plan: organization shared pool shows plan, pool notice and reset without fabricating 0%', data: { pooled: true } },
    free: { about: 'Free plan: finite Chat and Completions monthly windows', data: { free: true } },
    included: { about: 'Indeterminate personal quota renders plan badge and Included buckets without 0%', data: { includedOnly: true } },
    unavailable: { about: 'Rejected OAuth credentials never display 0% or an API-key-only remedy', data: { error: true } },
    stale: { about: 'Retained quota is labelled stale; the task chip hides old numbers', data: { stale: true } },
    narrow: { about: '320px settings card and task chip', viewport: { width: 320, height: 740 }, data: {} },
  },
  async ready(page) {
    await page.getByTestId('provider-usage-module').waitFor();
    await page.waitForFunction('!document.body.textContent.includes("quotaCard.waiting")');
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    if (ui.case === 'unavailable') {
      await settings.getByText(await ui.t('providerAccountUsage.githubCopilot.error.auth'), { exact: true }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 0);
    } else if (ui.case === 'included' || ui.case === 'pooled') {
      await settings.getByText('Business', { exact: true }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 0);
      assert.equal(await settings.getByText(await ui.t('quotaCard.noWindows'), { exact: true }).count(), 0);
    } else if (ui.case === 'free') {
      await settings.getByText('Free', { exact: true }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 2);
    } else {
      await settings.getByText('Business', { exact: true }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 1);
      if (ui.case === 'stale') {
        await settings.getByText(await ui.t('providerAccountUsage.kimi.stale'), { exact: true }).waitFor();
      }
    }
    const chip = page.getByTestId('copilot-task-chip');
    const chipText = await chip.textContent();
    if (['stale', 'unavailable', 'included', 'pooled'].includes(ui.case)) {
      assert.ok(!chipText.includes('82%'));
      assert.ok(!chipText.includes('0%'));
    } else if (ui.case === 'free') {
      assert.ok(chipText.includes('70%'));
      assert.ok(chipText.includes('75%'));
    } else if (ui.case === 'ai-credits') {
      assert.ok(chipText.includes('82%'));
      assert.ok(chipText.includes(await ui.t('providerAccountUsage.githubCopilot.window.ai_credits')));
    } else {
      assert.ok(chipText.includes('82%'));
      assert.ok(chipText.includes(await ui.t('providerAccountUsage.githubCopilot.window.premium_interactions')));
    }
    if (ui.case === 'default') {
      await chip.getByRole('button').first().focus();
      await page.getByTestId('quota-hover-card').last().getByRole('progressbar').first().waitFor();
      await ui.capture('task-details');
    }
  },
};
