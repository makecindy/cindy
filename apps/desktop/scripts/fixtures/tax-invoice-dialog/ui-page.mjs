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
    accepted: { about: 'A verified finance acknowledgement appears as accepted' },
    issued: { about: 'An invoice with a number but no sending receipt waits for delivery confirmation' },
    delivered: { about: 'Delivery is shown only after sending is confirmed' },
  },
  async check(page, ui) {
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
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
    const status = { accepted: 'ACCEPTED', issued: 'ISSUED', delivered: 'DELIVERED' }[ui.case];
    if (status) {
      const statusLabel = await ui.t(`billing.orders.invoice.selfService.statuses.${status}`);
      const statusHint = await ui.t(`billing.orders.invoice.selfService.statusHints.${status}`);
      assert.equal(await dialog.getByText(statusLabel, { exact: true }).count(), 1);
      assert.equal(await dialog.getByText(statusHint, { exact: true }).count(), 1);
    }
    if (ui.case === 'issued' || ui.case === 'delivered') {
      assert.equal(await dialog.getByText('26120400000000000001', { exact: true }).count(), 1);
    }
    await ui.capture(ui.case);
    if (ui.case === 'issued') {
      const copyLabel = await ui.t('billing.orders.invoice.selfService.copyNumber');
      await dialog.getByRole('button', { name: copyLabel, exact: true }).hover();
      await page.getByRole('tooltip', { name: copyLabel, exact: true }).waitFor();
      await ui.capture('copy-number-tip');
    }
  },
};
