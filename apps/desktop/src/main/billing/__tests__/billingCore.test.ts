import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { claimProxiedChannels } from '../../host-delegation.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy.js';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

import { BILLING_INVOKE } from '../../../shared/billing.js';
import { ServerApiError, type ApiFetchOptions } from '../../serverApiClient.js';
import { createBillingOperations, type BillingServerChannel } from '../billingCore.js';
import { createBillingHandlers, openHostBillingPortal } from '../index.js';

vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: vi.fn() }));
vi.mock('../../serverApiClient.desktop.js', async () => {
  const { ServerApiError } = await vi.importActual<typeof import('../../serverApiClient.js')>('../../serverApiClient.js');
  return { ServerApiError, serverApiFetch: vi.fn() };
});

const idempotencyKey = 'idem-key-0001';
const validPayloads: Record<BillingServerChannel, unknown> = {
  [BILLING_INVOKE.GET_BALANCE]: undefined,
  [BILLING_INVOKE.GET_CREDIT_USAGE]: undefined,
  [BILLING_INVOKE.GET_CATALOG]: undefined,
  [BILLING_INVOKE.LIST_ORDERS]: { limit: 10 },
  [BILLING_INVOKE.LIST_PAYMENT_HISTORY]: { limit: 10, cursor: 'next_1' },
  [BILLING_INVOKE.GET_ORDER]: { orderId: 'order_1' },
  [BILLING_INVOKE.CREATE_TOPUP]: {
    request: { offerCode: 'credit_topup', amount: '20', purchaseOptionId: 'option_1' },
    idempotencyKey,
  },
  [BILLING_INVOKE.REFRESH_TOPUP]: { orderId: 'order_1' },
  [BILLING_INVOKE.CANCEL_TOPUP]: { orderId: 'order_1' },
  [BILLING_INVOKE.RETRY_TOPUP]: { orderId: 'order_1', idempotencyKey },
  [BILLING_INVOKE.CREATE_SUBSCRIPTION]: {
    request: { offerCode: 'plan_pro', purchaseOptionId: 'option_1' },
    idempotencyKey,
  },
  [BILLING_INVOKE.GET_CURRENT_SUBSCRIPTION]: undefined,
  [BILLING_INVOKE.CANCEL_CURRENT_SUBSCRIPTION]: undefined,
  [BILLING_INVOKE.RESUME_CURRENT_SUBSCRIPTION]: undefined,
  [BILLING_INVOKE.REFRESH_SUBSCRIPTION_PURCHASE]: { purchaseAttemptId: 'attempt_1' },
  [BILLING_INVOKE.QUOTE_PLAN_CHANGE]: { targetOfferCode: 'plan_max', idempotencyKey },
  [BILLING_INVOKE.CONFIRM_PLAN_CHANGE]: { planChangeId: 'change_1' },
  [BILLING_INVOKE.REFRESH_PLAN_CHANGE]: { planChangeId: 'change_1' },
  [BILLING_INVOKE.CANCEL_PLAN_CHANGE]: { planChangeId: 'change_1' },
  [BILLING_INVOKE.PREVIEW_GIFT_CARD]: { code: 'g012-3456-789a-bcde' },
  [BILLING_INVOKE.REDEEM_GIFT_CARD]: { code: 'g012-3456-789a-bcde' },
  [BILLING_INVOKE.GET_GIFT_CARD_PURCHASE_POLICY]: undefined,
  [BILLING_INVOKE.CREATE_GIFT_CARD_ORDER]: {
    request: {
      offerCode: 'gift_card',
      amount: '50',
      quantity: 2,
      faceCode: 'classic',
      senderName: ' Ann ',
      message: null,
      purchaseOptionId: 'option_1',
    },
    idempotencyKey,
  },
  [BILLING_INVOKE.LIST_PURCHASED_GIFT_CARDS]: { limit: 10, cursor: 'page_1' },
  [BILLING_INVOKE.REVEAL_PURCHASED_GIFT_CARD]: { cardId: 'card_1', faceCode: 'classic' },
  [BILLING_INVOKE.SEND_PURCHASED_GIFT_CARD_EMAIL]: { cardId: 'card_1', email: ' friend@example.com ' },
  [BILLING_INVOKE.CREATE_REFUND_REQUEST]: { sourceType: 'CREDIT_TOPUP', sourceId: 'order_1', reason: ' duplicate ' },
  [BILLING_INVOKE.CANCEL_REFUND_REQUEST]: { requestId: 'refund_1' },
  [BILLING_INVOKE.CREATE_TAX_INVOICE]: {
    sourceType: 'CREDIT_TOPUP',
    sourceId: 'order_1',
    titleType: 'company',
    title: 'Example Ltd',
    taxId: '91310000ma1k4abc2x',
    deliveryEmail: 'tax@example.com',
    contactName: 'Ann',
    contactPhone: '13800000000',
  },
  [BILLING_INVOKE.CANCEL_TAX_INVOICE]: { invoiceId: 'invoice_1' },
};

