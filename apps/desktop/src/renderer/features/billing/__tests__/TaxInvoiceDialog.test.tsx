// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import zhCN from '../../../i18n/locales/zh-CN/common.json';
import type { BillingPaymentHistoryRecord, BillingTaxInvoice } from '../../../../shared/billing';
import { TaxInvoiceDialog } from '../TaxInvoiceDialog';

const i18n = createInstance();
void i18n.init({
  lng: 'zh-CN',
  resources: { 'zh-CN': { translation: zhCN } },
  interpolation: { escapeValue: false },
});

const mocks = vi.hoisted(() => ({
  createTaxInvoice: vi.fn(),
  cancelTaxInvoice: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
  };
});

vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

vi.mock('../api', () => ({
  billingApi: {
    createTaxInvoice: mocks.createTaxInvoice,
    cancelTaxInvoice: mocks.cancelTaxInvoice,
  },
}));

function sampleOrder(overrides: Partial<BillingPaymentHistoryRecord> = {}): BillingPaymentHistoryRecord {
  return {
    recordId: 'CREDIT_TOPUP:ord_1',
    sourceType: 'CREDIT_TOPUP',
    quantity: 1,
    sourceId: 'ord_1',
    subscriptionId: null,
    productName: '额度充值',
    billingReason: null,
    amountPaidMinor: 10000,
    amount: '100.00',
    currency: 'cny',
    provider: 'alipay',
    providerTransactionId: '20261204220014000000001',
    paidAt: '2026-12-01T08:00:00.000Z',
    createdAt: '2026-12-01T08:00:00.000Z',
    periodStartAt: null,
    periodEndAt: null,
    refundSummary: { status: 'UNREFUNDED', refundedMinor: 0, refundedAmount: '0.00' },
    taxInvoice: null,
    ...overrides,
  };
}

function sampleInvoice(overrides: Partial<BillingTaxInvoice> = {}): BillingTaxInvoice {
  return {
    id: 'inv_1',
    sourceType: 'CREDIT_TOPUP',
    sourceId: 'ord_1',
    status: 'REQUESTED',
    titleType: 'personal',
    title: '张三',
    deliveryEmail: 'user@example.com',
    amount: '100.00',
    currency: 'cny',
    invoiceNumber: null,
    issuedAt: null,
    createdAt: '2026-12-04T08:00:00.000Z',
    updatedAt: '2026-12-04T08:00:00.000Z',
    ...overrides,
  };
}

