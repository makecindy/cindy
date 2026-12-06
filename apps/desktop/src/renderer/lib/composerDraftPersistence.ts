/**
 * composerDraftPersistence — 输入框草稿正文跨重启保留(只存文字,对齐手机端)。
 * ---------------------------------------------------------------------------
 * composerDraftStore 仍是内存里的唯一事实源;本模块只负责把「任务输入框」的
 * 正文(Tiptap JSON)镜像到 localStorage,并在登录账号确定后读回。
 *
 * 取舍(2026-12-05 用户确认第一版只做文字):
 *   - 只存正文,不存附件、页面评论、群聊引用/点名、权限覆盖、路由意图等。
 *     附件依赖草稿托盘的活引用登记防回收,跨重启需要单独设计。
 *   - 只存任务输入框(普通任务 id 与新任务页);群聊、话题、侧边对话、排队消息
 *     编辑等带 `:` 作用域的临时输入框不存。
 *   - 按账号分开存;未登录(无数据归属人)不落盘。
 *   - 生命周期:发送成功、删除任务、清空输入框即删除;30 天没改过或超过
 *     200 条时,在下次读回时淘汰最旧的。单条超过 512 KB 不存。
 *   - 读写失败(配额满、存储不可用、内容损坏)一律静默降级为「不保留」,
 *     不影响输入本身;日志不带正文。
 */

import type { JSONContent } from '@tiptap/core';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';

const STORAGE_PREFIX = 'cindy.composerDraft.v1:';
export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 400;
export const COMPOSER_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMPOSER_DRAFT_MAX_ENTRIES = 200;
export const COMPOSER_DRAFT_MAX_BYTES = 512 * 1024;
/**
 * 发送、清空、删除任务时先写入再删除的值。其他窗口凭删除事件的旧值是它,才把删除当作清空;
 * 读回淘汰(过期、超上限)和写入失败的删除不带它,其他窗口内存与输入框里的草稿照旧保留。
 */
const CLEARED_MARKER = JSON.stringify({ v: 1, cleared: true });

interface StoredComposerDraft {
  v: 1;
  text: JSONContent;
  updatedAt: number;
}

export interface PersistedComposerDraft {
  sessionId: string;
  text: JSONContent;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 只有任务输入框的键参与持久化;作用域键(`bot-group:` / `queue-edit:` / `side-chat-pending:` …)都带冒号。 */
export function isPersistableComposerDraftSessionId(sessionId: string): boolean {
  if (sessionId === NEW_MAKER_DRAFT_KEY) return true;
  return sessionId.length > 0 && !sessionId.includes(':') && !sessionId.startsWith('__');
}

/** `ownerScopedKey` 即 composerDraftStore 的内存键(`owner:<账号>:<sessionId>`)。 */
function storageKeyFor(ownerScopedKey: string): string {
  return `${STORAGE_PREFIX}${ownerScopedKey}`;
}

function parseStored(raw: string): StoredComposerDraft | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredComposerDraft> | null;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt) ||
      !parsed.text ||
      typeof parsed.text !== 'object' ||
      parsed.text.type !== 'doc'
    ) {
      return null;
    }
    return parsed as StoredComposerDraft;
  } catch {
    return null;
  }
}

/** 写入一条正文;超限或写失败时删除旧值,避免重启后读回过时内容。返回是否已写入。 */
export function writePersistedComposerDraft(
  ownerScopedKey: string,
  text: JSONContent,
  now = Date.now(),
): boolean {
  const store = storage();
  if (!store) return false;
  const key = storageKeyFor(ownerScopedKey);
  try {
    const value = JSON.stringify({ v: 1, text, updatedAt: now } satisfies StoredComposerDraft);
    if (value.length * 2 > COMPOSER_DRAFT_MAX_BYTES) {
      store.removeItem(key);
      return false;
    }
    store.setItem(key, value);
    return true;
  } catch {
    try {
      store.removeItem(key);
    } catch {
      // 存储不可用:放弃这一条。
    }
    return false;
  }
}

/**
 * 解析另一个窗口写入 localStorage 后收到的 `storage` 事件。只认当前账号命名空间下
 * 任务输入框的键及尚未被覆盖的写入;返回 `text: null` 表示对方已清空(发送成功、清空、删除任务)。
 * 损坏的新值同样按清空处理,与读回时淘汰损坏条目的口径一致;不带清空标记的删除不算清空。
 */
export function readPersistedComposerDraftChange(
  storageKey: string,
  newValue: string | null,
  oldValue: string | null,
  ownerPrefix: string,
): { sessionId: string; text: JSONContent | null } | null {
  const prefix = storageKeyFor(ownerPrefix);
  if (!storageKey.startsWith(prefix)) return null;
  const sessionId = storageKey.slice(prefix.length);
  if (!isPersistableComposerDraftSessionId(sessionId)) return null;
  try {
    if (storage()?.getItem(storageKey) !== newValue) return null;
  } catch {
    return null;
  }
  if (newValue === null && oldValue !== CLEARED_MARKER) return null;
  return { sessionId, text: newValue ? parseStored(newValue)?.text ?? null : null };
}

/** 有意清空(发送成功、清空、删除任务):带上清空标记再删除,让其他窗口跟随。 */
export function removePersistedComposerDraft(ownerScopedKey: string): void {
  const store = storage();
  if (!store) return;
  const key = storageKeyFor(ownerScopedKey);
  try {
    if (store.getItem(key) === null) return;
    store.setItem(key, CLEARED_MARKER);
  } catch {
    // 标记写不进去:仍删除,其他窗口不跟随这次清空。
  }
  try {
    store.removeItem(key);
  } catch {
    // 存储不可用:残留的标记在下次读回时按损坏条目淘汰。
  }
}

/**
 * 读回某个账号命名空间(`owner:<账号>:`)下的全部草稿正文。过期、损坏、
 * 不再属于任务输入框的条目,以及超出条数上限的最旧条目,在这里直接删除,
 * 不让它们无限期留在磁盘上。
 */
export function readPersistedComposerDrafts(
  ownerPrefix: string,
  now = Date.now(),
): PersistedComposerDraft[] {
  const store = storage();
  if (!store) return [];
  const prefix = storageKeyFor(ownerPrefix);
  const live: Array<{ key: string; sessionId: string; draft: StoredComposerDraft }> = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      const raw = store.getItem(key);
      const draft = raw ? parseStored(raw) : null;
      if (
        !draft ||
        !isPersistableComposerDraftSessionId(sessionId) ||
        now - draft.updatedAt > COMPOSER_DRAFT_TTL_MS
      ) {
        stale.push(key);
        continue;
      }
      live.push({ key, sessionId, draft });
    }
  } catch {
    return [];
  }
  live.sort((left, right) => right.draft.updatedAt - left.draft.updatedAt);
  for (const extra of live.splice(COMPOSER_DRAFT_MAX_ENTRIES)) stale.push(extra.key);
  for (const key of stale) {
    try {
      store.removeItem(key);
    } catch {
      // 下次读回时再淘汰。
    }
  }
  return live.map(({ sessionId, draft }) => ({ sessionId, text: draft.text }));
}
