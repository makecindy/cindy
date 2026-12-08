import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const mainWindowRead = {
  contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-main-window-main-frame',
} as const;

const json: HostIpcSchema = { type: 'json' };
const limit: HostIpcSchema = { type: 'number', integer: true };
const cursor: HostIpcSchema = { type: 'string', maxLength: 1024, optional: true };

export const BILLING_IPC: readonly HostIpcEntry[] = [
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
  {
    ...mainWindowRead, channel: 'billing:preview-gift-card',
    params: [{ type: 'object', properties: { code: { type: 'string', maxLength: 64 } } }], result: json,
  },
];