const serverOutcomes: Array<[string, () => Promise<unknown>]> = [
  ['empty body', () => Promise.resolve({})],
  ['no content', () => Promise.resolve(undefined)],
  ['network failure', () => Promise.reject(new Error('socket hang up'))],
  ...[400, 401, 403, 404, 409, 412, 429, 500, 501, 503].map((status): [string, () => Promise<unknown>] => [
    `HTTP ${status}`,
    () => Promise.reject(new ServerApiError('UPSTREAM', status, 'upstream failed')),
  ]),
  ...([
    ['PLAN_CHANGE_RENEWAL_PREPAID', 409],
    ['PLAN_CHANGE_NOT_AVAILABLE', 409],
    ['RESUME_NOT_AVAILABLE', 409],
    ['GIFT_CARD_PURCHASE_LIMIT_REACHED', 409],
    ['GIFT_CARD_ORDER_AMOUNT_TOO_LARGE', 409],
    ['GIFT_CARD_NOT_FOUND', 404],
    ['GIFT_CARD_NOT_AVAILABLE', 409],
    ['GIFT_CARD_RECIPIENT_INVALID', 400],
    ['PERSONAL_ACCOUNT_REQUIRED', 403],
    ['REFUND_REQUEST_NOT_AVAILABLE', 409],
    ['REFUND_REQUEST_NOT_FOUND', 404],
    ['INVALID_PARAMS', 400],
    ['TAX_INVOICE_NOT_AVAILABLE', 409],
    ['TAX_INVOICE_NOT_FOUND', 404],
    ['TAX_INVOICE_CANCEL_NOT_ALLOWED', 409],
    ['TAX_INVOICE_CHANGED', 409],
  ] as const).map(([code, status]): [string, () => Promise<unknown>] => [
    code,
    () => Promise.reject(new ServerApiError(code, status, 'upstream failed')),
  ]),
  ['GIFT_CARD_EMAIL_COOLDOWN', () => Promise.reject(new ServerApiError('GIFT_CARD_EMAIL_COOLDOWN', 429, 'cooldown', 1_800_000_000_000))],
];

function recorder(outcome: () => Promise<unknown>) {
  const requests: unknown[] = [];
  const fetch = async <T>(path: string, options: ApiFetchOptions): Promise<T> => {
    const baseUrl = typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl;
    requests.push({ path, ...options, baseUrl });
    return outcome() as Promise<T>;
  };
  return { fetch, requests };
}

const environment = {
  getBaseUrl: () => 'https://billing.example.test',
  getShareBaseUrl: () => 'https://share.example.test',
  now: () => 1_700_000_000_000,
};

async function settle(run: () => Promise<unknown>) {
  try {
    return { value: await run() };
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return { error: { code, message } };
  }
}

