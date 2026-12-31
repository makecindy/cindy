import { getAccessToken, refresh } from '../authManager.js';
import { createLogger } from '../logger.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { getDesktopChatServerEndpoint } from '../maker-ipc/chatServerEndpoint.desktop.js';
import {
  AccountPreferenceError,
  createAccountPreferenceChanges,
  createAccountPreferences,
  invalidAccountPreferenceResponse,
  type AccountPreferenceRequest,
  type AccountPreferences,
} from './accountPreferencesCore.js';

const REQUEST_TIMEOUT_MS = 10_000;
const log = createLogger('account-preferences');

async function request(path: string, init: Parameters<AccountPreferenceRequest>[1], retried = false): Promise<unknown> {
  const base = getDesktopChatServerEndpoint();
  if (!base) throw new AccountPreferenceError('UNAVAILABLE');
  const token = getAccessToken();
  if (!token) throw new AccountPreferenceError('AUTH_REQUIRED');
  init.assertCurrent?.();
  const res = await outboundFetch(`${base.replace(/\/+$/, '')}/v1${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }, init.assertCurrent);
  if (res.status === 401 && !retried) {
    init.assertCurrent?.();
    if (await refresh().catch(() => false)) return request(path, init, true);
  }
  let readable = true;
  const body = (await res.json().catch(() => {
    readable = false;
    return null;
  })) as { error?: { code?: unknown } } | null;
  if (!res.ok) {
    const code = typeof body?.error?.code === 'string' ? body.error.code : 'FAILED';
    throw new AccountPreferenceError(code, res.status);
  }
  if (!readable && init.method === 'GET') throw invalidAccountPreferenceResponse();
  return body;
}

export function requestDesktopChatAccount(path: string, init: Parameters<AccountPreferenceRequest>[1]): Promise<unknown> {
  return request(path, init);
}

export function createDesktopAccountPreferences(operationPrefix: string): AccountPreferences {
  return createAccountPreferences({ request: (path, init) => request(path, init), operationPrefix });
}

export const desktopAccountPreferenceChanges = createAccountPreferenceChanges({
  onListenerError: () => log.warn('Account preference change listener failed'),
});
