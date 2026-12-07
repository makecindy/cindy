/**
 * 哪些任务所在的对话里, 除了账号所有者还有别人能说话。
 *
 * File: <owner-scoped userData>/channel-shared-sessions.json
 * 形态: { sessions: ["<sessionId>", ...] }
 *
 * 用途只有一个: 这类任务启动时不把账号级记忆的索引写进系统提示词
 * (docs/product-rules/cindy-memory.md §7)。索引里是每条记忆的标题和一句话摘要,
 * 写进提示词就等于交给了这段对话里的每一个人 —— 访客不调任何工具也能问出来。
 *
 * 判定来自渠道派发每一轮时给出的事实 (群聊 / 发起人不是账号所有者), 由 turnRunner 在任务
 * 启动之前登记。登记后不再撤销: 一段对话有过别人, 之后重启、从桌面端接着聊都算。
 * 任务删除后登记留着也无妨 (任务 id 不复用), 总量由 MAX_ENTRIES 兜住。
 *
 * 落在偏好文件而不是 sessions 表: 与 session-context-budget-store 同一条理由 ——
 * 加列要走迁移链, 旧包打开同一个库会因身份不符拒绝启动; 这里不参与查询也不需要事务。
 */

import type { TurnPermissionPolicy } from '@cindy/maker-core';

import type { ImMessageOrigin } from '../../../shared/imMessageSource';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { ownerScopedPath } from '../../ownerContext.js';
import type { ImChannelNoteSource } from './channelNote';
import { isGuestTurnAuthority } from './channelToolPolicy';

const log = desktopMakerLogger.child('channel-shared-sessions');

/** 深防线: 文件同步读写, 不让它无界增长。超出时丢最早登记的 (按登记顺序排列)。 */
const MAX_ENTRIES = 16_384;

interface SharedSessionsFile {
  sessions: string[];
  /**
   * 哪些任务当前原生会话确认是在「未注入账号级记忆索引」的前提下全新启动的。
   * ACP 在首轮把记忆 briefing 写进原生会话历史、Codex 在非 proxy thread/start 时
   * 把 developerInstructions 落进 rollout；重启后再 resume 同一个原生 id 仍会带着
   * 私人索引。据此判断共享后的 ACP / Codex 任务是否要先按 DB 历史重建原生会话。
   */
  cleanNativeSessions?: string[];
}

function normalizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(-MAX_ENTRIES);
}

function normalize(raw: unknown): SharedSessionsFile {
  const obj = raw && typeof raw === 'object' ? (raw as { sessions?: unknown; cleanNativeSessions?: unknown }) : undefined;
  return {
    sessions: normalizeIds(obj?.sessions),
    cleanNativeSessions: normalizeIds(obj?.cleanNativeSessions),
  };
}

const store = createOverrideSettingsFile<SharedSessionsFile>({
  filePath: () => ownerScopedPath('channel-shared-sessions.json'),
  defaults: { sessions: [], cleanNativeSessions: [] },
  normalize,
  log,
  label: 'channel-shared-sessions',
  maxBytes: 1_048_576,
  preserveUnreadableFile: true,
});

/** 这一轮所在的对话是不是别人也能说话的: 群聊, 或发起人不是账号所有者。 */
export function isSharedChannelTurn(turn: {
  channelNoteSource?: Pick<ImChannelNoteSource, 'chatKind'>;
  messageOrigin?: Pick<ImMessageOrigin, 'chat'>;
  turnPermissionPolicy?: Pick<TurnPermissionPolicy, 'autoReviewContext'>;
}): boolean {
  const authority = turn.turnPermissionPolicy?.autoReviewContext;
  return turn.channelNoteSource?.chatKind === 'group'
    || turn.messageOrigin?.chat?.kind === 'group'
    || authority?.source === 'group'
    || isGuestTurnAuthority(authority);
}

/**
 * 本进程里登记过的。落盘失败时它保证同一进程内仍然生效; 换账号后任务 id 不会重复,
 * 留着旧账号的 id 没有影响。
 */
const notedThisProcess = new Set<string>();

function readState(): SharedSessionsFile {
  store.invalidateIfChanged();
  return store.read();
}

function readSessions(): string[] {
  return readState().sessions;
}

/**
 * 这个任务所在的对话有没有登记过「别人也能说话」。账号目录还取不到时按「有」处理。
 * 登记文件损坏时读到的是空表 (文件保留、不覆盖): 本进程内的登记仍然生效, 重启前的丢失。
 */