async function runDesktop(channel: string, payload: unknown, outcome: () => Promise<unknown>) {
  const { fetch, requests } = recorder(outcome);
  const mainFrame = {};
  const webContents = { mainFrame };
  const mainWindow = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const handlers = createBillingHandlers({
    ...environment,
    fetch,
    getMainWindow: () => mainWindow,
    requirePersonalAccount: () => undefined,
    readOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    openExternal: async () => undefined,
  });
  const result = await settle(() => handlers[channel]!({ sender: webContents, senderFrame: mainFrame } as never, payload));
  return { result, requests };
}

async function runCore(channel: BillingServerChannel, payload: unknown, outcome: () => Promise<unknown>) {
  const { fetch, requests } = recorder(outcome);
  const { requests: operations } = createBillingOperations({ ...environment, fetch, paymentHistoryFallbacks: new Map() });
  const result = await settle(() => operations[channel](payload));
  return { result, requests };
}

const serverChannels = Object.keys(validPayloads) as BillingServerChannel[];

function invalidPayloads(valid: unknown): unknown[] {
  const variants: unknown[] = ['raw', null, { unexpected: true }];
  if (valid === undefined) return [...variants, {}];
  const payload = valid as Record<string, unknown>;
  for (const [key, value] of Object.entries(payload)) {
    variants.push({ ...payload, [key]: undefined }, { ...payload, [key]: 7 }, { ...payload, [key]: '../bad value!' });
    if (value && typeof value === 'object') {
      for (const nested of Object.keys(value)) {
        variants.push(
          { ...payload, [key]: { ...value, [nested]: undefined } },
          { ...payload, [key]: { ...value, [nested]: 7 } },
          { ...payload, [key]: { ...value, [nested]: '../bad value!' } },
        );
      }
    }
  }
  return variants;
}

