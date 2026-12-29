import assert from 'node:assert/strict';

export default {
  name: 'tax-invoice-dialog',
  entry: './preview.tsx',
  viewport: { width: 800, height: 680 },
  real: 'TaxInvoiceDialog, SegmentedControl, FormField, Input, Button, billing money/date formatting and localized strings',
  notCovered: 'Real Model Access API traffic, main/preload IPC, and native mail client launch',
  cases: {
    default: { about: 'Personal self-service invoice request form with prefilled email' },
    company: { about: 'Company self-service form with required tax ID and prefilled email' },
    'company-overseas': { about: 'USD company invoice with registered address and optional tax ID' },
    sent: { about: 'Issuing status with the three-business-day delivery estimate' },
    requested: { about: 'REQUESTED invoice status detail view with withdraw button' },
    issued: { about: 'ISSUED invoice status detail view with invoice number and copy button' },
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
      await dialog.getByLabel(await ui.t('billing.orders.invoice.selfService.companyName'), { exact: true }).fill('Example Test Company');
      const taxId = dialog.getByLabel(await ui.t('billing.orders.invoice.fields.taxId'), { exact: true });
      assert.equal(await taxId.getAttribute('aria-required'), 'true');
      assert.equal(await dialog.getByLabel(await ui.t('billing.orders.invoice.selfService.deliveryEmail'), { exact: true }).inputValue(), 'user@example.com');
      const submit = dialog.getByRole('button', { name: await ui.t('billing.orders.invoice.selfService.submitAction'), exact: true });
      assert.equal(await submit.isDisabled(), true);
      await ui.capture('missing-tax-id');
      await taxId.fill('91310000MA1K4ABC2X');
      assert.equal(await submit.isEnabled(), true);
    }
    if (ui.case === 'company-overseas') {
      await dialog.getByRole('radio', { name: await ui.t('billing.orders.invoice.selfService.companyTab'), exact: true }).click();
      await dialog.getByLabel(await ui.t('billing.orders.invoice.selfService.companyName'), { exact: true }).fill('Example Test Company');
      const taxId = dialog.getByLabel(await ui.t('billing.orders.invoice.selfService.taxIdOptional'), { exact: true });
      assert.equal(await taxId.getAttribute('maxlength'), '64');
      const submit = dialog.getByRole('button', { name: await ui.t('billing.orders.invoice.selfService.submitAction'), exact: true });
      assert.equal(await submit.isDisabled(), true);
      await dialog.getByLabel(await ui.t('billing.orders.invoice.fields.companyAddress'), { exact: true }).fill('1 Test Street');
      assert.equal(await submit.isEnabled(), true);
    }
    if (ui.case === 'sent') {
      await dialog.getByText(await ui.t('billing.orders.invoice.selfService.statusHints.SENT'), { exact: true }).waitFor();
    }
    if (ui.case === 'requested') {
      assert.equal(await dialog.getByRole('button', { name: await ui.t('billing.orders.invoice.selfService.cancelAction'), exact: true }).count(), 1);
    }
    if (ui.case === 'issued') {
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
