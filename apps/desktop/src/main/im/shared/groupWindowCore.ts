import { CHANNEL_HISTORY_MAX_MESSAGES, CHANNEL_HISTORY_MAX_CHARS, CHANNEL_HISTORY_ENTRY_MAX_CHARS, truncateChannelHistory, selectChannelHistory } from '@cindy/slack-hook-protocol';
/**
 * 官方/个人 Telegram bot 群消息窗口共享核心。
 *
 * 虽位于 im/shared，hook-control 官方 bot 也直接消费本模块；provider 必填且
 * 读写、GC、游标与统计均不得跨命名空间。
 */

import {
  formatSharedBotGroupAuthor,
  GROUP_HISTORY_NOTE,
  SHARED_BOT_GROUP_IDENTITY_NOTE,
  stripTrailingSharedBotSignature,
} from '@cindy/im';
import { and, desc, eq, gt, like, lt, lte, or, sql, type SQL } from 'drizzle-orm';

import { getDbClient, tryGetDbClient } from '../../localDb/client/current';
import { hookGroupContextCursors, hookGroupMessages } from '../../localDb/schema';
import type { Logger } from '../../logger';
import {
  getGroupWindowNamespaceStats,
  maybeLogGroupWindowNamespaceStats,
  maybeSweepExpiredGroupWindowCursors,
  prepareGroupWindowText,
} from './groupWindowMaintenance';

export {
  GROUP_CONTEXT_CURSOR_RETENTION_MS,
  GROUP_WINDOW_ENTRY_TEXT_MAX_BYTES,
  getGroupWindowNamespaceStats,
  sweepExpiredGroupWindowCursors,
} from './groupWindowMaintenance';

export const GROUP_WINDOW_ENTRY_TEXT_MAX_CHARS = CHANNEL_HISTORY_ENTRY_MAX_CHARS;
const CONTEXT_READ_LIMIT = CHANNEL_HISTORY_MAX_MESSAGES + 1;
const CONTEXT_MAX_CHARS = CHANNEL_HISTORY_MAX_CHARS;
const CURSOR_MAX_KEYS = 1000;
const CURSOR_ROLLBACK_MAX_ATTEMPTS = 3;
const CURSOR_ROLLBACK_RETRY_DELAY_MS = 25;

/**
 * 群消息池的保留上限 —— **按存储大小, 不按条数**。
 *
 * 按条数(旧策略: 每群 500 条)在活跃群里几天就把去年的内容挤没了, 而这个池子的
 * 用途正是回查很久以前的对话(「去年谁说了啥」)。字节口径由 `hook_group_message_stats`
 * 的 SQLite 触发器在增删改时自动维护, 判定几乎零额外开销。
 *
 * `maxRowsPerNamespace` 只是防止极端行数膨胀的安全阀(海量空消息把行开销撑爆),
 * 设得足够高, 正常使用永远碰不到 —— 它不是日常清理手段。
 *
 * 字节口径为 `text` + `image_refs` 的 UTF-8 大小；0136 更新既有统计触发器，
 * 容量统计与下方回收边界使用同一口径。沿用 `text_bytes` / `textBytes` 名称兼容
 * 既有调用方。其余 `file_names` / `chat_name` / `author` / id 与索引仍由行数阀兜底。
 */
export type GroupWindowRetentionPolicy = {
  /** 该 provider 命名空间保留的正文与图片标识字节上限。 */
  maxTextBytesPerNamespace: number;
  /** 安全阀: 行数上限。 */
  maxRowsPerNamespace: number;
};

/** 触发回收后收敛到上限的这个比例, 避免超限后每插一条都删一条。 */
const RETENTION_LOW_WATER_RATIO = 0.9;

