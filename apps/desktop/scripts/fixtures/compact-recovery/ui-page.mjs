import assert from 'node:assert/strict';

export default {
  name: 'compact-recovery',
  entry: './compact-recovery-fixture.tsx',
  viewport: { width: 560, height: 320 },
  real: 'ErrorBanner, ErrorMessageCard, legacy error classification and localized compact recovery guidance',
  notCovered: 'Live provider compaction and host rollover; recovery behavior is covered by targeted tests',
  cases: {
    'media-live': { about: 'Continue in text after an ACP media limit without resending images' },
    'media-tail': { about: 'Continue from persisted media limit at narrow width', viewport: { width: 320, height: 440 } },
    default: { about: 'Encrypted compact failure retains Retry and explains the cause' },
    legacy: { about: 'Older host error no longer claims the input is oversized' },
    history: { about: 'Persisted compact error displays the corrected explanation' },
    'legacy-split': { about: 'Older host live error with discarded ciphertext details' },
    'history-split': { about: 'Persisted legacy error with discarded ciphertext details' },
    overflow: { about: 'Concrete context overflow retains its own guidance' },
    'pi-retry-noop': { about: 'Pi retry guidance when there is no history to compact' },
    'pi-estimate': { about: 'Local estimate before sending a Pi tool continuation', viewport: { width: 320, height: 440 } },
    'input-item-limit': { about: 'Input count limit on a reopened task without pending text', viewport: { width: 320, height: 440 } },
    'overflow-tail': { about: 'Reopened request overflow without a queued input', viewport: { width: 320, height: 440 } },
    narrow: { about: 'Recovery guidance at 320 px', viewport: { width: 320, height: 440 } },
  },
  async check(page, ui) {
    if (ui.case.startsWith('media-')) {
      assert.ok(await page.getByText(await ui.t('chat.errorBanner.acpInlineMediaLimit'), { exact: true }).isVisible());
      await page.getByTitle(await ui.t('chat.errorBanner.continueWithText'), { exact: true }).click();
      assert.equal(await page.locator('[data-continues]').getAttribute('data-continues'), '1');
      assert.equal(await page.locator('[data-retries]').getAttribute('data-retries'), '0');
      return;
    }
    if (ui.case === 'pi-retry-noop') {
      const guidance = page.getByText(await ui.t('chat.errorBanner.piRetryContextCompactionNoop'), { exact: true });
      assert.equal(await guidance.count(), 2);
      assert.ok(await guidance.first().isVisible());
      assert.ok(await guidance.last().isVisible());
      return;
    }
    if (ui.case === 'input-item-limit' || ui.case === 'pi-estimate') {
      const key = ui.case === 'pi-estimate' ? 'chat.errorBanner.piContextWindowEstimate' : 'chat.errorBanner.inputItemLimit';
      assert.ok(await page.getByText(await ui.t(key), { exact: true }).isVisible());
      assert.equal(await page.getByTitle(await ui.t('chat.errorBanner.retryTitle'), { exact: true }).count(), 0);
      return;
    }
    const overflow = ui.case.startsWith('overflow');
    const expected = overflow ? 'chat.errorBanner.contextOverflow' : 'chat.errorBanner.remoteCompactEncryptedContent';
    const other = overflow ? 'chat.errorBanner.remoteCompactEncryptedContent' : 'chat.errorBanner.contextOverflow';
    assert.ok(await page.getByText(await ui.t(expected), { exact: true }).isVisible());
    assert.equal(await page.getByText(await ui.t(other), { exact: true }).count(), 0);
    if (ui.case === 'overflow-tail') {
      assert.equal(await page.getByTitle(await ui.t('chat.errorBanner.retryTitle'), { exact: true }).count(), 0);
    } else if (!ui.case.startsWith('history')) {
      await page.getByTitle(await ui.t('chat.errorBanner.retryTitle'), { exact: true }).click();
      assert.equal(await page.locator('[data-retries]').getAttribute('data-retries'), '1');
    }
  },
};
