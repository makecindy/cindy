import assert from 'node:assert/strict';

export default {
  name: 'spreadsheet-file-preview',
  entry: './fixture.tsx',
  cases: {
    default: { about: 'CSV defaults to tabular view and switches to raw source cleanly' },
    xlsx: { about: 'XLSX renders grid with column letters and switches between worksheets' },
  },
  viewport: { width: 720, height: 520 },
  real: 'FileBodyView, SpreadsheetTable, XlsxPreview, SegmentedControl, PlaintextEditor, translations and theme',
  notCovered: 'Main-process ExcelJS worker thread, real filesystem reads and remote cache fetch',
  async ready(page) {
    await page.locator('table').waitFor({ state: 'visible' });
  },
  async check(page, ui) {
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
