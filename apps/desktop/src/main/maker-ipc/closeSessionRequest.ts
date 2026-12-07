/**
 * CLOSE_SESSION IPC 的业务体（依赖注入、可单测），register.ts 里的 ipcMain.handle
 * 只做 adapter（模式对齐 runtimeSetModel.ts）。
 *
 * preserveWorkspace 语义：调用方声明「这次 close 只是软重启子进程，会话逻辑上还活着」
 * ——典型场景是 /clear（清上下文后停留在同一会话）和鉴权重连（close + 1.5s 后 resend）。
 * 这类瞬态 close 不能触发 onClose 的重副作用（worktree auto-stash + 删除、临时附件
 * 清理），否则用户毫无感知地丢掉工作区（2026-07 实报：/clear 静默删活会话 worktree）。
 * 实现复用 rehydrate 同款 withRehydrateCloseSuppressed 抑制窗口。
 */

export interface CloseSessionRequestDeps {
  closeSession(sessionId: string): Promise<void>;
  withRehydrateCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  /** close 完成后的挂起交互清理（本地 IPC 附带动作，与 workspace 无关，恒执行）。 */
  cleanupPendingInteractions(sessionId: string): void;
  /** onlyIfIdle=true 时（如归档后关闭），用于判断会话是否已有新轮次/待处理输入在运行。 */
  isBusyForIdleClose?: (sessionId: string) => boolean;
}

export interface CloseSessionRequestOptions {
  preserveWorkspace?: boolean;
  /** 仅在会话空闲时关闭；归档后延迟到达的 close 不得掐断刚刚拉活的新轮次。 */
  onlyIfIdle?: boolean;
}

/**
 * 解析 IPC 传来的 opts（跨进程边界，形状不可信）：只认 `{ preserveWorkspace: true }`
 * 与 `{ onlyIfIdle: true }`，其余一律当普通 close。老版本 renderer / 老被控端不传第二参 → undefined → 旧行为。
 */
export function parseCloseSessionOptions(raw: unknown): CloseSessionRequestOptions {
  if (typeof raw !== 'object' || raw === null) return {};
  const record = raw as { preserveWorkspace?: unknown; onlyIfIdle?: unknown };
  const preserveWorkspace = record.preserveWorkspace;
  return {
    preserveWorkspace: preserveWorkspace === true,
    ...(record.onlyIfIdle === true ? { onlyIfIdle: true } : {}),
  };
}

export async function handleCloseSessionRequest(
  deps: CloseSessionRequestDeps,
  sessionId: string,
  rawOpts: unknown,
): Promise<void> {
  const opts = parseCloseSessionOptions(rawOpts);
  if (opts.onlyIfIdle && deps.isBusyForIdleClose?.(sessionId)) {
    return;
  }
  if (opts.preserveWorkspace) {
    await deps.withRehydrateCloseSuppressed(sessionId, () => deps.closeSession(sessionId));
  } else {
    await deps.closeSession(sessionId);
  }
  deps.cleanupPendingInteractions(sessionId);
}
