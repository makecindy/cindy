import assert from 'node:assert/strict';

export default {
  name: 'companion-delete-receipt',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 600 },
  real: 'BotDeleteDialog, local settings target, botStore and ToastContainer with a simulated preload receipt',
  notCovered: 'Actual IPC, database, cloud and cross-device deletion',
  cases: { default: { about: 'A demoted buddy returns a local-only deletion receipt' } },
  async check(page, ui) {
    await page.getByRole('button', { name: await ui.t('bots.lifecycle.delete'), exact: true }).click();
    const receipt = page.getByText(await ui.t('bots.lifecycle.localCopyDeleted'), { exact: true });
    await receipt.waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('alertdialog').count(), 0);
    await ui.capture('receipt');
  },
};
