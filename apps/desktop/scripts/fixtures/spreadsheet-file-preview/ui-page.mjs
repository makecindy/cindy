import assert from 'node:assert/strict';

export default {
  name: 'spreadsheet-file-preview',
  entry: './fixture.tsx',
  cases: {
    default: { about: 'CSV defaults to tabular view and switches to raw source cleanly' },
    multiline: { about: 'Long CSV measures wrapped rows before virtual scrolling' },
    xlsx: { about: 'XLSX renders grid with column letters and switches between worksheets' },
  },
  viewport: { width: 720, height: 520 },
  real: 'FileBodyView, SpreadsheetTable, XlsxPreview, SegmentedControl, PlaintextEditor, translations and theme',
  notCovered: 'Main-process ExcelJS worker thread, real filesystem reads and remote cache fetch',
  async ready(page) {
    await page.locator('table').waitFor({ state: 'visible' });
  },
  async check(page, ui) {
    if (ui.case === 'multiline') {
      const cell = page.getByRole('cell', { name: '仓库 1', exact: true });
      await cell.waitFor({ state: 'visible' });
      const table = page.locator('table');
      // Once the first window is measured, move it offscreen. A fixed estimate
      // would shrink the table as those known tall rows turn into a spacer.
      const heightBefore = await table.evaluate((el) => el.getBoundingClientRect().height);
      await table.evaluate((el) => { el.parentElement.scrollTop = 3600; });
      await page.waitForFunction(() => !Array.from(document.querySelectorAll('tbody td'))
        .some((cell) => cell.textContent === '仓库 1'));
      const spacerHeight = await table.locator('tbody tr').first().evaluate((el) => {
        const firstRow = el.nextElementSibling?.querySelector('th');
        const rowsBefore = Number(firstRow?.textContent) - 2;
        return el.getBoundingClientRect().height - rowsBefore * 30;
      });
      assert.ok(spacerHeight > 0, 'top spacer includes measured multiline rows');
      const heightAfter = await table.evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(heightAfter >= heightBefore, 'measured rows retain their height offscreen');
      const scrollBefore = await table.evaluate((el) => el.parentElement.scrollTop);
      const toggle = page.getByRole('button', { name: 'Toggle file tab' });
      await toggle.click();
      await table.waitFor({ state: 'hidden' });
      assert.equal(await table.count(), 1, 'hidden tab retains the mounted preview');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await toggle.click();
      await table.waitFor({ state: 'visible' });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const scrollAfter = await table.evaluate((el) => el.parentElement.scrollTop);
      assert.equal(scrollAfter, scrollBefore, `reopening the tab keeps the scroll offset (${scrollBefore} → ${scrollAfter})`);
      return;
    }

    if (ui.case === 'xlsx') {
      await page.getByRole('cell', { name: '华东', exact: true }).waitFor({ state: 'visible' });
      assert.equal(
        await page.getByRole('tab', { name: '一月', exact: true }).getAttribute('aria-selected'),
        'true',
      );
      await page.getByRole('tab', { name: '二月', exact: true }).click();
      await page.getByRole('cell', { name: '键盘', exact: true }).waitFor({ state: 'visible' });
      assert.equal(
        await page.getByRole('tab', { name: '二月', exact: true }).getAttribute('aria-selected'),
        'true',
      );
      await page.getByRole('tab', { name: '一月', exact: true }).click();
      await page.getByRole('cell', { name: '华东', exact: true }).waitFor({ state: 'visible' });
      return;
    }

    await page.getByRole('cell', { name: '上海,浦东', exact: true }).waitFor({ state: 'visible' });
    const sourceLabel = await ui.t('ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView');
    const tableLabel = await ui.t('ccAgent.workdirBrowse.fileBody.spreadsheet.tableView');
    await page.getByRole('radio', { name: sourceLabel, exact: true }).click();
    await page.locator('.cm-editor').waitFor({ state: 'visible' });
    assert.equal(await page.locator('table').count(), 0);
    await page.getByRole('radio', { name: tableLabel, exact: true }).click();
    await page.locator('table').waitFor({ state: 'visible' });
  },
};
