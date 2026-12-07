/**
 * Electron-free core for 账号私有的设置项(Chat Server `/v1/preferences`)。
 *
 * 一条设置项 = 键 + JSON 值 + 版本号,只有同一账号的设备能读写。写入带上读到的版本号,
 * 别的设备先写了就会收到 `REVISION_CONFLICT`,重读后再写。服务器在值变化时向这个账号的
 * 每台设备推送 `preference.changed`(自己的写入也会推回来),由 `createAccountPreferenceChanges`
 * 分发给各个使用方,各自只重读自己关心的键。
 *
 * Desktop(accountPreferences.desktop.ts)与 Node Host 各自提供请求函数,共用这里的读写规则。
 */
import { randomUUID } from 'node:crypto';

const MAX_WRITE_ATTEMPTS = 4;

/** `code` 是服务器的错误码,或本机的 `UNAVAILABLE`(没有服务地址)、`AUTH_REQUIRED`(没登录)。 */
export class AccountPreferenceError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = 'AccountPreferenceError';
  }
}

/**
 * 向 Chat Server 的 `/v1<path>` 发一次请求,返回解析后的响应体。服务器拒绝时必须抛
 * `AccountPreferenceError`(带服务器的错误码),这样冲突才能被认出来并重试。
 *
 * `assertCurrent` 由调用方提供,用来确认「发起这次读写的账号还是当前账号」:实现必须在取到令牌和
 * 服务地址之后、请求发出之前同步调用它,它抛错就不发。这样换账号途中,上一个账号的修改不会用
 * 新账号的令牌写出去。
 */
export type AccountPreferenceRequest = (
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown; assertCurrent?: () => void },
) => Promise<unknown>;

export interface AccountPreferenceRow {
  /** 没写过时为 null。 */
  value: unknown;
  /** 没写过时为 0。 */
  revision: number;
}

export interface AccountPreferences {
  /** `assertCurrent` 见 `AccountPreferenceRequest`。 */
  read(key: string, assertCurrent?: () => void): Promise<AccountPreferenceRow>;
  /** 带版本号写一次,返回新的版本号;别的设备先写了则抛 `REVISION_CONFLICT`。 */
  write(key: string, value: unknown, expectedRevision: number, assertCurrent?: () => void): Promise<number>;
  /** 读 → 改 → 带版本号写;冲突时重读重改,最多 4 次。`update` 返回 undefined 表示不用写。 */
  update(key: string, update: (value: unknown) => unknown): Promise<void>;
}

export function isAccountPreferenceConflict(error: unknown): boolean {
  return error instanceof AccountPreferenceError && error.code === 'REVISION_CONFLICT';
}

export function createAccountPreferences(ports: {
  request: AccountPreferenceRequest;
  /** 写入操作编号的前缀,用来在服务端区分是哪个功能写的。 */
  operationPrefix: string;
}): AccountPreferences {
  async function read(key: string, assertCurrent?: () => void): Promise<AccountPreferenceRow> {
    // `?key=` 只读这一条;旧版服务忽略它、返回全部记录,这里照样按 key 挑出来。
    const rows = await ports.request(`/preferences?key=${encodeURIComponent(key)}`, { method: 'GET', assertCurrent });
    const row = Array.isArray(rows)
      ? (rows as Array<{ key?: unknown; value?: unknown; revision?: unknown } | null>).find((item) => item?.key === key)
      : undefined;
    return { value: row?.value ?? null, revision: typeof row?.revision === 'number' ? row.revision : 0 };
  }

  async function write(key: string, value: unknown, expectedRevision: number, assertCurrent?: () => void): Promise<number> {
    const result = await ports.request('/preferences', {
      method: 'POST',
      body: { operationId: `${ports.operationPrefix}.${randomUUID()}`, key, expectedRevision, value },
      assertCurrent,
    });
    const revision = (result as { revision?: unknown } | null)?.revision;
    return typeof revision === 'number' ? revision : expectedRevision + 1;
  }

  async function update(key: string, change: (value: unknown) => unknown): Promise<void> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const { value, revision } = await read(key);
      const next = change(value);
      if (next === undefined) return;
      try {
        await write(key, next, revision);
        return;
      } catch (error) {
        if (isAccountPreferenceConflict(error)) continue;
        throw error;
      }
    }
    throw new AccountPreferenceError('REVISION_CONFLICT');
  }

  return { read, write, update };
}

export interface AccountPreferenceChanges {
  /** 登记一个使用方;返回取消登记的函数。 */
  subscribe(listener: (key: string) => void): () => void;
  /** 服务器推来某个键变了:逐个告诉使用方,一个出错不影响其他。 */
  notify(key: string): void;
}

export function createAccountPreferenceChanges(ports: {
  onListenerError(error: unknown): void;
}): AccountPreferenceChanges {
  const listeners = new Set<(key: string) => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(key) {
      for (const listener of [...listeners]) {
        try { listener(key); } catch (error) { ports.onListenerError(error); }
      }
    },
  };
}
