import assert from 'node:assert/strict';

export default {
  name: 'task-execution-errors',
  entry: './task-execution-errors-fixture.tsx',
  viewport: { width: 560, height: 440 },
  real: 'Live ErrorBanner, failed automation banner, historical error card, subagent error notice, ErrorNotice, localized details and redaction',
  notCovered: 'Live scheduler execution, host transport and new-task navigation; covered separately by targeted tests',
  cases: {
    'remote-model-window': { about: 'A blocked remote switch explains stale metadata and how to recover', viewport: { width: 360, height: 440 } },
    'claude-login': { about: 'Claude session sign-in recovery in the live banner', viewport: { width: 560, height: 210 } },
    'claude-login-history': { about: 'Claude session sign-in guidance after reopening a task', viewport: { width: 320, height: 260 } },
    'unknown-outcome': { about: 'A Codex message whose outcome is unknown explains what to check and offers no resend', viewport: { width: 640, height: 200 } },
    'unknown-outcome-attachments': { about: 'The same explanation reminds the user to add attachments again', viewport: { width: 320, height: 320 } },
    'tools-unsupported': { about: 'An unsupported tool call offers model selection without resending', viewport: { width: 560, height: 240 } },
    'tools-unsupported-switched': { about: 'After switching models the retained request waits for an explicit retry', viewport: { width: 320, height: 300 } },
    'tools-unsupported-reopened': { about: 'A reopened task can continue manually after a model switch', viewport: { width: 320, height: 300 } },
    'tools-unsupported-staged': { about: 'A staged model choice permits manual retry before the next send', viewport: { width: 320, height: 300 } },
    'tools-unsupported-reopened-staged': { about: 'A reopened task can continue with a staged model choice', viewport: { width: 320, height: 300 } },
    'tools-unsupported-history': { about: 'A read-only past failure explains model tool support at 320 px', viewport: { width: 320, height: 300 } },
    'safety-refusal': { about: 'Provider safety refusal offers Switch model & retry and smart-route switch without same-model Retry', viewport: { width: 640, height: 300 } },
    'safety-refusal-switched': { about: 'Provider safety refusal unlocks Retry after manually switching to another model', viewport: { width: 640, height: 240 } },
    'plugin-resume-timeout': { about: 'A cold ACP resume timeout lets the user retry the retained message' },
    'moved-source-unavailable': { about: '#17191: the moved Pi task needs a connected model source', viewport: { width: 360, height: 240 } },
    'unsent-recovery': { about: '#14826: a retained queue head is unsent, at phone width', viewport: { width: 320, height: 300 } },
    'started-recovery': { about: '#14826: the same error after acceptance remains an interrupted reply', viewport: { width: 320, height: 300 } },
    'catalog-unconfirmed': { about: 'Unconfirmed model catalog retains the saved selection at 320 px', viewport: { width: 320, height: 440 } },
    'pr-dns': { about: 'Remote PR check DNS failure and actual probe time', viewport: { width: 320, height: 300 } },
    'pre-run-blocked': { about: '#10609: a confirmed startup check block explains that execution did not begin', viewport: { width: 320, height: 380 } },
    'embedded-schedule': { about: 'Embedded task failure keeps its warning without actions that replace the main route', viewport: { width: 320, height: 300 } },
    'missed-once': { about: 'A missed one-time automation names its time and offers run now, change time or skip', viewport: { width: 640, height: 480 } },
    'missed-once-narrow': { about: 'The same three answers at 320 px', viewport: { width: 320, height: 540 } },
    default: { about: 'Historical automatic execution failure' },
    narrow: { about: 'Automatic execution failure at 320 px', viewport: { width: 320, height: 540 } },
    history: { about: 'Historical task execution error' },
    subagent: { about: 'Subagent execution error' },
    'review-live-narrow': { about: '#10385: local missing-model recovery at 320 px', viewport: { width: 320, height: 540 } },
    'review-history-narrow': { about: '#10385: persisted missing-model recovery at 320 px', viewport: { width: 320, height: 540 } },
    'review-remote-narrow': { about: '#10385: remote task does not change local model settings', viewport: { width: 320, height: 540 } },
    'timeout-live': { about: '#10796: response timeout retains its cause and requires an explicit retry' },
    'timeout-history': { about: '#10796: persisted timeout uses the same localized guidance and details' },
    'resume-live': { about: '#10187: known resume refusal explains a usable recovery path and suppresses unchanged retry' },
    'resume-live-narrow': { about: '#10187: live refusal at 320 px', viewport: { width: 320, height: 540 } },
    'resume-history-narrow': { about: '#10187: persisted refusal at 320 px', viewport: { width: 320, height: 540 } },
    'plugin-sign-in': { about: '2026-11-30: a local plugin engine task whose account must sign in offers a sign-in button' },
    'plugin-action-required': { about: 'Plugin supplies a localized plain-text reason and a settings action' },
    'plugin-managed-sign-in': { about: 'A plugin-managed engine opens its own settings' },
    'plugin-managed-sign-in-narrow': { about: 'Plugin sign-in guidance at 320 px', viewport: { width: 320, height: 320 } },
    'plugin-sign-in-narrow': { about: '2026-11-30: plugin engine sign-in action at 320 px', viewport: { width: 320, height: 540 } },
  },
  async check(page, ui) {
    if (ui.case.startsWith('claude-login')) {
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.claudeSessionLoginMismatch'), { exact: true }).isVisible());
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
      return;
    }
    if (ui.case.startsWith('unknown-outcome')) {
      const key = ui.case === 'unknown-outcome' ? 'turnOutcomeUnknown' : 'turnOutcomeUnknownWithAttachments';
      assert.ok(await page.getByText(await ui.t(`chat.errorBanner.${key}`), { exact: true }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).count(), 0);
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
      return;
    }
    if (['tools-unsupported-switched', 'tools-unsupported-reopened', 'tools-unsupported-staged', 'tools-unsupported-reopened-staged'].includes(ui.case)) {
      const retry = page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true });
      assert.equal(await retry.count(), 0);
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.chooseAnotherModel'), exact: true }).click();
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.replyFailed'), { exact: true }).isVisible());
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
      await retry.click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
      return;
    }
    if (ui.case === 'tools-unsupported' || ui.case === 'tools-unsupported-history') {
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.modelToolsUnsupported'), { exact: true }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).count(), 0);
      const choose = page.getByRole('button', { name: await ui.t('chat.errorBanner.chooseAnotherModel'), exact: true });
      if (ui.case === 'tools-unsupported') {
        await choose.click();
        assert.equal(await page.locator('[data-choose-count]').getAttribute('data-choose-count'), '1');
      } else {
        assert.equal(await choose.count(), 0);
      }
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
      return;
    }
    if (ui.case === 'safety-refusal') {
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.providerSafetyRefusal'), { exact: true }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).count(), 0);
      assert.ok(await page.getByRole('button', { name: '换到 Claude Opus 4.6 继续', exact: true }).isVisible());
      const switchButton = page.getByRole('button', { name: await ui.t('chat.errorBanner.switchModelAndRetry'), exact: true });
      assert.ok(await switchButton.isVisible());
      await switchButton.click();
      assert.equal(await page.locator('[data-switch-model-count]').getAttribute('data-switch-model-count'), '1');
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true }).click();
      assert.ok(await page.getByText(/This content was flagged for possible cybersecurity risk/).isVisible());
      return;
    }
    if (ui.case === 'safety-refusal-switched') {
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.providerSafetyRefusal'), { exact: true }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.errorBanner.switchModelAndRetry'), exact: true }).count(), 0);
      const retryButton = page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true });
      assert.ok(await retryButton.isVisible());
      await retryButton.click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
      return;
    }
    if (ui.case === 'plugin-resume-timeout') {
      assert.ok(await page.getByText(await ui.t('chat.remoteError.PLUGIN_ENGINE_RESUME_TIMEOUT'), { exact: true }).isVisible());
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
      return;
    }
    if (ui.case === 'moved-source-unavailable') {
      assert.ok(await page.getByText(await ui.t('newChat.sourceDisconnected.description'), { exact: true }).isVisible());
      assert.ok(await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).isVisible());
      return;
    }
    if (ui.case === 'unsent-recovery' || ui.case === 'started-recovery') {
      const key = ui.case === 'unsent-recovery' ? 'chat.errorBanner.messageNotSent' : 'chat.errorBanner.replyFailed';
      assert.ok(await page.getByText(await ui.t(key), { exact: true }).isVisible());
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true }).click();
      assert.ok(await page.getByText(/REHYDRATE_FAILED/).isVisible());
      return;
    }
    if (ui.case.startsWith('missed-once')) {
      const notice = page.getByTestId('missed-once-schedule-banner');
      assert.match(await notice.innerText(), /每周数据检查/);
      assert.equal(await notice.getByText(/raw detail/).count(), 0);
      assert.equal(await notice.getByRole('button').count(), 3);
      await ui.capture('missed-once');
      await notice.getByRole('button', { name: await ui.t('scheduler.missedOnce.reschedule'), exact: true }).click();
      const field = page.getByLabel(await ui.t('scheduler.missedOnce.newTime'));
      const save = page.getByRole('button', { name: await ui.t('scheduler.missedOnce.save'), exact: true });
      await field.fill('2020-01-01T09:00');
      assert.ok(await save.isDisabled());
      const next = new Date(Date.now() + 2 * 86_400_000);
      const pad = (value) => String(value).padStart(2, '0');
      await field.fill(`${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T09:30`);
      await ui.capture('missed-once-reschedule');
      await save.click();
      await page.waitForFunction((cron) => document.documentElement.dataset.missedAnswer === `fixture-once ${cron}`,
        `30 9 ${next.getDate()} ${next.getMonth() + 1} *`);
      return;
    }
    if (ui.case === 'embedded-schedule') {
      const notice = page.getByTestId('unread-failed-schedule-banner');
      assert.ok(await notice.isVisible());
      assert.equal(await notice.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.health.actions.resolveWithAi'), exact: true }).count(), 0);
      const show = notice.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true });
      await show.click();
      assert.ok(await notice.getByText(/provider identity does not match/).isVisible());
      assert.equal(await notice.getByRole('button', { name: await ui.t('chat.errorBanner.diagnose'), exact: true }).count(), 0);
      return;
    }
    if (ui.case === 'pre-run-blocked') {
      const notice = page.getByTestId('unread-failed-schedule-banner');
      assert.ok(await notice.getByText(/Release monitor.*release-check\.mjs.*HTTP 404.*4/s).isVisible());
      assert.ok(await notice.getByText(await ui.t('chat.unreadFailedScheduleBanner.preRunBlocked'), { exact: true }).isVisible());
      const show = notice.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true });
      assert.equal(await show.getAttribute('aria-expanded'), 'false');
      await show.click();
      assert.ok(await notice.getByText(/pre-run hook failed with exit code 1/).isVisible());
      return;
    }
    if (ui.case === 'pr-dns') {
      const notice = page.getByTestId('unread-failed-schedule-banner');
      assert.ok(await notice.isVisible());
      assert.match(await notice.innerText(), /Build Mac/);
      assert.match(await notice.innerText(), /api\.github\.com/);
      return;
    }
    if (ui.case.startsWith('review-')) {
      assert.ok(await page.getByText(await ui.t('chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL'), { exact: true }).isVisible());
      const expected = ui.case === 'review-remote-narrow' ? 0 : 1;
      for (const key of ['settings.tabs.providers', 'settings.sections.auxiliaryModels']) {
        assert.equal(await page.getByRole('button', { name: await ui.t(key), exact: true }).count(), expected);
      }
      return;
    }
    if (ui.case === 'plugin-action-required') {
      await page.getByText(/Example Worker[:：]/).waitFor({ state: 'visible' });
      const retry = page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true });
      await retry.click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
      await page.getByRole('button', {
        name: await ui.t('chat.errorBanner.openNamedPluginSettings', { pluginName: 'Example Worker' }),
        exact: true,
      }).click();
      await page.locator('[data-route="/plugins?ghost=example-worker&section=settings&device=local"]')
        .waitFor({ state: 'visible' });
      return;
    }
    if (ui.case.startsWith('plugin-managed-sign-in')) {
      const message = await ui.t('chat.errorBanner.pluginLoginRequired', { pluginName: 'Example Worker' });
      await page.getByText(message, { exact: true }).waitFor({ state: 'visible' });
      const action = page.getByRole('button', { name: await ui.t('chat.errorBanner.openPluginSettings'), exact: true });
      assert.ok(await action.isVisible());
      await action.click();
      await page.locator('[data-route="/plugins?ghost=example-worker&section=settings&device=local"]')
        .waitFor({ state: 'visible' });
      return;
    }
    if (ui.case.startsWith('plugin-sign-in')) {
      assert.ok(await page.getByText(await ui.t('chat.subscriptionAccountError.loginRequired'), { exact: true }).isVisible());
      assert.ok(await page.getByRole('button', { name: await ui.t('chat.errorBanner.pluginEngineSignIn'), exact: true }).isVisible());
      return;
    }
    const show = page.getByRole('button', { name: await ui.t('chat.errorBanner.networkShowRaw'), exact: true });
    const diagnose = page.getByRole('button', { name: await ui.t('chat.errorBanner.diagnose'), exact: true });
    assert.equal(await show.getAttribute('aria-expanded'), 'false');
    assert.equal(await diagnose.count(), 0);
    const resume = ui.case.startsWith('resume-');
    const timeout = ui.case.startsWith('timeout-');
    if (ui.case === 'catalog-unconfirmed') {
      assert.ok(await page.getByText(await ui.t('chat.unreadFailedScheduleBanner.modelCatalogUnconfirmed'), { exact: true }).isVisible());
    }
    if (resume) {
      assert.ok(await page.getByText(await ui.t('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'), { exact: true }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).count(), 0);
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
    }
    if (timeout) {
      assert.ok(await page.getByText(await ui.t('chat.remoteError.REMOTE_AGENT_TIMEOUT'), { exact: true }).isVisible());
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
    }
    await show.click();
    if (ui.case === 'remote-model-window') {
      assert.ok(await page.getByText(/from example-small to example-large\. The remote model catalog is stale/).isVisible());
      assert.ok(await page.getByText(/Select the previous model or retry after the catalog refreshes/).isVisible());
    } else if (ui.case === 'catalog-unconfirmed') {
      assert.ok(await page.getByText(/\[MODEL_CATALOG_UNCONFIRMED\]/).isVisible());
    } else if (timeout) {
      assert.ok(await page.getByText(/\[INVOKE_TIMEOUT\] no invoke-result within 30000ms/).isVisible());
    } else if (resume) {
      assert.ok(await page.getByText(/this conversation cannot be resumed on this computer/).isVisible());
    } else {
      assert.ok(await page.getByText(/provider identity does not match/).isVisible());
      assert.equal(await page.getByText(/private-fixture-value/).count(), 0);
    }
    await diagnose.click();
    assert.equal(await page.locator('[data-diagnosis-count]').getAttribute('data-diagnosis-count'), '1');
    if (ui.case === 'timeout-live') {
      await page.getByRole('button', { name: await ui.t('sharedTaskRecovery.choose'), exact: true }).click();
      assert.equal(await page.locator('[data-choose-count]').getAttribute('data-choose-count'), '1');
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '0');
      await page.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).click();
      assert.equal(await page.locator('[data-retry-count]').getAttribute('data-retry-count'), '1');
    }
  },
};
