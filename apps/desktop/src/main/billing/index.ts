import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

import { BILLING_INVOKE, type BillingSubscriptionPortalResult } from '../../shared/billing.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  createBillingOperations,
  parseBillingRedirectUrl,
  type BillingOperation,
  type BillingServerFetch,
} from './billingCore.js';

const EXTERNAL_BROWSER_LAUNCH_TIMEOUT_MS = 10_000;

export type BillingIpcDependencies = {
  getMainWindow: () => BrowserWindow | null;
  requirePersonalAccount: () => void;
  getBaseUrl?: () => string;
  now?: () => number;
  getShareBaseUrl?: () => string;
  fetch?: BillingServerFetch;
  openExternal?: (url: string) => Promise<void>;
};

type BillingInvokeEvent = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;
type BillingHandler = (event: BillingInvokeEvent, payload?: unknown) => Promise<unknown>;

export function assertBillingMainWindowSender(
  event: BillingInvokeEvent,
  getMainWindow: () => BrowserWindow | null,
): void {
  const mainWindow = getMainWindow();
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throwIpcError('PERMISSION_DENIED', 'billing IPC is only available to the main window');
  }
}

function openExternalWithTimeout(
  openExternal: (url: string) => Promise<void>,
  url: string,
): Promise<BillingSubscriptionPortalResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout>;
    const finish = (result: BillingSubscriptionPortalResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };

    timeout = setTimeout(
      () => finish({ success: false, timedOut: true }),
      EXTERNAL_BROWSER_LAUNCH_TIMEOUT_MS,
    );
    try {
      void openExternal(url).then(
        () => finish({ success: true }),
        () => finish({ success: false }),
      );
    } catch {
      finish({ success: false });
    }
  });
}

export function createBillingHandlers(
  deps: BillingIpcDependencies,
): Record<string, BillingHandler> {
  const fetch: BillingServerFetch = deps.fetch ?? ((path, options) => serverApiFetch(path, options));
  const openExternal = deps.openExternal ?? ((url: string) => shell.openExternal(url));
  const core = createBillingOperations({
    fetch,
    getBaseUrl: deps.getBaseUrl ?? (() => getClientEndpoint('modelAccessApiBaseUrl')),
    getShareBaseUrl: deps.getShareBaseUrl ?? (() => getClientEndpoint('shareBaseUrl')),
    now: deps.now ?? (() => Date.now()),
    paymentHistoryFallbacks: new Map(),
  });
  const protect =
    (handler: BillingOperation): BillingHandler =>
    async (event, payload) => {
      assertBillingMainWindowSender(event, deps.getMainWindow);
      deps.requirePersonalAccount();
      return handler(payload);
    };
  const handlers: Record<string, BillingHandler> = {};
  for (const [channel, request] of Object.entries(core.requests)) {
    handlers[channel] = protect(request);
  }
  handlers[BILLING_INVOKE.OPEN_SUBSCRIPTION_PORTAL] = protect(async (raw) => {
    const session = await core.requestSubscriptionPortalSession(raw);
    return openExternalWithTimeout(openExternal, session.url);
  });
  handlers[BILLING_INVOKE.OPEN_PAYMENT_REDIRECT] = protect(async (raw) => {
    const url = parseBillingRedirectUrl(raw);
    try {
      await openExternal(url);
      return { success: true };
    } catch {
      return { success: false };
    }
  });
  return handlers;
}

export function registerBillingIpc(deps: BillingIpcDependencies): void {
  const handlers = createBillingHandlers(deps);
  for (const channel of Object.values(BILLING_INVOKE)) {
    const handler = handlers[channel];
    if (!handler) throw new Error(`billing handler is missing for ${channel}`);
    ipcMain.handle(channel, handler);
  }
}
