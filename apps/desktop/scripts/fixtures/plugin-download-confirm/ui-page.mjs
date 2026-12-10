import assert from 'node:assert/strict';

export default {
  name: 'plugin-download-confirm',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 680 },

  real: 'GhostConfirmDialogHost and Cindy’s standard confirmation dialog',
  notCovered: 'Network and filesystem are not touched; the download request is simulated.',
  cases: { default: { about: 'Droid download confirmation with host facts and one plugin note' } },
  async check(page, ui) {
    const key = 'settings.ghosts.downloadConsent.';
    const facts = await ui.t(key + 'facts', { host: 'downloads.factory.ai', filename: 'droid-darwin-arm64.zip', size: '42,380,160 B' });
    const note = await ui.t(key + 'pluginNote', { note: '安装 Factory Droid 后，即可在绑定的企业模型中使用此插件。' });
    const title = await ui.t(key + 'title');
    await ui.emit('download-confirm', {
      requestId: 'fixture', ghostId: 'droid', ghostName: 'Factory Droid',
      title, body: facts + '\n\n' + note, confirmText: '安装 Droid', cancelText: null, danger: false,
    });
    const dialog = page.getByRole('alertdialog');
    await dialog.getByText(title, { exact: true }).waitFor();
    await dialog.getByText(/downloads\.factory\.ai/).waitFor();
    await dialog.getByText('Factory Droid', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('link').count(), 0);
    const box = await dialog.getByRole('button', { name: '安装 Droid' }).boundingBox();
    const width = await page.evaluate(() => window.innerWidth);
    assert.ok(box && box.height >= 36 && box.x >= 0 && box.x + box.width <= width);
    await ui.capture('confirm-download');
  },
};