export function isSharedChannelSession(sessionId: string): boolean {
  if (!sessionId) return false;
  if (notedThisProcess.has(sessionId)) return true;
  try {
    return readSessions().includes(sessionId);
  } catch (error) {
    log.warn('channel shared sessions unreadable; withholding the account memory index', {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * turnRunner 在派发一轮、任务启动之前调用。先记在内存里 (本进程内立即生效), 再落盘
 * (重启后仍生效); 落盘失败只记日志, 不拦这一轮。
 */
export function noteSharedChannelSession(sessionId: string): void {
  if (!sessionId || notedThisProcess.has(sessionId)) return;
  notedThisProcess.add(sessionId);
  try {
    const sessions = readSessions();
    if (sessions.includes(sessionId)) return;
    store.writePatch({ sessions: [...sessions, sessionId].slice(-MAX_ENTRIES) });
  } catch (error) {
    log.warn('channel shared session could not be saved; it holds until this app restarts', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 本进程里, 哪些任务这一次启动时提示词里带了账号级索引。任务启动钩子在每次启动时登记
 * (见 maker-host/shared-conversation-memory.ts)。只记在内存里: 进程退出后任务也不在运行了。
 */
const startedWithAccountIndex = new Set<string>();
/** 本进程里确认「全新启动且未带账号级索引」的任务 id (落盘失败时避免同进程反复重建)。 */
const cleanNativeThisProcess = new Set<string>();

/**
 * 这个任务当前的原生会话是否确认在未注入账号级记忆索引的前提下全新启动。
 * 读取失败时按未确认处理 (fail-closed), 避免漏掉私人索引清理。
 */
export function isNativeSessionCleanOfAccountIndex(sessionId: string): boolean {
  if (!sessionId) return false;
  if (cleanNativeThisProcess.has(sessionId)) return true;
  try {
    return (readState().cleanNativeSessions ?? []).includes(sessionId);
  } catch {
    return false;
  }
}

/**
 * 任务启动钩子调用: 这次启动的提示词里有没有账号级索引, 以及是否复用了已有原生会话。
 * - 带账号级索引: 记入 startedWithAccountIndex, 并撤掉 cleanNativeSessions 确认;
 * - 不带账号级索引且是全新原生会话 (!resumed): 登记为 cleanNativeSessions (跨重启有效);
 * - 不带账号级索引但只是 resume 旧原生会话: 不标记 clean (ACP 首轮 briefing / Codex rollout
 *   里的旧私人索引不会因 resume 消失)。
 */
export function noteSessionStartAccountIndex(
  sessionId: string,
  included: boolean,
  options?: { resumed?: boolean },
): void {
  if (!sessionId) return;
  if (included) {
    startedWithAccountIndex.add(sessionId);
    cleanNativeThisProcess.delete(sessionId);
    try {
      const clean = readState().cleanNativeSessions ?? [];
      if (clean.includes(sessionId)) {
        store.writePatch({ cleanNativeSessions: clean.filter((id) => id !== sessionId) });
      }
    } catch {
      /* 账号目录未就绪或只读环境: 内存态已撤销, 不阻塞启动 */
    }
    return;
  }
  startedWithAccountIndex.delete(sessionId);
  if (options?.resumed) return;
  cleanNativeThisProcess.add(sessionId);
  try {
    const clean = readState().cleanNativeSessions ?? [];
    if (!clean.includes(sessionId)) {
      store.writePatch({ cleanNativeSessions: [...clean, sessionId].slice(-MAX_ENTRIES) });
    }
  } catch {
    /* 账号目录未就绪或只读环境: 内存态已记下, 避免同进程反复重建 */
  }
}

/**
 * 对话已登记为「别人也能说话」, 但正在运行的这个任务是带着账号级索引启动的 ——
 * 登记发生在它启动之后 (把正在运行的桌面任务接管到群里; 升级前就在运行的群聊任务)。
 * 这种任务要先重新启动、去掉索引, 才能继续接这段对话里的轮次。
 */
export function sharedSessionCarriesAccountIndex(sessionId: string, isShared?: boolean): boolean {
  return startedWithAccountIndex.has(sessionId) && (isShared === true || isSharedChannelSession(sessionId));
}

/**
 * 共享对话里的 ACP / Codex 任务是否需要先按 DB 历史重建原生会话 (清掉旧 sdkSessionId):
 * - Claude Code 与 Pi 每次启动/恢复都会重写 --append-system-prompt, 仅重启进程即可去掉索引;
 * - ACP 在首轮把记忆 briefing 写进原生会话历史并在 session/resume|load 时跳过记忆加载;
 * - Codex 在非 proxy thread/start 时把 developerInstructions 写入 rollout 并在 thread/resume 保留。
 * 因此对已存在 sdkSessionId 的共享 ACP / Codex 任务, 若这次启动带过账号级索引或该原生会话从未
 * 确认以无索引状态全新启动 (含重启后的冷任务), 必须先走 context.rebuild 清掉 sdkSessionId 并用
 * 纯 DB 对话历史交接。
 */
export function sharedNativeSessionNeedsAccountIndexScrub(
  sessionId: string,
  row: { agentKind: string; sdkSessionId?: string | null; remoteHostId?: string | null },
  isSharedTask = false,
): boolean {
  if (!sessionId || !row.sdkSessionId || row.remoteHostId) return false;
  if (row.agentKind !== 'acp' && row.agentKind !== 'codex') return false;
  if (!isSharedTask && !isSharedChannelSession(sessionId)) return false;
  return startedWithAccountIndex.has(sessionId) || !isNativeSessionCleanOfAccountIndex(sessionId);
}

/** 仅测试用: 模拟应用重启 (内存清空, 文件还在)。 */
export function forgetNotedChannelSessionsForTest(): void {
  notedThisProcess.clear();
  startedWithAccountIndex.clear();
  cleanNativeThisProcess.clear();
}
