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
 *   - 每次只改动涉及的那几个任务:先读出最新值再写回,多个窗口同时改也不会
 *     用自己的旧快照覆盖别的窗口刚写的结果。
 *   - 生命周期:看过、标为已读、变成别的状态即删除;30 天前标记的条目和超过
 *     500 条的最旧条目在读回时淘汰。读写失败一律降级为「不保留」。
 */

const STORAGE_PREFIX = 'cindy.sessionAttentionDone.v1:';
export const SESSION_ATTENTION_DONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_ATTENTION_DONE_MAX_ENTRIES = 500;

/** sessionId → 标记时间(unix ms)。 */
type DoneTable = Record<string, number>;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function storageKeyFor(ownerId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(ownerId)}`;
}

function readTable(store: Storage, key: string): DoneTable {
  try {
    const raw = store.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { v?: unknown; items?: unknown } | null;
    if (!parsed || parsed.v !== 1 || !parsed.items || typeof parsed.items !== 'object') return {};
    const table: DoneTable = {};
    for (const [sessionId, markedAt] of Object.entries(parsed.items as Record<string, unknown>)) {
      if (sessionId && typeof markedAt === 'number' && Number.isFinite(markedAt)) {
        table[sessionId] = markedAt;
      }
    }
    return table;
  } catch {
    return {};
  }
}

function writeTable(store: Storage, key: string, table: DoneTable): void {
  try {
    if (Object.keys(table).length === 0) store.removeItem(key);
    else store.setItem(key, JSON.stringify({ v: 1, items: table }));
  } catch {
    // 配额满 / 存储不可用:放弃这次保存,内存里的绿点不受影响。
  }
}

/**
 * 按「最新状态」更新若干任务:`done` 为 true 的记上(已记的保留原标记时间),
 * 其余删除。没有实际变化时不写盘。
 */
export function updatePersistedSessionAttentionDone(
  ownerId: string,
  changes: ReadonlyMap<string, boolean>,
  now = Date.now(),
): void {
  const store = storage();
  if (!store || changes.size === 0) return;
  const key = storageKeyFor(ownerId);
  const table = readTable(store, key);
  let changed = false;
  for (const [sessionId, done] of changes) {
    if (done) {
      if (table[sessionId] === undefined) {
        table[sessionId] = now;
        changed = true;
      }
    } else if (table[sessionId] !== undefined) {
      delete table[sessionId];
      changed = true;
    }
  }
  if (changed) writeTable(store, key, table);
}

/** 读回某账号的绿点任务;过期和超出上限的最旧条目在这里删掉并写回。 */
export function readPersistedSessionAttentionDone(ownerId: string, now = Date.now()): string[] {
  const store = storage();
  if (!store) return [];
  const key = storageKeyFor(ownerId);
  const table = readTable(store, key);
  const entries = Object.entries(table);
  const live = entries
    .filter(([, markedAt]) => now - markedAt <= SESSION_ATTENTION_DONE_TTL_MS)
    .sort((left, right) => right[1] - left[1])
    .slice(0, SESSION_ATTENTION_DONE_MAX_ENTRIES);
  if (live.length !== entries.length) writeTable(store, key, Object.fromEntries(live));
  return live.map(([sessionId]) => sessionId);
}
