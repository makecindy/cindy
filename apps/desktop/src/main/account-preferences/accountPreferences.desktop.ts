/**
 * 账号私有设置项在 Desktop 上的接法:用当前登录账号的令牌请求 Chat Server。不带 `X-Chat-Actor`,
 * 读写的就是这个账号本人的记录,别的账号读不到。读写规则在 accountPreferencesCore.ts。
 */
import { getAccessToken, refresh } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import {
  AccountPreferenceError,
  createAccountPreferenceChanges,
  createAccountPreferences,
  type AccountPreferenceRequest,
  type AccountPreferences,
} from './accountPreferencesCore.js';

const REQUEST_TIMEOUT_MS = 10_000;
const log = createLogger('account-preferences');

async function request(path: string, init: Parameters<AccountPreferenceRequest>[1], retried = false): Promise<unknown> {
  const base = getClientEndpoint('chatApiBaseUrl');
  if (!base) throw new AccountPreferenceError('UNAVAILABLE');
  const token = getAccessToken();
  if (!token) throw new AccountPreferenceError('AUTH_REQUIRED');
  // 地址和令牌是这一刻读到的:让调用方确认它们还属于发起这次读写的账号,再发出去。
  init.assertCurrent?.();
  const res = await outboundFetch(`${base.replace(/\/+$/, '')}/v1${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // 令牌刚好过期:刷新一次再试,与 Chat Server 客户端一致;刷新失败不登出账号。
  if (res.status === 401 && !retried && (await refresh().catch(() => false))) return request(path, init, true);
  const body = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  if (!res.ok) {
    const code = typeof body?.error?.code === 'string' ? body.error.code : 'FAILED';
    throw new AccountPreferenceError(code, res.status);
  }
  return body;
}

export function createDesktopAccountPreferences(operationPrefix: string): AccountPreferences {
  return createAccountPreferences({ request: (path, init) => request(path, init), operationPrefix });
}

/** Chat Server 推来的「这个账号的某个设置项变了」,分发给登记过的使用方(maker-ipc/register.ts 接入)。 */
export const desktopAccountPreferenceChanges = createAccountPreferenceChanges({
  onListenerError: () => log.warn('Account preference change listener failed'),
});
