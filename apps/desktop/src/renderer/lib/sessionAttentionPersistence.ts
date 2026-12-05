/**
 * sessionAttentionPersistence — 侧边栏「完成未读」绿点跨重启保留。
 * ---------------------------------------------------------------------------
 * sessionAttentionStore 仍是内存里的唯一事实源;本模块只记「哪些本机任务此刻
 * 是 done(绿点)」,在登录账号确定后读回。
 *
 * 取舍(2026-12-05 用户确认):
 *   - 只存 done。红点(error)由数据库里的未处理告警推导,本来就跨重启;
 *     蓝点(awaiting)对应的提问 / 权限请求随任务进程退出而失效,重启后该轮
 *     按「上次被中断」处理,存下蓝点只会指向一个已不存在的请求。
 *   - 只存本机任务:另一台电脑上的任务由那台电脑的状态镜像决定,重连后自会同步。
 *   - 按账号分开存;未登录不落盘。
 *   - 每个任务单独一个键(值为标记时间):多个窗口共用同一账号的存储,各窗口
 *     只增删自己改动的那几个任务的键,不存在「读出整张表再写回」覆盖别的窗口
 *     刚写入结果的问题。
 *   - 生命周期:看过、标为已读、变成别的状态即删除;30 天前标记的条目和超过
 *     500 条的最旧条目在读回时淘汰。读写失败一律降级为「不保留」。
 */

const STORAGE_PREFIX = 'cindy.sessionAttentionDone.v1:';
export const SESSION_ATTENTION_DONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_ATTENTION_DONE_MAX_ENTRIES = 500;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 某账号所有绿点键的公共前缀;账号与任务 id 都编码,`:` 不会出现在编码结果里。 */
function ownerPrefix(ownerId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(ownerId)}:`;
}

function removeQuietly(store: Storage, key: string): void {
  try {
    store.removeItem(key);
  } catch {
    // 存储不可用:放弃这次清理。
  }
}

/**
 * 按「最新状态」更新若干任务:`done` 为 true 的记上(已记的保留原标记时间),
 * 其余删除。每个任务只动自己的键。
 */
export function updatePersistedSessionAttentionDone(
  ownerId: string,
  changes: ReadonlyMap<string, boolean>,
  now = Date.now(),
): void {
  const store = storage();
  if (!store || changes.size === 0) return;
  const prefix = ownerPrefix(ownerId);
  for (const [sessionId, done] of changes) {
    if (!sessionId) continue;
    const key = `${prefix}${encodeURIComponent(sessionId)}`;
    try {
      if (!done) store.removeItem(key);
      else if (store.getItem(key) === null) store.setItem(key, String(now));
    } catch {
      // 配额满 / 存储不可用:放弃这次保存,内存里的绿点不受影响。
    }
  }
}

/** 读回某账号的绿点任务;损坏、过期和超出上限的最旧条目在这里删掉。 */
export function readPersistedSessionAttentionDone(ownerId: string, now = Date.now()): string[] {
  const store = storage();
  if (!store) return [];
  const prefix = ownerPrefix(ownerId);
  const entries: Array<{ key: string; sessionId: string; markedAt: number }> = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      let sessionId = '';
      try {
        sessionId = decodeURIComponent(key.slice(prefix.length));
      } catch {
        sessionId = '';
      }
      const markedAt = Number(store.getItem(key));
      if (!sessionId || !Number.isFinite(markedAt) || now - markedAt > SESSION_ATTENTION_DONE_TTL_MS) {
        stale.push(key);
      } else {
        entries.push({ key, sessionId, markedAt });
      }
    }
  } catch {
    return [];
  }
  entries.sort((left, right) => right.markedAt - left.markedAt);
  for (const entry of entries.slice(SESSION_ATTENTION_DONE_MAX_ENTRIES)) stale.push(entry.key);
  for (const key of stale) removeQuietly(store, key);
  return entries.slice(0, SESSION_ATTENTION_DONE_MAX_ENTRIES).map((entry) => entry.sessionId);
}
