import { useState } from 'react';
import { mountPage, type UiPageContext } from '../../ui-page/harness';
import { TaxInvoiceDialog } from '../../../src/renderer/features/billing/TaxInvoiceDialog';
import type { BillingPaymentHistoryRecord, BillingTaxInvoice } from '../../../src/shared/billing';

const orderBase: BillingPaymentHistoryRecord = {
  recordId: 'CREDIT_TOPUP:ord_20261204_fixture',
  sourceType: 'CREDIT_TOPUP',
  quantity: 1,
  sourceId: 'ord_20261204_fixture',
  subscriptionId: null,
  productName: '额度充值',
  billingReason: null,
  amountPaidMinor: 10000,
  amount: '100.00',
  currency: 'cny',
  provider: 'alipay',
  providerTransactionId: '2026120422001400000000123456',
  paidAt: '2026-12-01T08:15:00.000Z',
  createdAt: '2026-12-01T08:00:00.000Z',
  periodStartAt: null,
  periodEndAt: null,
  refundSummary: { status: 'UNREFUNDED', refundedMinor: 0, refundedAmount: '0.00' },
  taxInvoice: null,
};

const requestedInvoice: BillingTaxInvoice = {
  id: 'inv_req_fixture',
  sourceType: 'CREDIT_TOPUP',
  sourceId: 'ord_20261204_fixture',
  status: 'REQUESTED',
  titleType: 'personal',
  title: '个人',
  deliveryEmail: 'user@example.com',
  amount: '100.00',
  currency: 'cny',
  invoiceNumber: null,
  issuedAt: null,
  createdAt: '2026-12-04T08:00:00.000Z',
  updatedAt: '2026-12-04T08:00:00.000Z',
};

const issuedInvoice: BillingTaxInvoice = {
  ...requestedInvoice,
  id: 'inv_issued_fixture',
  status: 'ISSUED',
  title: '张三',
  invoiceNumber: '26120400000000000001',
  issuedAt: '2026-12-04T09:00:00.000Z',
};

function Preview({ ctx }: { ctx: UiPageContext }) {
  const [invoice, setInvoice] = useState<BillingTaxInvoice | null>(
    ctx.case === 'requested' ? requestedInvoice
      : ctx.case === 'sent' ? { ...requestedInvoice, status: 'SENT' }
      : ctx.case === 'issued' ? issuedInvoice : null,
  );
  const order = ctx.case === 'company-overseas'
    ? { ...orderBase, currency: 'usd', provider: 'stripe' as const }
    : orderBase;
  return (
    <main data-ui-page-subject className="h-screen w-screen bg-[var(--surface)]">
      <TaxInvoiceDialog
        order={{ ...order, taxInvoice: invoice }}
        defaultEmail="user@example.com"
        onClose={() => undefined}
        onInvoiceChange={(_id, next) => setInvoice(next)}
        onRefresh={() => undefined}
        onFallbackToMail={() => undefined}
      />
    </main>
  );
}

void mountPage({
  route: '/settings?tab=billing',
  host: { billing: {} },
  render: (ctx) => <Preview ctx={ctx} />,
});
