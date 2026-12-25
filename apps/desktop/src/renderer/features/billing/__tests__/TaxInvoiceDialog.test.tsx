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
  confirm: vi.fn(),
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

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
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
    mocks.confirm.mockReset().mockResolvedValue(true);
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

  it('submits a personal invoice request with prefilled email and updates order state', async () => {
    const created = sampleInvoice();
    mocks.createTaxInvoice.mockResolvedValue({ ok: true, invoice: created });
    const onClose = vi.fn();
    const onInvoiceChange = vi.fn();

    render(
      <TaxInvoiceDialog
        order={sampleOrder()}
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
      sourceType: 'CREDIT_TOPUP',
      sourceId: 'ord_1',
      titleType: 'personal',
      title: '张三',
      deliveryEmail: 'user@example.com',
      contactName: null,
      contactPhone: null,
    }));
    expect(onInvoiceChange).toHaveBeenCalledWith('CREDIT_TOPUP:ord_1', created);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('开票申请已提交');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('requires a tax ID before submitting a company top-up invoice', async () => {
    const invoice = sampleInvoice({ titleType: 'company', title: '测试企业' });
    mocks.createTaxInvoice.mockResolvedValue({ ok: true, invoice });
    const onInvoiceChange = vi.fn();
    render(
      <TaxInvoiceDialog
        order={sampleOrder()}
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
    fireEvent.click(submit);
    expect(screen.getByText('请输入企业税号。')).toBeTruthy();
    expect(document.activeElement).toBe(taxId);
    expect(mocks.createTaxInvoice).not.toHaveBeenCalled();

    fireEvent.change(taxId, { target: { value: '91310000MA1K4ABC2X' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onInvoiceChange).toHaveBeenCalledWith('CREDIT_TOPUP:ord_1', invoice));
    expect(mocks.createTaxInvoice).toHaveBeenCalledWith(expect.objectContaining({
      titleType: 'company',
      title: '测试企业',
      taxId: '91310000MA1K4ABC2X',
      deliveryEmail: 'invoice@example.com',
    }));
  });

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

  it.each([
    ['alipay', '支付宝'],
    ['wechat_pay', '微信支付'],
  ])('shows the %s payment method and the company reimbursement mail action', async (provider, label) => {
    render(
      <TaxInvoiceDialog
        order={sampleOrder({ sourceType: 'SUBSCRIPTION_INVOICE', provider })}
        defaultEmail="user@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    expect(screen.getByText(`· ${label}`)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
    expect(screen.getByText(/加盖公司公章的报销说明/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '发送开票申请' }));
    await waitFor(() => expect(window.electronAPI.openExternal).toHaveBeenCalledTimes(1));
    const url = vi.mocked(window.electronAPI.openExternal).mock.calls[0]?.[0] as string;
    expect(url.startsWith('mailto:xd-billing@xd.com?')).toBe(true);
    expect(new URL(url).searchParams.get('body')).toContain(label);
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

  it('keeps the request dialog on z-modal for Gmail fallback confirm and blocks Escape while pending', async () => {
    let resolveConfirm: ((value: boolean) => void) | undefined;
    mocks.confirm.mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    const openExternal = vi
      .fn()
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });
    const onClose = vi.fn();

    render(
      <TaxInvoiceDialog
        order={sampleOrder({ sourceType: 'SUBSCRIPTION_INVOICE' })}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.classList.contains('z-modal')).toBe(true);
    expect(dialog.classList.contains('z-modal-nested')).toBe(false);

    fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
    fireEvent.click(screen.getByRole('button', { name: '发送开票申请' }));

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveConfirm?.(true);
    });
    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
    expect(openExternal.mock.calls[1]?.[0]).toContain('https://mail.google.com/mail/?view=cm&fs=1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(['mail client', 'Gmail browser'])('unlocks the dialog when the %s launch times out', async (target) => {
    vi.useFakeTimers();
    try {
      let finishLaunch!: (value: { success: boolean }) => void;
      const openExternal = vi.fn();
      if (target === 'Gmail browser') openExternal.mockResolvedValueOnce({ success: false });
      openExternal.mockImplementationOnce(() => new Promise((resolve) => { finishLaunch = resolve; }));
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: { openExternal } });
      const onClose = vi.fn();
      render(
        <TaxInvoiceDialog
          order={sampleOrder({ sourceType: 'SUBSCRIPTION_INVOICE' })}
          defaultEmail="user@example.com"
          onClose={onClose}
          onInvoiceChange={vi.fn()}
          onRefresh={vi.fn()}
          onFallbackToMail={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '发送开票申请' }));
      });
      expect(screen.getByRole('button', { name: '关闭' })).toHaveProperty('disabled', true);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByRole('button', { name: '关闭' })).toHaveProperty('disabled', false);
      expect(openExternal).toHaveBeenCalledTimes(target === 'mail client' ? 1 : 2);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);

      await act(async () => { finishLaunch({ success: true }); });
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandons the Gmail confirmation when its invoice dialog unmounts', async () => {
    let approveGmail!: (confirmed: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise((resolve) => { approveGmail = resolve; }));
    const openExternal = vi.fn().mockResolvedValue({ success: false });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { openExternal } });
    const onClose = vi.fn();
    const { unmount } = render(
      <TaxInvoiceDialog
        order={sampleOrder({ sourceType: 'SUBSCRIPTION_INVOICE' })}
        defaultEmail="user@example.com"
        onClose={onClose}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
    fireEvent.click(screen.getByRole('button', { name: '发送开票申请' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    const signal = mocks.confirm.mock.calls[0]?.[1] as AbortSignal;

    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => { approveGmail(true); });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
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
