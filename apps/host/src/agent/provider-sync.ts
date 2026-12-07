/**
 * 供应商清单与使用方式表的同步在 Node Host 上的接法。规则与桌面端共用(desktop 的
 * provider-sync/providerSyncCore.ts);这里只提供 Host 自己的请求、账号和文件位置。Host 与桌面端
 * 共用设置目录时读写的是同一份文件,所以写入走跨进程锁,并且在资料让给桌面端期间不写。
 *
 * 这一版只把它接好,还没有地方调用 `start()`:不发请求、不写文件。
 */
import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { createProviderSync, type ProviderSync } from '../../../desktop/src/main/provider-sync/providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from '../../../desktop/src/main/provider-sync/providerSyncStorage.js';

/** Host 的聊天请求(agent/group-chat-request.ts)里,这里用到的那几个参数。 */
type ChatRequest = (
  baseUrl: string,
  route: string,
  signal: AbortSignal,
  method?: string,
  body?: unknown,
  actorId?: string,
  assertCurrent?: () => void,
) => Promise<unknown>;

interface Log {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/**
 * 账号私有设置项的请求。Host 的聊天请求自己带当前账号的令牌,并在每一跳发出前核对账号没变;
 * 调用方的核对(`assertCurrent`)也在那一刻一起做。
 */
export function createHostAccountPreferenceRequest(ports: {
  endpoint(): string | null | undefined;
  request: ChatRequest;
}): AccountPreferenceRequest {
  return async (path, init) => {
    const endpoint = ports.endpoint();
    if (!endpoint) throw new AccountPreferenceError('UNAVAILABLE');
    try {
      return await ports.request(
        endpoint, path, new AbortController().signal, init.method, init.body, undefined, init.assertCurrent,
      );
    } catch (error) {
      // 换成共用核心认识的错误:它靠错误码认出「别的设备先写了」。
      if (error instanceof ChatResponseError) throw new AccountPreferenceError(error.message, error.status);
      throw error;
    }
  };
}

export interface HostProviderSyncFacts {
  /** 哪个账号、第几次登录(`activeOwnerScopeKey()`)。 */
  owner: string;
  realm: string;
  /** 这个账号连的聊天服务;还不知道时为空。 */
  endpoint: string | null | undefined;
  /** 已登录、设备身份已确认,并且不在换账号途中。 */
  signedIn: boolean;
  deviceId: string | null;
}

export function createHostProviderSync(ports: {
  facts(): HostProviderSyncFacts;
  request: ChatRequest;
  /** 资料让给桌面端期间抛错:这段时间不写盘。 */
  assertWritable(): void;
  log: Log;
}): ProviderSync {
  const endpoint = () => ports.facts().endpoint || null;
  const account = () => {
    const facts = ports.facts();
    return facts.signedIn && facts.endpoint ? JSON.stringify([facts.owner, facts.realm, facts.endpoint]) : null;
  };
  return createProviderSync({
    preferences: createAccountPreferences({
      request: createHostAccountPreferenceRequest({ endpoint, request: (...args) => ports.request(...args) }),
      operationPrefix: 'providers',
    }),
    storage: createProviderSyncFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerSyncFileName(endpoint())),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId: () => {
      const facts = ports.facts();
      return facts.signedIn ? facts.deviceId : null;
    },
    now: () => Date.now(),
    log: ports.log,
  });
}
