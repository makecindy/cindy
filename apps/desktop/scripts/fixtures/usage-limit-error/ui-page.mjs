import assert from 'node:assert/strict';

const raw = "You've hit your session limit · resets 4:10pm (Asia/Shanghai)";
const summaryKey = {
  default: 'chat.errorBanner.usageLimitReached',
  narrow: 'chat.errorBanner.usageLimitReached',
  cancelled: 'chat.errorBanner.usageLimitReachedWithReset',
  tail: 'chat.errorBanner.usageLimitReachedWithReset',
  history: 'chat.errorBanner.usageLimitReached',
};

export default {
  name: 'usage-limit-error',
  entry: './usage-limit-error-fixture.tsx',
  viewport: { width: 720, height: 320 },
  real: 'ErrorBanner, ErrorTailErrorBanner, ErrorMessageCard, account usage-limit summary, automatic continuation notice and raw error disclosure',
  notCovered: 'Real account limits, reset-time resolution on the computer, the automatic continuation itself and cancelling it',
  cases: {
    'context-usage-unknown': { about: 'An unsent Pi message offers localized model reselection when usage cannot be verified' },
    default: { about: 'Waiting for the reset: the summary names the usage limit without expanding details' },
    cancelled: { about: 'No automatic continuation: the summary still names the limit and its expected reset' },
    tail: { about: 'Persisted error uses the same summary' },
    history: { about: 'Older error row in the message stream names the usage limit' },
    'gateway-history': { about: 'A saved personal Cindy AI budget error links to billing', viewport: { width: 380, height: 220 } },
    narrow: { about: 'Summary and actions wrap on a narrow display', viewport: { width: 320, height: 480 } },
    'acp-after-switch': { about: 'Both notices identify Antigravity and the same reset instead of the saved OpenAI source' },
    'acp-unknown-source': { about: 'Both notices retain the reset without naming an unverified source' },
    'acp-host-routed-history': { about: 'The historical quota card names Antigravity for a host-routed plugin source' },
  },
  async check(page, ui) {
    if (ui.case === 'gateway-history') {
      const card = page.getByTestId('error-message-card');
      await card.waitFor();
      if (ui.role === 'after') {
        await card.getByText(await ui.t('chat.errorBanner.gatewayQuotaExhausted'), { exact: true }).waitFor();
        await card.getByRole('button', { name: await ui.t('chat.errorBanner.viewBalance'), exact: true }).waitFor();
        assert.equal(await card.getByText(/budget_exceeded/).count(), 0);
      }
      return;
    }
    if (ui.case === 'context-usage-unknown') {
      await page.getByText(await ui.t('ipcError.MODEL_CONTEXT_USAGE_UNKNOWN')).waitFor();
      await page.getByRole('button', { name: await ui.t('chat.forkRecovery.selectModel') }).waitFor();
      await page.getByTitle(await ui.t('chat.errorBanner.retryTitle')).waitFor();
      return;
    }
    if (ui.case === 'acp-host-routed-history') {
      assert.ok(await page.getByText(/Antigravity.*2030/).isVisible());
      assert.equal(await page.getByText(/synthetic-host-source/).count(), 0);
      return;
    }
    if (ui.case === 'acp-after-switch' || ui.case === 'acp-unknown-source') {
      for (const location of ['acp-live', 'acp-reopened']) {
        const banner = page.getByTestId(location);
        const text = await banner.textContent();
        assert.equal(text.includes('Antigravity'), ui.case === 'acp-after-switch');
        assert.ok(!text.includes('OpenAI'));
        assert.match(text, /2030/);
      }
      return;
    }
    const withReset = summaryKey[ui.case].endsWith('WithReset');
    const summary = await ui.t(summaryKey[ui.case]);
    const visible = withReset
      ? page.getByText(summary.split('{{resetAt}}')[0], { exact: false })
      : page.getByText(summary, { exact: true });
    assert.ok(await visible.first().isVisible());
    assert.equal(await page.getByText(await ui.t('chat.errorBanner.replyFailed'), { exact: true }).count(), 0);
    const waiting = ui.case === 'default' || ui.case === 'narrow';
    assert.equal(
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.usageLimitAutoContinueCancel'), exact: true }).count(),
      waiting ? 1 : 0,
    );
    assert.equal(await page.getByText(raw, { exact: true }).count(), 0);
    await page.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true }).click();
    assert.ok(await page.getByText(raw, { exact: true }).isVisible());
  },
};
