import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const mainWindowRead = {
  contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-main-window-main-frame',
} as const;

const json: HostIpcSchema = { type: 'json' };
const limit: HostIpcSchema = { type: 'number', integer: true };
const cursor: HostIpcSchema = { type: 'string', maxLength: 1024, optional: true };

const id = { type: 'string', maxLength: 128 } as const;
const amount = { type: 'string', optional: true } as const;
const purchase = { offerCode: id, purchaseOptionId: id };
const order = { orderId: id };
const change = { planChangeId: id };
const request = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });

const text = { type: 'string' } as const;
const optionalText = { ...text, optional: true, nullable: true } as const;
const source = { sourceType: text, sourceId: text };

const mainWindowWrite = { ...mainWindowRead, access: 'write', result: json } as const;
export const BILLING_IPC: readonly HostIpcEntry[] = [
  { ...mainWindowWrite, channel: 'billing:cancel-current-subscription', params: [] },
  { ...mainWindowWrite, channel: 'billing:cancel-plan-change', params: [request(change)] },
  { ...mainWindowWrite, channel: 'billing:cancel-refund-request', params: [request({ requestId: text })] },
  { ...mainWindowWrite, channel: 'billing:cancel-tax-invoice', params: [request({ invoiceId: text })] },
  { ...mainWindowWrite, channel: 'billing:cancel-topup', params: [request(order)] },
  { ...mainWindowWrite, channel: 'billing:confirm-plan-change', params: [request(change)] },
  { ...mainWindowWrite, channel: 'billing:create-gift-card-order', params: [request({
    request: request({ ...purchase, amount, quantity: { type: 'number', integer: true }, faceCode: id,
      senderName: { type: 'string' }, message: { type: 'string', optional: true, nullable: true } }),
    idempotencyKey: id,
  })] },
  { ...mainWindowWrite, channel: 'billing:create-refund-request', params: [request({ ...source, reason: text })] },
  { ...mainWindowWrite, channel: 'billing:create-subscription', params: [request({ request: request(purchase), idempotencyKey: id })] },
  { ...mainWindowWrite, channel: 'billing:create-tax-invoice', params: [request({
    ...source, titleType: text, title: text, deliveryEmail: text, taxId: optionalText, contactName: optionalText, contactPhone: optionalText,
    extra: { ...request({ companyAddress: text }), optional: true },
  })] },
  { ...mainWindowWrite, channel: 'billing:create-topup', params: [request({ request: request({ ...purchase, amount }), idempotencyKey: id })] },
  { ...mainWindowRead, channel: 'billing:get-balance', params: [], result: json },
  { ...mainWindowRead, channel: 'billing:get-catalog', params: [], result: json },
  { ...mainWindowRead, channel: 'billing:get-credit-usage', params: [], result: json },
  { ...mainWindowRead, channel: 'billing:get-current-subscription', params: [], result: json },
  { ...mainWindowRead, channel: 'billing:get-gift-card-purchase-policy', params: [], result: json },
  {
    ...mainWindowRead, channel: 'billing:get-order',
    params: [{ type: 'object', properties: { orderId: { type: 'string', maxLength: 128 } } }], result: json,
  },
  {
    ...mainWindowRead, channel: 'billing:list-orders',
    params: [{ type: 'object', properties: { limit } }], result: json,
  },
  {
    ...mainWindowRead, channel: 'billing:list-payment-history',
    params: [{ type: 'object', properties: { limit, cursor } }], result: json,
  },
  {
    ...mainWindowRead, channel: 'billing:list-purchased-gift-cards',
    params: [{ type: 'object', properties: { limit, cursor } }], result: json,
  },
  { ...mainWindowWrite, channel: 'billing:open-subscription-portal', params: [], result: request({ url: text }) },
  {
    ...mainWindowRead, channel: 'billing:preview-gift-card',
    params: [{ type: 'object', properties: { code: { type: 'string', maxLength: 64 } } }], result: json,
  },
  { ...mainWindowWrite, channel: 'billing:quote-plan-change', params: [request({ targetOfferCode: id, idempotencyKey: id })] },
  { ...mainWindowWrite, channel: 'billing:redeem-gift-card', params: [request({ code: { type: 'string' } })] },
  { ...mainWindowWrite, channel: 'billing:refresh-plan-change', params: [request(change)] },
  { ...mainWindowWrite, channel: 'billing:refresh-subscription-purchase', params: [request({ purchaseAttemptId: id })] },
  { ...mainWindowWrite, channel: 'billing:refresh-topup', params: [request(order)] },
  { ...mainWindowWrite, channel: 'billing:resume-current-subscription', params: [] },
  { ...mainWindowWrite, channel: 'billing:retry-topup', params: [request({ ...order, idempotencyKey: id })] },
  { ...mainWindowWrite, channel: 'billing:reveal-purchased-gift-card', params: [request({ cardId: text, faceCode: text })] },
  { ...mainWindowWrite, channel: 'billing:send-purchased-gift-card-email', params: [request({ cardId: text, email: text })] },
];
