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
    const filename = 'droid-' + 'enterprise-release-universal-'.repeat(5) + '64-m1.tar.gz';
    const title = await ui.t(key + 'title');
    await ui.emit('download-confirm', {
      requestId: 'fixture', ghostId: 'droid', ghostName: 'Factory Droid',
      title, body: '', confirmText: '安装 Droid', cancelText: null, danger: false,
      download: { hostname: 'downloads.factory.ai', filename, bytes: 42_380_160,
        note: '安装 Factory Droid 后，即可在绑定的企业模型中使用此插件。' },
    });
    const dialog = page.getByRole('alertdialog');
    await dialog.getByText(title, { exact: true }).waitFor();
    await dialog.getByText(/downloads\.factory\.ai/).waitFor();
    await dialog.getByText('Factory Droid', { exact: true }).waitFor();
    const size = dialog.getByText(/40\.4 MB/);
    await size.waitFor();
    assert.equal((await size.getAttribute('title'))?.replace(/[^0-9]/g, ''), '42380160');
    const name = dialog.locator('bdi');
    await name.waitFor();
    const layout = await name.evaluate(node => {
      const head = node.firstElementChild;
      const tail = node.lastElementChild;
      return { singleLine: getComputedStyle(head).whiteSpace === 'nowrap', clipped: head.scrollWidth > head.clientWidth,
        ellipsis: getComputedStyle(head).textOverflow, suffix: tail.textContent,
        fits: tail.getBoundingClientRect().right <= node.parentElement.getBoundingClientRect().right };
    });
    assert.deepEqual(layout, { singleLine: true, clipped: true, ellipsis: 'ellipsis', suffix: '64-m1.tar.gz', fits: true });
    assert.equal(await dialog.getByRole('link').count(), 0);
    const box = await dialog.getByRole('button', { name: '安装 Droid' }).boundingBox();
    const width = await page.evaluate(() => window.innerWidth);
    assert.ok(box && box.height >= 36 && box.x >= 0 && box.x + box.width <= width);
    await ui.capture('confirm-download');
  },
};