/**
 * 保留上限的**默认数值** —— 官方与个人 bot 共用同一组数字, 但各自持有一份。
 *
 * 数据与额度是天然分离的: 每条记录带 provider 命名空间(官方
 * `telegram:<principalId>`、个人 `telegram-personal:<botId>`), 统计表以 provider
 * 为主键、回收也按 provider 过滤 —— 两个账号同时在用就是两个命名空间、两份独立
 * 额度, 谁也吃不掉谁的份, 消息更不会串。这里共享的只是「1 GiB 这个数」, 不是
 * 这 1 GiB 本身。
 *
 * 1 GiB 按一条群消息 100~300 字节估约几百万到上千万条; 日活 500 条的群一年
 * 20~50 MB。碰不到正是目的: 它是安全阀, 不是日常清理。
 */
export const DEFAULT_GROUP_WINDOW_RETENTION: Readonly<GroupWindowRetentionPolicy> = Object.freeze({
  maxTextBytesPerNamespace: 1024 * 1024 * 1024,
  maxRowsPerNamespace: 5_000_000,
});

export interface GroupWindowEntryInput {
  provider: string;
  chatId: string;
  threadId: string;
  messageId: string;
  chatName?: string | null;
  author: { name: string; isBot?: boolean };
  text: string;
  fileNames?: string[];
  imageRefs?: import('@cindy/im').TelegramHistoryImageRef[];
  sentAt: number;
}

export interface GroupWindowImageMessageRef {
  messageId: string;
  threadId: string;
  author: string;
  sentAt: number;
}

export interface GroupContextAssembly {
  prefix: string;
  /** Included messages only; excludes the trigger and truncation notice. */
  messageCount?: number;
  /** 实际纳入上下文的消息原生 id(时间正序) — 渠道据此补齐这些消息带的附件。 */
  messageIds?: string[];
  attachmentMessageIds?: string[];
  /** 实际纳入上下文且带 imageRefs 的消息(时间正序) — 供官方 bot 补齐近期群聊图片。 */
  imageMessages?: GroupWindowImageMessageRef[];
  /** 若触发消息已落入群窗口，提供其署名与发送时间供近期图片优先级与时间窗计算。 */
  triggerAuthor?: string;
  triggerSentAt?: number;
  /** 任务/消息被实际受理后调用；拒绝时不调用，未读批次留给下次触发。 */
  commit: (
    guard?: GroupContextCommitGuard,
  ) => void | GroupContextCommitReceipt | Promise<void | GroupContextCommitReceipt>;
}

/**
 * 可选的受理代次守卫。持久游标写入前后都会检查它；账号边界在中途失效时，
 * commit 必须回滚自己刚写入的游标，避免“任务没跑但上下文已跳过”。
 */
export type GroupContextCommitGuard = () => boolean | Promise<boolean>;

/** commit 已落下游标后的补偿句柄；只撤销本次写入，不覆盖并发推进的更高游标。 */
export interface GroupContextCommitReceipt {
  rollback(): Promise<void>;
}

interface GroupWindowRow {
  id: number;
  threadId: string;
  messageId: string;
  author: string;
  isBot: number;
  text: string;
  fileNames: string | null;
  hasImageRefs: number;
  sentAt: number;
}

/**
 * 同 (provider, chatId) 在途入库写队列跟踪: 个人/官方 bot 的消息入窗均以 fire-and-forget
 * 发起, 若紧随其后的触发消息在入库完成前读取窗口, 会漏掉刚刚收到的转发图或前一条发言。
 * 只跟踪 insert 本身(不等 retention GC), assembleGroupWindowContext 读前先等待它们落盘。
 */
const pendingChatWrites = new Map<string, Set<Promise<unknown>>>();

function chatWriteKey(provider: string, chatId: string): string {
  return `${provider}\0${chatId}`;
}

function trackChatWrite<T>(provider: string, chatId: string, work: Promise<T>): Promise<T> {
  const key = chatWriteKey(provider, chatId);
  let set = pendingChatWrites.get(key);
  if (!set) {
    set = new Set();
    pendingChatWrites.set(key, set);
  }
  set.add(work);
  return work.finally(() => {
    set?.delete(work);
    if (set?.size === 0 && pendingChatWrites.get(key) === set) {
      pendingChatWrites.delete(key);
    }
  });
}

