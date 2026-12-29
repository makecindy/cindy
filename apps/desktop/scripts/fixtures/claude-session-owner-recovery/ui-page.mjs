import assert from 'node:assert/strict';

export default {
  name: 'claude-session-owner-recovery',
  entry: './claude-session-owner-recovery-fixture.tsx',
  viewport: { width: 760, height: 420 },
  real: 'ErrorBanner, history origin lookup, unsent message collection, the copy confirmation and the draft handed to the copy',
  notCovered: 'Claude account checks, moving native history and creating the native copy; those run in the real app',
  cases: {
    default: { about: 'Switch back to the original computer or continue in a copy' },
    copy: { about: 'The copy asks first, then keeps the unsent message and its attachment for the user to send' },
    'switch-failed': { about: 'A failed switch keeps the message unsent' },
    'copy-only': { about: 'No earlier computer is known, so the copy is offered beside retrying after signing back in' },
    'switch-only': { about: 'Companion chats cannot be copied, so only switching back is offered' },
    narrow: { about: 'Both actions at 320 px', viewport: { width: 320, height: 480 } },
  },
  async check(page, ui) {
    const state = page.locator('[data-sent]');
    const back = page.getByRole('button', { name: await ui.t('chat.errorBanner.claudeSessionOwnerSwitchBack', { computer: 'Study Mac' }), exact: true });
    const copy = page.getByRole('button', { name: await ui.t('chat.errorBanner.claudeSessionOwnerContinueInCopy'), exact: true });
    assert.ok(await page.getByText(await ui.t('chat.errorBanner.claudeSessionLoginMismatch'), { exact: true }).isVisible());
    if (ui.case !== 'copy-only') await back.waitFor();
    assert.equal(await page.getByTitle(await ui.t('chat.errorBanner.retryTitle'), { exact: true }).count(), ui.case === 'copy-only' ? 1 : 0);
    assert.equal(await back.count(), ui.case === 'copy-only' ? 0 : 1);
    assert.equal(await copy.count(), ui.case === 'switch-only' ? 0 : 1);
    const card = await page.locator('[data-ui-page-subject] > *').first().boundingBox();
    for (const action of [back, copy]) {
      if (!await action.count()) continue;
      const box = await action.boundingBox();
      assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width, 'recovery actions stay inside the notice');
    }
    if (ui.case === 'copy') {
      await copy.click();
      const dialog = page.getByRole('alertdialog');
      await dialog.waitFor();
      assert.equal(await state.getAttribute('data-forks'), '0');
      await ui.capture('copy-confirm');
      await dialog.getByRole('button', { name: await ui.t('chat.errorBanner.claudeSessionOwnerCopyConfirm'), exact: true }).click();
      await page.locator('[data-draft-text="Please add the totals"][data-draft-files="totals.csv"]').waitFor();
      assert.equal(await state.getAttribute('data-sent'), '0');
      return;
    }
    if (ui.case === 'copy-only') return;
    await back.click();
    await page.locator('[data-switches="1"]').waitFor();
    assert.equal(await state.getAttribute('data-sent'), ui.case === 'switch-failed' ? '0' : '1');
  },
};