describe('billing core shared by Desktop and Host', () => {
  it('keeps every billing channel registered on the Desktop after the split', () => {
    const handlers = createBillingHandlers({
      ...environment,
      fetch: recorder(() => Promise.resolve({})).fetch,
      getMainWindow: () => null,
      requirePersonalAccount: () => undefined,
      readOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    });
    expect(Object.keys(handlers).sort()).toEqual(Object.values(BILLING_INVOKE).sort());
    expect(serverChannels.length + 2).toBe(Object.values(BILLING_INVOKE).length);
  });

  it.each(serverChannels)('%s sends the same request and returns the same outcome as the Desktop handler', async (channel) => {
    for (const [, outcome] of serverOutcomes) {
      const desktop = await runDesktop(channel, validPayloads[channel], outcome);
      const core = await runCore(channel, validPayloads[channel], outcome);
      expect(core).toEqual(desktop);
    }
  });

  it.each(serverChannels)('%s rejects each malformed field the same way as the Desktop handler', async (channel) => {
    const outcome = () => Promise.resolve({});
    for (const payload of invalidPayloads(validPayloads[channel])) {
      const desktop = await runDesktop(channel, payload, outcome);
      const core = await runCore(channel, payload, outcome);
      expect(core).toEqual(desktop);
    }
  });

  it('keeps the direct payment handler and fails closed before dispatch when the Host cannot negotiate', async () => {
    const entries = HOST_IPC_FAMILIES.billing!.filter(entry => entry.access === 'write');
    expect(entries).toHaveLength(21);
    for (const entry of entries) {
      const channel = entry.channel as BillingServerChannel;
      const payload = validPayloads[channel];
      const { requests } = await runDesktop(channel, payload, () => Promise.reject(new Error('fixture')));
      expect(requests, channel).toHaveLength(1);
    }
    for (const negotiation of ['old', 'mismatch', 'malformed', 'unavailable']) {
      let paymentRequests = 0;
      const local = vi.fn();
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
      const ipcMain = {
        removeHandler(channel: string) { handlers.delete(channel); },
        handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) { handlers.set(channel, fn); },
      };
      const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', instanceId: 'fixture', token: 'fixture-only',
        readOwner: () => ({ canEnterApp: true, dataOwnerId: 'fixture-owner', ownerGeneration: 1 }),
        applyAuthState: () => {},
        fetch: async url => {
          if (!String(url).endsWith('/control/ipc-manifest')) { paymentRequests++; throw new Error('unexpected payment'); }
          if (negotiation === 'unavailable') throw new Error('fixture transport failed');
          const offers = negotiation === 'mismatch' ? entries.map(({ channel }) => ({ channel, fingerprint: 'different' })) : [];
          return Response.json({ protocol: 1, instanceId: 'fixture', entries: negotiation === 'malformed' ? null : offers });
        },
      });
      const admit = () => {};
      const routed = registerHostIpcProxies({ entries, ipcMain, proxy, admit: {
        'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit,
      } });
      claimProxiedChannels(ipcMain, () => {}, routed);
      const event = { sender: new EventEmitter() } as unknown as IpcMainInvokeEvent;
      for (const { channel } of entries) {
        ipcMain.handle(channel, local);
        await expect(handlers.get(channel)!(event, validPayloads[channel as BillingServerChannel]))
          .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      }
      expect(local).not.toHaveBeenCalled();
      expect(paymentRequests).toBe(0);
    }
  });

  it('opens only a verified portal for the document and owner that requested it', async () => {
    const url = 'https://billing.stripe.com/p/session/test_1';
    for (const transition of ['valid', 'redirect', 'frame', 'navigation', 'owner', 'generation', 'pending']) {
      const document = new AbortController();
      let owner: { dataOwnerId: string; ownerGeneration: number } | null = { dataOwnerId: 'owner', ownerGeneration: 1 };
      let frameCurrent = true;
      const opened = vi.fn(async () => {});
      const portal = openHostBillingPortal({
        signal: document.signal, readOwner: () => owner, openExternal: opened,
        admit: () => { if (!frameCurrent) throw new Error('replaced main frame'); },
        request: async () => {
          if (transition === 'frame') frameCurrent = false;
          if (transition === 'navigation') document.abort();
          if (transition === 'owner') owner = { dataOwnerId: 'other', ownerGeneration: 1 };
          if (transition === 'generation') owner = { dataOwnerId: 'owner', ownerGeneration: 3 };
          if (transition === 'pending') owner = null;
          return { url: transition === 'redirect' ? 'https://checkout.stripe.com/pay/test' : url };
        },
      });
      if (transition === 'valid') {
        await expect(portal).resolves.toEqual({ success: true });
        expect(opened.mock.calls).toEqual([[url]]);
      } else {
        await expect(portal).rejects.toThrow();
        expect(opened).not.toHaveBeenCalled();
      }
    }
    expect(HOST_IPC_FAMILIES.billing!.some(entry => entry.channel === BILLING_INVOKE.OPEN_PAYMENT_REDIRECT)).toBe(false);
  });

  it('returns the portal session URL that the Desktop handler opens', async () => {
    const url = 'https://billing.stripe.com/p/session/test_1';
    const opened: string[] = [];
    const { fetch, requests } = recorder(() => Promise.resolve({ url }));
    const mainFrame = {};
    const webContents = { mainFrame };
    const handlers = createBillingHandlers({
      ...environment,
      fetch,
      getMainWindow: () => ({ isDestroyed: () => false, webContents }) as unknown as BrowserWindow,
      requirePersonalAccount: () => undefined,
      readOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      openExternal: async (target) => {
        opened.push(target);
      },
    });
    const core = createBillingOperations({ ...environment, fetch, paymentHistoryFallbacks: new Map() });

    await expect(core.requestSubscriptionPortalSession()).resolves.toEqual({ url });
    await expect(
      handlers[BILLING_INVOKE.OPEN_SUBSCRIPTION_PORTAL]!({ sender: webContents, senderFrame: mainFrame } as never),
    ).resolves.toEqual({ success: true });
    expect(opened).toEqual([url]);
    expect(requests).toEqual([requests[0], requests[0]]);
  });
});
