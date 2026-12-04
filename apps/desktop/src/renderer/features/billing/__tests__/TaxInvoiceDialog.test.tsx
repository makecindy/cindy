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

// 生产入口：TaxInvoiceDialog（订单行自助申请开票表单、企业抬头邮件说明与开票进度/撤回视图）。
// 覆盖缺口：既有 BillingPage 测试仅覆盖旧邮件弹窗，未覆盖自助表单校验提交、状态展示、撤回与 404 降级。
// 最小失败输入：空抬头提交、旧服务端返回 UNSUPPORTED、REQUESTED 状态点击撤回；tier: unit/jsdom。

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

  it('switches to company tab showing stamped reimbursement policy and mail action', async () => {
    render(
      <TaxInvoiceDialog
        order={sampleOrder()}
        defaultEmail="user@example.com"
        onClose={vi.fn()}
        onInvoiceChange={vi.fn()}
        onRefresh={vi.fn()}
        onFallbackToMail={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: '企业抬头' }));
    expect(screen.getByText(/加盖公司公章的报销说明/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '发送开票申请' }));
    await waitFor(() => expect(window.electronAPI.openExternal).toHaveBeenCalledTimes(1));
    const url = vi.mocked(window.electronAPI.openExternal).mock.calls[0]?.[0] as string;
    expect(url.startsWith('mailto:xd-billing@xd.com?')).toBe(true);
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
});
