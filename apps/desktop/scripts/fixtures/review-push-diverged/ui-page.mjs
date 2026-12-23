import assert from 'node:assert/strict';

export default {
  name: 'review-push-diverged',
  entry: './fixture.tsx',
  viewport: { width: 520, height: 320 },
  real: 'ConfirmDialogProvider, ConfirmDialog three-action diverged push confirmation, themes and locale strings',
  notCovered: 'Git push IPC and composer draft insertion; covered by pushOps.git-integration and unit tests',
  cases: {
    default: {
      about: 'Clean conflict-free diverged push offers Sync and push as primary action alongside Force push',
    },
    conflict: {
      about: 'Conflicting diverged push lists conflicting files and offers Resolve with Agent alongside Force push',
    },
  },
  async check(page, ui) {
    const dialog = page.getByRole('alertdialog');
    await dialog.waitFor();
    const primaryLabel =
      ui.case === 'default'
        ? await ui.t('rightSidebar.review.push.syncAndPushConfirm')
        : await ui.t('rightSidebar.review.push.askAgentSyncConfirm');
    const primary = dialog.getByRole('button', { name: primaryLabel, exact: true });
    await primary.waitFor();
    assert.ok(await primary.evaluate((button) => document.activeElement === button));
    const backgroundStyles = () => page.locator('#root').evaluate((root) => {
      const style = getComputedStyle(root);
      return [style.pointerEvents, style.getPropertyValue('--removed-body-scroll-bar-size').trim()];
    });
    const locked = await backgroundStyles();
    assert.ok(await dialog.evaluate((panel) => {
      const overlay = panel.parentElement;
      return getComputedStyle(document.body).pointerEvents === 'none' &&
        document.elementFromPoint(2, 2) === overlay &&
        document.getElementById('root')?.getAttribute('aria-hidden') === 'true';
    }));
    await dialog
      .getByRole('button', { name: await ui.t('rightSidebar.review.push.forceConfirm'), exact: true })
      .waitFor();
    await ui.capture(ui.case);
    await primary.click();
    assert.equal(await page.getByTestId('push-choice').textContent(), 'confirm');
    await dialog.waitFor({ state: 'detached' });
    await page.locator('[data-confirm-dialog-overlay]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => !document.body.hasAttribute('data-scroll-locked'));
    assert.ok(await page.locator('#root').evaluate((root) =>
      !root.hasAttribute('aria-hidden') &&
      getComputedStyle(document.body).pointerEvents === 'auto' &&
      root.contains(document.elementFromPoint(2, 2)),
    ));
    assert.deepEqual(locked, await backgroundStyles());
  },
};
