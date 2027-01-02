import assert from 'node:assert/strict';

export default {
  name: 'update-no-space',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 260 },
  real: 'Check for updates and its toast after a failed download, with the real localized text',
  notCovered: 'Filling a real disk and downloading a real update',
  cases: {
    default: { about: 'The download could not be written, so the toast says how much space to free' },
    network: { about: 'Other download failures keep the existing text' },
  },
  async check(page, ui) {
    await page.getByRole('button', { name: await ui.t('titleBar.menuItems.checkForUpdates'), exact: true }).click();
    const size = { darwin: 6, linux: 7, win32: 9 }[ui.platform];
    const text = ui.case === 'network'
      ? await ui.t('titleBar.updateCheckToast.downloadFailed')
      : await ui.t('titleBar.updateCheckToast.downloadNoSpace', { size });
    const toast = page.getByRole('alert');
    await toast.waitFor();
    assert.equal((await toast.innerText()).trim(), text);
    const box = await toast.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 760);
  },
};