async function flushPendingChatWrites(provider: string, chatId: string): Promise<void> {
  const key = chatWriteKey(provider, chatId);
  for (let round = 0; round < 3; round += 1) {
    const set = pendingChatWrites.get(key);
    if (!set || set.size === 0) return;
    await Promise.allSettled([...set]);
  }
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function formatMonthDayTime(d: Date): string {
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * IM 群历史的统一时间格式(所有渠道同一口径): 本机时区 `MM-DD HH:mm`,
 * 写在每行发言人之后。与整理时刻同年、同 UTC 偏移的消息不逐行重复年份与时区,
 * 由 {@link formatImHistoryTimeNote} 在块尾一次性给出参照; 跨年的消息前补年份,
 * 跨夏令时切换(偏移与当前不同)的消息后补该消息自己的偏移, 保证每行可还原绝对时间。
 */
export function formatImHistoryTime(ms: number, nowMs: number = Date.now()): string {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const year = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}-`;
  const offset =
    d.getTimezoneOffset() === now.getTimezoneOffset() ? '' : ` (${formatUtcOffset(d)})`;
  return `${year}${formatMonthDayTime(d)}${offset}`;
}

/** 带年份与时区的完整时间(检索工具结果用, 单条脱离上下文也能读懂)。 */
export function formatImHistoryDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${formatMonthDayTime(d)} (${formatUtcOffset(d)})`;
}

/** 本机时区偏移, 如 `UTC+13:00` / `UTC-03:30`。 */
function formatUtcOffset(d: Date): string {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/**
 * 群历史块尾的时间参照: 行内时间的时区 + 上下文整理时间。模型据此判断每条消息
 * 是刚发的还是几天前的, 不把旧消息当成当下的话。
 *
 * 写「整理于」而不是「当前时间」: 前缀在入队前就已拼好, 繁忙会话可能排队很久才
 * 真正派发, 这个时刻只代表组装时间。行内省略年份/偏移也以同一时刻为基准, 所以
 * 无论何时派发, 整段说明都自洽。
 */
export function formatImHistoryTimeNote(nowMs: number = Date.now()): string {
  const now = new Date(nowMs);
  return `每行发言人后的时间为该消息的发送时间（本机时区 ${formatUtcOffset(now)}；未写年份的与整理时间同年，括号内另注 UTC 偏移的按所注偏移计）。本段上下文整理于 ${now.getFullYear()}-${formatMonthDayTime(now)}，可能早于实际回复时间。`;
}

export function createFenceNeutralizer(tags: readonly string[]): (value: string) => string {
  const pattern = new RegExp(`<(\\/?)(${tags.join('|')})`, 'gi');
  return (value) => value.replace(pattern, '<\u200b$1$2');
}

/** retention 不传即永久保留；传入时只在显式 provider 内执行两级 GC。 */
export async function recordGroupWindowEntry(
  entry: GroupWindowEntryInput,
  retention?: GroupWindowRetentionPolicy,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const storedText = prepareGroupWindowText(entry.provider, entry.text);
  // 用 `.run()` 的 changes 判重, **不能用 `.returning()`**: main 侧的 drizzle 是
  // createDrizzleProxy 的代理, 它对没有 select fields 的 builder 一律走 'run' op 并
  // 返回空数组(proxy 里写明「RETURNING 当前未使用」)。于是 `.returning()` 在生产上
  // 恒得空数组 —— 每条入库都被判成重复, 直接 return false, 回收与容量观测一次都
  // 不会跑。onConflictDoNothing 下 changes===0 正是「这条已存在」, 语义等价。
  const inserted = await trackChatWrite(
    entry.provider,
    entry.chatId,
    Promise.resolve(
      db
        .insert(hookGroupMessages)
        .values({
          provider: entry.provider,
          chatId: entry.chatId,
          threadId: entry.threadId,
          messageId: entry.messageId,
          chatName: entry.chatName,
          author: entry.author.name,
          isBot: entry.author.isBot === true ? 1 : 0,
          text: storedText,
          fileNames: entry.fileNames?.length ? JSON.stringify(entry.fileNames) : null,
          imageRefs: entry.imageRefs?.length ? JSON.stringify(entry.imageRefs) : null,
          sentAt: entry.sentAt,
          createdAt: Date.now(),
        })
        .onConflictDoNothing()
        .run(),
    ),
  );
  if (inserted.changes === 0) return false;
  if (retention === undefined) {
    await maybeLogGroupWindowNamespaceStats(entry.provider);
    return true;
  }

  await enforceNamespaceRetention(entry.provider, retention);
  await maybeLogGroupWindowNamespaceStats(entry.provider);
  return true;
}

/**
 * 同一命名空间的回收串行化。
 *
 * 并发入库时两次回收会各读一次统计、各算一次边界, 算出的删除范围互相重叠 ——
 * 后跑的那次从**已经回收过**的剩余记录再往后移边界, 把低水位以内的历史也一起
 * 删了。串起来跑就只有第一次真正动手, 后面那次重读统计发现已在水位内直接退出。
 */
const retentionRuns = new Map<string, Promise<void>>();

/**
 * 按存储大小回收一个 provider 命名空间的群历史。
 *
 * 删的是**最旧的行**(按自增 id), 跨群一视同仁 —— 与「保留最近这段时间」的直觉
 * 一致。刻意不再有「每群只留 N 条」那一级: 它会让活跃群几天内就把去年的内容挤没,
 * 而这个池子的用途正是回查很久以前的对话。
 *
 * 触发即回收到**低水位**(上限的 90%)而不是刚好压线, 否则超限后每插一条都要删一条,
 * 每次入库都带一次删除。
 */
function enforceNamespaceRetention(
  provider: string,
  retention: GroupWindowRetentionPolicy,
): Promise<void> {
  const run = (retentionRuns.get(provider) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => runNamespaceRetention(provider, retention));
  retentionRuns.set(provider, run);
  return run.finally(() => {
    if (retentionRuns.get(provider) === run) retentionRuns.delete(provider);
  });
}

async function runNamespaceRetention(
  provider: string,
  retention: GroupWindowRetentionPolicy,
): Promise<void> {
  const stats = await getGroupWindowNamespaceStats(provider);
  // 只有真的越过上限才动手 —— 常态下回收的全部成本就是这一行统计读取。
  // 一旦动手就收到低水位, 而不是刚好压线, 否则超限后每插一条都要删一条。
  if (
    stats.textBytes <= retention.maxTextBytesPerNamespace &&
    stats.rows <= retention.maxRowsPerNamespace
  )
    return;
  await keepNewestWithinTargets(
    provider,
    Math.floor(retention.maxTextBytesPerNamespace * RETENTION_LOW_WATER_RATIO),
    Math.max(1, Math.floor(retention.maxRowsPerNamespace * RETENTION_LOW_WATER_RATIO)),
  );
}

/**
 * 把该命名空间收敛到「最新的这些留下, 更旧的删掉」—— **一条 DELETE 说完**。
 *
 * 判据是**绝对目标**(保住最新的 targetBytes 字节 / targetRows 行), 不是相对量
 * (「再删掉 X 字节」)。这条差别决定了并发安全:
 *
 * - 相对量要先读统计再算删多少。两个进程(dev + 正式包、多个 --passive 实例共用
 *   同一 userData)各自读到同一份旧统计, 就会各删一遍, 低水位被删穿, 极端情况
 *   一路删到只剩一行。进程内的 Promise 串行只管得住自己这一个进程。
 * - 绝对目标下, 边界完全由**执行那一刻的库内数据**决定: 谁先跑谁把线划在同一
 *   个位置, 后跑的那个重算一遍得到同一条线, 于是删不到任何东西。天然幂等,
 *   重复执行、并发执行、跨进程执行结果都一样, 不需要锁、事务或版本号 CAS,
 *   也就不需要动 schema。
 *
 * 边界取法: 从**最新往回**累计正文与图片标识字节及行数, 累计量还在目标以内的那些留下,
 * 比其中最旧那条还旧的全删。`rn = 1` 那一项保证最新一行永远留着 —— 阈值被配得
 * 极小(或单条消息就超过阈值)时不能把整个命名空间清空。
 *
 * 整条走 query builder: main 侧的 drizzle 是 createDrizzleProxy 的代理, 只把
 * builder 的终结方法转发给 worker RPC, 直接在 db 上跑 raw SQL 会落进代理内部
 * 只会抛错的 fakeSqliteClient.prepare()(见 groupWindowRetentionProxy.test.ts)。
 */
async function keepNewestWithinTargets(
  provider: string,
  targetBytes: number,
  targetRows: number,
): Promise<void> {
  const db = getDbClient().drizzle;
  const newest = db
    .select({
      id: hookGroupMessages.id,
      cumBytes:
        sql<number>`sum(length(cast(${hookGroupMessages.text} as blob)) + coalesce(length(cast(${hookGroupMessages.imageRefs} as blob)), 0)) over (order by ${hookGroupMessages.id} desc)`.as(
          'cum_bytes',
        ),
      rn: sql<number>`row_number() over (order by ${hookGroupMessages.id} desc)`.as('rn'),
    })
    .from(hookGroupMessages)
    .where(eq(hookGroupMessages.provider, provider))
    .as('newest');
  // 留下来的那批里最旧的一条; 比它还旧的全删。
  const oldestKept = db
    .select({ id: sql<number>`min(${newest.id})` })
    .from(newest)
    .where(
      and(
        lte(newest.rn, targetRows),
        // rn = 1 兜底: 最新一行无论多大都留着, 绝不清空命名空间。
        or(lte(newest.cumBytes, targetBytes), eq(newest.rn, 1)),
      ),
    );
  await db
    .delete(hookGroupMessages)
    .where(and(eq(hookGroupMessages.provider, provider), lt(hookGroupMessages.id, oldestKept)))
    .run();
}

async function readPersistedCursor(provider: string, cursorKey: string): Promise<number> {
  const rows = await getDbClient()
    .drizzle.select({ cursorId: hookGroupContextCursors.cursorId })
    .from(hookGroupContextCursors)
    .where(
      and(
        eq(hookGroupContextCursors.provider, provider),
        eq(hookGroupContextCursors.cursorKey, cursorKey),
      ),
    )
    .limit(1);
  return rows[0]?.cursorId ?? 0;
}

async function persistCursor(
  provider: string,
  cursorKey: string,
  cursorId: number,
  previousCursor: number,
): Promise<number> {
  const now = Date.now();
  await getDbClient()
    .drizzle.insert(hookGroupContextCursors)
    .values({ provider, cursorKey, cursorId, updatedAt: now })
    .onConflictDoUpdate({
      target: [hookGroupContextCursors.provider, hookGroupContextCursors.cursorKey],
      // Multiple lanes may finish close together. Never let an older commit
      // move a durable cursor backwards.
      set: {
        cursorId: sql`MAX(cursor_id, excluded.cursor_id)`,
        updatedAt: now,
      },
    });
  await maybeSweepExpiredGroupWindowCursors(now);
  // The UPSERT is the durable write boundary. Do not read the row back here:
  // a successful write must still leave the caller with a rollback receipt if
  // a subsequent read happens to fail. The in-memory value is monotonic, and
  // a concurrent higher commit is protected by the update/rollback guards.
  return Math.max(previousCursor, cursorId);
}

/**
 * 仅在该行仍等于本次 commit 写入的 maxId 时回滚，避免覆盖并发任务已经推进的
 * 更高游标。旧值为 0 时删除行，保持空游标的原始形态。
 */
async function rollbackPersistedCursor(
  provider: string,
  cursorKey: string,
  maxId: number,
  previousCursor: number,
): Promise<number> {
  const db = getDbClient().drizzle;
  const rowFilter = and(
    eq(hookGroupContextCursors.provider, provider),
    eq(hookGroupContextCursors.cursorKey, cursorKey),
    eq(hookGroupContextCursors.cursorId, maxId),
  );
  if (previousCursor > 0) {
    await db
      .update(hookGroupContextCursors)
      .set({ cursorId: previousCursor, updatedAt: Date.now() })
      .where(rowFilter);
  } else {
    await db.delete(hookGroupContextCursors).where(rowFilter);
  }
  return readPersistedCursor(provider, cursorKey);
}

function rememberCursor(cursors: Map<string, number>, cursorKey: string, cursor: number): void {
  cursors.set(cursorKey, cursor);
  if (cursors.size <= CURSOR_MAX_KEYS) return;
  const oldest = cursors.keys().next().value;
  if (oldest !== undefined) cursors.delete(oldest);
}

/** 清理指定 provider 命名空间的内存态与持久游标。 */
export async function resetGroupWindowCursors(args: {
  cursors: Map<string, number>;
  providerPrefixes: readonly string[];
  providerNames?: readonly string[];
  clearPersisted?: boolean;
}): Promise<void> {
  args.cursors.clear();
  if (
    args.clearPersisted === false ||
    (args.providerPrefixes.length === 0 && (args.providerNames?.length ?? 0) === 0)
  )
    return;
  const filters = [
    ...args.providerPrefixes.map((prefix) => like(hookGroupContextCursors.provider, `${prefix}%`)),
    ...(args.providerNames ?? []).map((provider) => eq(hookGroupContextCursors.provider, provider)),
  ];
  const dbClient = tryGetDbClient();
  if (!dbClient) return;
  await dbClient.drizzle
    .delete(hookGroupContextCursors)
    .where(filters.length === 1 ? filters[0] : or(...filters));
}

async function readRows(args: {
  provider: string;
  chatId: string;
  threadFilter: SQL<unknown>;
  cursor: number;
}): Promise<GroupWindowRow[]> {
  return getDbClient()
    .drizzle.select({
      id: hookGroupMessages.id,
      threadId: hookGroupMessages.threadId,
      messageId: hookGroupMessages.messageId,
      author: hookGroupMessages.author,
      isBot: hookGroupMessages.isBot,
      text: hookGroupMessages.text,
      fileNames: hookGroupMessages.fileNames,
      hasImageRefs: sql<number>`${hookGroupMessages.imageRefs} is not null`,
      sentAt: hookGroupMessages.sentAt,
    })
    .from(hookGroupMessages)
    .where(
      and(
        eq(hookGroupMessages.provider, args.provider),
        eq(hookGroupMessages.chatId, args.chatId),
        args.threadFilter,
        gt(hookGroupMessages.id, args.cursor),
      ),
    )
    .orderBy(desc(hookGroupMessages.id))
    .limit(CONTEXT_READ_LIMIT);
}

export async function assembleGroupWindowContext(args: {
  provider: string;
  chatId: string;
  threadId: string;
  cursors: Map<string, number>;
  cursorKey: string;
  triggerMessageId: string | null;
  fallbackThreadFilter?: SQL<unknown>;
  replyMessageId?: string;
  reservedChars?: number;
  reservedMessages?: number;
  /** Host runtimes do not expose the desktop-only group history MCP. */
  historyMediaToolsAvailable?: boolean;
  /**
   * 共享官方 Bot 群聊身份标注上下文：提供时会在渲染阶段区分「自己的 Cindy」与
   * 「其他成员的 Cindy」、剥离 bot 回复末尾的系统署名噪音，并在尾部提示语补齐共享 Bot
   * 身份说明。个人独立 Bot 省略此项。
   */
  sharedBotContext?: { ownerName?: string | null };
  neutralize: (value: string) => string;
  log: Logger;
}): Promise<GroupContextAssembly> {
  await flushPendingChatWrites(args.provider, args.chatId);
  const inMemoryCursor = args.cursors.get(args.cursorKey);
  const cursor = inMemoryCursor ?? (await readPersistedCursor(args.provider, args.cursorKey));
  if (inMemoryCursor === undefined) rememberCursor(args.cursors, args.cursorKey, cursor);
  const read = (threadFilter: SQL<unknown>) =>
    readRows({ provider: args.provider, chatId: args.chatId, threadFilter, cursor });
  const primaryRows = await read(eq(hookGroupMessages.threadId, args.threadId));
  const fallbackRows = args.fallbackThreadFilter ? await read(args.fallbackThreadFilter) : [];

  const rows = [...primaryRows, ...fallbackRows].sort((a, b) => a.id - b.id);
  const maxId = rows.reduce((max, row) => Math.max(max, row.id), cursor);
  const eligible = (row: GroupWindowRow) =>
    row.messageId !== args.triggerMessageId && row.messageId !== args.replyMessageId;
  const render = (row: GroupWindowRow): string => {
    let fileNote = '';
    if (row.fileNames !== null) {
      try {
        const names = JSON.parse(row.fileNames) as string[];
        if (names.length) fileNote = ` (附件: ${names.join(', ')}；仅历史记录，是否提供文件以本轮实际附件为准)`;
      } catch { fileNote = ' (附件信息不可读)'; }
    }
    const isBot = row.isBot === 1;
    const authorLabel = args.sharedBotContext
      ? formatSharedBotGroupAuthor(row.author, {
          isBot,
          currentOwnerName: args.sharedBotContext.ownerName,
          fallbackText: row.text,
        })
      : row.author;
    const bodyText = args.sharedBotContext && isBot
      ? stripTrailingSharedBotSignature(row.text)
      : row.text;
    const imageId = row.hasImageRefs ? ` [图片消息 #${row.messageId}]` : '';
    return args.neutralize(`[${authorLabel}] ${formatImHistoryTime(row.sentAt)}${imageId} ${truncateChannelHistory(bodyText + fileNote)}`);
  };
  const maxChars = CONTEXT_MAX_CHARS - (args.reservedChars ?? 0);
  const maxMessages = CHANNEL_HISTORY_MAX_MESSAGES - (args.reservedMessages ?? 0);
  // The primary lane owns the budget. Newer fallback-topic traffic must not
  // displace General messages before the shared cursor commits past them.
  const primary = selectChannelHistory(primaryRows.filter(eligible).sort((a, b) => a.id - b.id), {
    id: (row) => row.messageId, render, maxChars, maxMessages,
  });
  const primaryIds = new Set(primaryRows.map((row) => row.messageId));
  const fallback = selectChannelHistory(fallbackRows.filter((row) =>
    eligible(row) && !primaryIds.has(row.messageId)).sort((a, b) => a.id - b.id), {
    id: (row) => row.messageId,
    render,
    maxChars: maxChars - primary.entries.reduce((total, entry) => total + entry.text.length + 1, 0),
    maxMessages: maxMessages - primary.entries.length,
  });
  const picked = [...primary.entries, ...fallback.entries]
    .map(({ item, text }) => ({ ...item, line: text }))
    .sort((a, b) => a.id - b.id);
  const truncated = primary.truncated || fallback.truncated ||
    primaryRows.length >= CONTEXT_READ_LIMIT || fallbackRows.length >= CONTEXT_READ_LIMIT;
  const lines = picked.map(({ line }) => line);

  const commit =
    maxId > cursor
      ? async (guard?: GroupContextCommitGuard): Promise<void | GroupContextCommitReceipt> => {
          const current = args.cursors.get(args.cursorKey) ?? 0;
          if (maxId <= current) return;
          if (guard !== undefined && !(await guard())) return;
          try {
            const previousDurableCursor = await readPersistedCursor(args.provider, args.cursorKey);
            const durableCursor = await persistCursor(
              args.provider,
              args.cursorKey,
              maxId,
              previousDurableCursor,
            );
            let rolledBack = false;
            const receipt: GroupContextCommitReceipt = {
              rollback: async (): Promise<void> => {
                if (rolledBack) return;
                let lastError: unknown;
                for (let attempt = 0; attempt < CURSOR_ROLLBACK_MAX_ATTEMPTS; attempt += 1) {
                  try {
                    const restoredDurableCursor = await rollbackPersistedCursor(
                      args.provider,
                      args.cursorKey,
                      maxId,
                      previousDurableCursor,
                    );
                    const latest = args.cursors.get(args.cursorKey) ?? 0;
                    if (latest <= maxId) {
                      rememberCursor(
                        args.cursors,
                        args.cursorKey,
                        Math.max(current, restoredDurableCursor),
                      );
                    }
                    // Keep the receipt live until the durable restore has
                    // completed. A transient SQLite failure must leave the
                    // caller able to retry the compensation instead of
                    // silently turning a failed rollback into a permanent
                    // cursor advance.
                    rolledBack = true;
                    return;
                  } catch (error) {
                    lastError = error;
                    if (attempt + 1 < CURSOR_ROLLBACK_MAX_ATTEMPTS) {
                      await new Promise<void>((resolve) =>
                        setTimeout(resolve, CURSOR_ROLLBACK_RETRY_DELAY_MS * (attempt + 1)),
                      );
                    }
                  }
                }
                const rollbackError =
                  lastError instanceof Error ? lastError : new Error(String(lastError));
                args.log.warn(`group context cursor rollback failed: ${rollbackError.message}`);
                // Do not report compensation as successful after the bounded
                // retry budget is exhausted. Callers must keep the failure
                // visible rather than discarding an unexecuted task as if its
                // durable cursor had been restored.
                throw rollbackError;
              },
            };
            if (guard !== undefined && !(await guard())) {
              await receipt.rollback();
              return;
            }
            const latest = args.cursors.get(args.cursorKey) ?? 0;
            if (durableCursor > latest) rememberCursor(args.cursors, args.cursorKey, durableCursor);
            return receipt;
          } catch (error) {
            // Durable cursor failure must not turn an already-routable message
            // into a stuck queue/running slot. Keep the old in-memory cursor so
            // the same batch is retried on the next trigger.
            args.log.warn(`group context cursor persist failed: ${String(error)}`);
          }
        }
      : (): void => undefined;
  if (lines.length === 0) return { prefix: '', messageCount: 0, commit };
  if (truncated) lines.unshift('[... 更早的消息已省略 ...]');
  const imageLookupNote = args.historyMediaToolsAvailable !== false && picked.some((row) => row.hasImageRefs)
    ? '\n用户问到上文图片且本轮未附图时，可用 cindy_group_history 的 get_images 按图片消息号取图；不确定消息号时先用 search 定位。'
    : '';
  const triggerRow = args.triggerMessageId
    ? rows.find((row) => row.messageId === args.triggerMessageId)
    : undefined;
  const imageMessages: GroupWindowImageMessageRef[] = picked
    .filter((row) => Boolean(row.hasImageRefs))
    .map((row) => ({
      messageId: row.messageId,
      threadId: row.threadId,
      author: row.author,
      sentAt: row.sentAt,
    }));
  const sharedBotNote = args.sharedBotContext ? SHARED_BOT_GROUP_IDENTITY_NOTE : '';
  const header = cursor > 0 ? '[自你上次请求后群里新增的消息]' : '[群里最近的消息]';
  args.log.info(
    `group context assembled: entries=${lines.length}${truncated ? ' (truncated)' : ''}`,
  );
  return {
    prefix: `<group_chat_context>\n${header}\n${lines.join(
      '\n',
    )}\n</group_chat_context>\n${GROUP_HISTORY_NOTE}${sharedBotNote}${formatImHistoryTimeNote()}${imageLookupNote}\n\n`,
    messageCount: picked.length,
    attachmentMessageIds: picked.filter((row) => row.fileNames && row.fileNames !== '[]').map((row) => row.messageId),
    messageIds: picked.map(({ messageId }) => messageId),
    ...(imageMessages.length > 0 ? { imageMessages } : {}),
    ...(triggerRow ? { triggerAuthor: triggerRow.author, triggerSentAt: triggerRow.sentAt } : {}),
    commit,
  };
}