describe('TaxInvoiceDialog', () => {
  beforeEach(() => {
    mocks.createTaxInvoice.mockReset();
    mocks.cancelTaxInvoice.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: vi.fn().mockResolvedValue({ success: true }),
      },
    });
  });

  it.each([
    ['request', sampleOrder()],
    ['detail', sampleOrder({ taxInvoice: sampleInvoice() })],
  ])('exposes one working close button in the %s dialog', (_view, order) => {
    const onClose = vi.fn();
    render(
      <TaxInvoiceDialog
        order={order}
        defaultEmail=""
        onClose={onClose}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      action: '提交开票申请',
      order: sampleOrder(),
      error: zhCN.billing.orders.invoice.selfService.errors.submitFailed,
    },
    {
      action: '撤回申请',
      order: sampleOrder({ taxInvoice: sampleInvoice() }),
      error: zhCN.billing.orders.invoice.selfService.errors.cancelFailed,
    },
  ])('announces a service failure after $action', async ({ action, order, error }) => {
    mocks.createTaxInvoice.mockRejectedValue(new Error('offline'));
    mocks.cancelTaxInvoice.mockRejectedValue(new Error('offline'));
    const onClose = vi.fn();
    render(
      <TaxInvoiceDialog
        order={order}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    if (!order.taxInvoice) {
      fireEvent.change(screen.getByLabelText('发票抬头'), { target: { value: '张三' } });
    }
    fireEvent.click(screen.getByRole('button', { name: action }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(error));
    expect(mocks.toastError).toHaveBeenCalledWith(error);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['CREDIT_TOPUP', 'SUBSCRIPTION_INVOICE', 'GIFT_CARD'] as const)(
    'submits a personal %s invoice and updates order state',
    async (sourceType) => {
      const created = sampleInvoice({ sourceType });
      mocks.createTaxInvoice.mockResolvedValue({ ok: true, invoice: created });
      const onClose = vi.fn();
      const onInvoiceChange = vi.fn();

      render(
        <TaxInvoiceDialog
          order={sampleOrder({ sourceType, recordId: `${sourceType}:ord_1` })}
          defaultEmail="user@example.com"
          onClose={onClose}
          onInvoiceChange={onInvoiceChange}
          onRefresh={vi.fn()}
          onFallbackToMail={vi.fn()}
        />,
      );

      const titleInput = screen.getByLabelText('发票抬头');
      const emailInput = screen.getByLabelText('接收邮箱') as HTMLInputElement;
      expect(emailInput.value).toBe('user@example.com');

      fireEvent.change(titleInput, { target: { value: '张三' } });
      fireEvent.click(screen.getByRole('button', { name: '提交开票申请' }));

      await waitFor(() => expect(mocks.createTaxInvoice).toHaveBeenCalledWith({
        sourceType,
        sourceId: 'ord_1',
        titleType: 'personal',
        title: '张三',
        deliveryEmail: 'user@example.com',
        contactName: null,
        contactPhone: null,
      }));
      expect(onInvoiceChange).toHaveBeenCalledWith(`${sourceType}:ord_1`, created);
      expect(mocks.toastSuccess).toHaveBeenCalledWith('开票申请已提交');
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['CREDIT_TOPUP', 'SUBSCRIPTION_INVOICE', 'GIFT_CARD'] as const)(
    'requires a valid tax ID before submitting a CNY company %s invoice',
    async (sourceType) => {
      const invoice = sampleInvoice({ titleType: 'company', title: '测试企业', sourceType });
      mocks.createTaxInvoice.mockResolvedValue({ ok: true, invoice });
      const onInvoiceChange = vi.fn();
      render(
        <TaxInvoiceDialog
          order={sampleOrder({ sourceType, recordId: `${sourceType}:ord_1` })}
          defaultEmail="invoice@example.com"
          onClose={vi.fn()}
          onInvoiceChange={onInvoiceChange}
          onRefresh={vi.fn()}
          onFallbackToMail={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
      fireEvent.change(screen.getByLabelText('企业名称'), { target: { value: ' 测试企业 ' } });
      const taxId = screen.getByLabelText('税号');
      const submit = screen.getByRole('button', { name: '提交开票申请' });
      expect(submit).toHaveProperty('disabled', true);
      expect(screen.getByText(/仅开具增值税普通发票/)).toBeTruthy();
      fireEvent.change(taxId, { target: { value: '123' } });
      fireEvent.click(submit);
      expect(screen.getByText(zhCN.billing.orders.invoice.selfService.errors.taxIdInvalid)).toBeTruthy();
      expect(document.activeElement).toBe(taxId);
      expect(mocks.createTaxInvoice).not.toHaveBeenCalled();

      fireEvent.change(taxId, { target: { value: '91310000MA1K4ABC2X' } });
      fireEvent.click(submit);
      await waitFor(() => expect(onInvoiceChange).toHaveBeenCalledWith(`${sourceType}:ord_1`, invoice));
      expect(mocks.createTaxInvoice).toHaveBeenCalledWith(expect.objectContaining({
        sourceType,
        titleType: 'company',
        title: '测试企业',
        taxId: '91310000MA1K4ABC2X',
        deliveryEmail: 'invoice@example.com',
      }));
    },
  );

  it('falls back to legacy mail dialog when server returns UNSUPPORTED', async () => {
    mocks.createTaxInvoice.mockResolvedValue({ ok: false, reason: 'UNSUPPORTED' });
    const onFallbackToMail = vi.fn();
    const order = sampleOrder();

    render(
      <TaxInvoiceDialog
        order={order}
        defaultEmail="user@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={onFallbackToMail}
      />,
    );

    fireEvent.change(screen.getByLabelText('发票抬头'), { target: { value: '个人' } });
    fireEvent.click(screen.getByRole('button', { name: '提交开票申请' }));

    await waitFor(() => expect(onFallbackToMail).toHaveBeenCalledWith(order));
  });

  it.each(['', 'Ab-12345 / us'])('requires an overseas registered address with optional tax ID %j', async (taxId) => {
    const invoice = sampleInvoice({ currency: 'usd', titleType: 'company', sourceType: 'GIFT_CARD' });
    mocks.createTaxInvoice.mockResolvedValue({ ok: true, invoice });
    render(
      <TaxInvoiceDialog
        order={sampleOrder({ currency: 'usd', provider: 'stripe', sourceType: 'GIFT_CARD' })}
        defaultEmail="invoice@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
    fireEvent.change(screen.getByLabelText('企业名称'), { target: { value: 'Example Company' } });
    const taxIdField = screen.getByLabelText('税号（选填）');
    expect(taxIdField.getAttribute('maxlength')).toBe('64');
    fireEvent.change(taxIdField, { target: { value: taxId } });
    const submit = screen.getByRole('button', { name: '提交开票申请' });
    expect(submit).toHaveProperty('disabled', true);
    fireEvent.click(submit);
    expect(mocks.createTaxInvoice).not.toHaveBeenCalled();
    const address = screen.getByLabelText('注册地址');
    expect(address.getAttribute('maxlength')).toBe('1000');
    fireEvent.change(address, { target: { value: ' 1 Test Street ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.createTaxInvoice).toHaveBeenCalledWith({
      sourceType: 'GIFT_CARD',
      sourceId: 'ord_1',
      titleType: 'company',
      title: 'Example Company',
      deliveryEmail: 'invoice@example.com',
      contactName: null,
      contactPhone: null,
      extra: { companyAddress: '1 Test Street' },
      ...(taxId ? { taxId } : {}),
    }));
  });

  it('shows invoice status details and withdraws a REQUESTED invoice', async () => {
    const canceled = sampleInvoice({ status: 'CANCELED' });
    mocks.cancelTaxInvoice.mockResolvedValue({ ok: true, invoice: canceled });
    const onInvoiceChange = vi.fn();
    const onClose = vi.fn();

    render(
      <TaxInvoiceDialog
        order={sampleOrder({ taxInvoice: sampleInvoice({ status: 'REQUESTED' }) })}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={onInvoiceChange}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    expect(screen.getByText('开票进度')).toBeTruthy();
    expect(screen.getByText('待开票')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '撤回申请' }));
    });

    await waitFor(() => expect(mocks.cancelTaxInvoice).toHaveBeenCalledWith('inv_1'));
    expect(onInvoiceChange).toHaveBeenCalledWith('CREDIT_TOPUP:ord_1', canceled);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('开票申请已撤回');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('displays issued invoice number without withdraw button', () => {
    render(
      <TaxInvoiceDialog
        order={sampleOrder({
          taxInvoice: sampleInvoice({
            status: 'ISSUED',
            invoiceNumber: '26120400000000000001',
            issuedAt: '2026-12-04T09:00:00.000Z',
          }),
        })}
        defaultEmail="user@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    expect(screen.getByText('已开票')).toBeTruthy();
    expect(screen.getByText('26120400000000000001')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '撤回申请' })).toBeNull();
  });

  it('shows the three-business-day delivery estimate while finance issues the invoice', () => {
    render(
      <TaxInvoiceDialog
        order={sampleOrder({ taxInvoice: sampleInvoice({ status: 'SENT' }) })}
        defaultEmail="invoice@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );
    expect(screen.getByText('开票中')).toBeTruthy();
    expect(screen.getByText('已提交财务，预计 3 个工作日内开具并发送至接收邮箱。')).toBeTruthy();
  });

  it.each([
    { kind: 'submit', reason: 'NOT_AVAILABLE' },
    { kind: 'withdraw', reason: 'NOT_ALLOWED' },
  ] as const)('ignores a late $kind failure after the dialog is replaced', async ({ kind, reason }) => {
    const withdrawing = kind === 'withdraw';
    let finishRequest!: (value: { ok: false; reason: typeof reason }) => void;
    const operation = withdrawing ? mocks.cancelTaxInvoice : mocks.createTaxInvoice;
    operation.mockImplementationOnce(() => new Promise((resolve) => { finishRequest = resolve; }));
    const onRefresh = vi.fn();
    const props = {
      defaultEmail: 'user@example.com',
      onClose: vi.fn(),
      onInvoiceChange: vi.fn(),
      onRefresh,
      onFallbackToMail: vi.fn(),
    };
    const { rerender } = render(
      <TaxInvoiceDialog {...props} order={sampleOrder({ taxInvoice: withdrawing ? sampleInvoice() : null })} />,
    );
    if (!withdrawing) {
      fireEvent.change(screen.getByLabelText('发票抬头'), { target: { value: '张三' } });
    }
    fireEvent.click(screen.getByRole('button', { name: withdrawing ? '撤回申请' : '提交开票申请' }));
    expect(operation).toHaveBeenCalledTimes(1);
    rerender(<TaxInvoiceDialog {...props} order={sampleOrder({ taxInvoice: sampleInvoice({ status: 'SENT' }) })} />);
    await act(async () => { finishRequest({ ok: false, reason }); });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('blocks Escape dismissal while submitting or canceling and prevents stale close across orders', async () => {
    let resolveSubmit: ((value: { ok: true; invoice: BillingTaxInvoice }) => void) | undefined;
    mocks.createTaxInvoice.mockImplementation(
      () => new Promise((resolve) => { resolveSubmit = resolve; }),
    );
    const onClose = vi.fn();
    const onInvoiceChange = vi.fn();
    const orderA = sampleOrder({ recordId: 'CREDIT_TOPUP:ord_a', sourceId: 'ord_a' });
    const orderB = sampleOrder({ recordId: 'CREDIT_TOPUP:ord_b', sourceId: 'ord_b' });

    const { rerender } = render(
      <TaxInvoiceDialog
        order={orderA}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={onInvoiceChange}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('发票抬头'), { target: { value: '张三' } });
    fireEvent.click(screen.getByRole('button', { name: '提交开票申请' }));

    await waitFor(() => expect(mocks.createTaxInvoice).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <TaxInvoiceDialog
        order={orderB}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={onInvoiceChange}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    const createdA = sampleInvoice({ sourceId: 'ord_a' });
    await act(async () => {
      resolveSubmit?.({ ok: true, invoice: createdA });
    });
    expect(onInvoiceChange).toHaveBeenCalledWith('CREDIT_TOPUP:ord_a', createdA);
    expect(onClose).not.toHaveBeenCalled();

    let resolveCancel: ((value: { ok: true; invoice: BillingTaxInvoice }) => void) | undefined;
    mocks.cancelTaxInvoice.mockImplementation(
      () => new Promise((resolve) => { resolveCancel = resolve; }),
    );

    rerender(
      <TaxInvoiceDialog
        order={sampleOrder({ taxInvoice: sampleInvoice({ status: 'REQUESTED' }) })}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={onInvoiceChange}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '撤回申请' }));
    await waitFor(() => expect(mocks.cancelTaxInvoice).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveCancel?.({ ok: true, invoice: sampleInvoice({ status: 'CANCELED' }) });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
