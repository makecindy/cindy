import assert from 'node:assert/strict';

export default {
  name: 'tax-invoice-dialog',
  entry: './preview.tsx',
  viewport: { width: 800, height: 680 },
  real: 'TaxInvoiceDialog, SegmentedControl, FormField, Input, Button, billing money/date formatting and localized strings',
  notCovered: 'Real Model Access API traffic, main/preload IPC, and native mail client launch',
  cases: {
    default: { about: 'Personal self-service invoice request form with prefilled email' },
    company: { about: 'Company tab showing stamped reimbursement statement policy and mail action' },
    requested: { about: 'REQUESTED invoice status detail view with withdraw button' },
    issued: { about: 'ISSUED invoice status detail view with invoice number and copy button' },
  },
  async check(page, ui) {
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    // DESIGN.md §4: a theme overriding the dialog roles must be reflected
    // in both titles and descriptions, even when the default colors match.
    const headerColors = await dialog.getByRole('heading').evaluate((heading) => {
      const header = heading.parentElement;
      header.style.setProperty('--confirm-title', 'rgb(12, 34, 56)');
      header.style.setProperty('--confirm-desc', 'rgb(65, 43, 21)');
      const colors = [getComputedStyle(heading).color, getComputedStyle(heading.nextElementSibling).color];
      header.style.removeProperty('--confirm-title');
      header.style.removeProperty('--confirm-desc');
      return colors;
    });
    assert.deepEqual(headerColors, ['rgb(12, 34, 56)', 'rgb(65, 43, 21)']);
    if (ui.case === 'company') {
      await dialog.getByRole('radio', { name: await ui.t('billing.orders.invoice.selfService.companyTab'), exact: true }).click();
      assert.equal(await dialog.getByRole('button', { name: await ui.t('billing.orders.invoice.sendAction'), exact: true }).count(), 1);
    }
    if (ui.case === 'requested') {
      assert.equal(await dialog.getByRole('button', { name: await ui.t('billing.orders.invoice.selfService.cancelAction'), exact: true }).count(), 1);
    }
    if (ui.case === 'issued') {
      assert.equal(await dialog.getByText('26120400000000000001', { exact: true }).count(), 1);
    }
    await ui.capture(ui.case);
    if (ui.case === 'issued') {
      // DESIGN.md §14.6: the icon's accessible name alone does not cover a
      // visible hover hint. Exercise the real copy control in the UI fixture.
      const copyLabel = await ui.t('billing.orders.invoice.selfService.copyNumber');
      await dialog.getByRole('button', { name: copyLabel, exact: true }).hover();
      await page.getByRole('tooltip', { name: copyLabel, exact: true }).waitFor();
      await ui.capture('copy-number-tip');
    }
  },
};
