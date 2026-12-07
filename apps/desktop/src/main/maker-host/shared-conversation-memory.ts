/**
 * 对话里别人也能说话的任务 (群聊等), 启动时不把账号级记忆的索引写进系统提示词
 * (docs/product-rules/cindy-memory.md §7)。
 *
 * 索引是随任务启动写进提示词的, 之后每一轮都看得见 —— 包括访客发起的轮次; 逐轮的权限
 * 策略管不到它。所以在任务启动这一处决定: 登记过「别人也能说话」的任务, 账号级那一份
 * 只留一句说明, 项目那一份照常。记忆本身仍可用工具读写 (访客轮次要账号所有者确认)。
 *
 * 所有启动入口 (渠道、桌面端接着聊、定时任务、重启恢复) 都经过 maker-host 的启动钩子,
 * 这里是它调用的那一步。
 */

import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';

export interface SharedConversationMemoryOpts {
  workingDir?: string;
  projectDir?: string | null;
  workspaceKind?: string;
  remoteHostId?: string | null;
  resumeSessionId?: string;
  makerMemoryEnabled?: boolean;
  makerMemoryScopeKey?: string;
  makerMemoryIndexSnapshot?: string;
}

export async function withholdAccountMemoryIndexInSharedConversation(
  sessionId: string,
  opts: SharedConversationMemoryOpts,
  deps: {
    isSharedSession(sessionId: string): boolean;
    manager: Pick<MakerMemoryManager, 'getPromptIndex'>;
    warn(message: string, fields?: Record<string, unknown>): void;
    /**
     * 每次启动都登记「这次的提示词里有没有账号级索引」以及是否是 resume 旧原生会话。
     * 对话在任务启动之后才变成别人也能说话的 (把运行中的任务接管到群里 / 共享任务),
     * 渠道与发送事务据此决定重启运行时或重建原生会话历史。
     */
    noteStart?(sessionId: string, includesAccountIndex: boolean, options?: { resumed?: boolean }): void;
  },
): Promise<void> {
  const resumed = Boolean(opts.resumeSessionId);
  // 已经给了快照的 (旧式伙伴用自己的记忆、只聊天的群专线) 或显式关闭记忆的不动;
  // 伙伴的项目不在此列: 它与普通项目一样带账号级索引, 走下面同一条路。
  if (
    opts.makerMemoryEnabled === false
    || opts.makerMemoryIndexSnapshot !== undefined
    || opts.makerMemoryScopeKey?.startsWith('bot:')
    || !opts.workingDir
  ) {
    deps.noteStart?.(sessionId, false, { resumed });
    return;
  }
  if (!deps.isSharedSession(sessionId)) {
    // 引擎稍后自己读完整的索引。
    deps.noteStart?.(sessionId, true, { resumed });
    return;
  }
  deps.noteStart?.(sessionId, false, { resumed });
  try {
    const memoryScopeProjectDir = opts.workspaceKind === 'dialogue' ? undefined : opts.projectDir;
    const scopeKey = opts.makerMemoryScopeKey
      ?? await resolveMemoryScopeKey(
        opts.workingDir,
        opts.remoteHostId ?? undefined,
        memoryScopeProjectDir ? { projectDir: memoryScopeProjectDir } : undefined,
      );
    opts.makerMemoryIndexSnapshot = await deps.manager.getPromptIndex(scopeKey, { withholdUser: true });
  } catch (error) {
    // 取不到 (记忆已关闭、账号正在切换): 给空快照, 不能让引擎回落去读完整的索引。
    opts.makerMemoryIndexSnapshot = '';
    deps.warn('shared conversation memory index unavailable; starting without an index', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
