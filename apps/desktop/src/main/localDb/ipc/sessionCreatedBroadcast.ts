/**
 * 新建会话通知的唯一出口：tap + 本机广播。
 * 写代次由 DbClient 写路径推进，这里只负责通知 renderer / device-link。
 *
 * Maker / scheduler / plugin / IM / fork / hook / learn 必须走这里，
 * 不要再复制 tapWindowBroadcast + webContents.send 循环。
 */

import { BrowserWindow } from 'electron';

import { tapWindowBroadcast } from '../../device-link/broadcast-tap';
import { isProvisionalSession } from '../provisionalSessions';

/** 本机窗口重拉任务列表(不经 device-link)：新建页的未发送任务被删掉时用。 */
export function emitSessionListChangedLocally(sessionId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:created', { sessionId });
    } catch {
      // best-effort UI refresh
    }
  }
}

export interface SessionCreatedBroadcastOptions {
  /**
   * 为 true 时表示本次列表成员变化可能涉及已归档任务（如恢复显示已归档后台任务、
   * 导入历史归档会话或迁移含归档子任务的团队），renderer 需同步重拉 `archived` 桶。
   */
  includeArchived?: boolean;
  /**
   * 为 true 时表示该任务因静默消息新建（`send_to_session(create, silent: true)`），
   * renderer 在列表重拉前先把该 session 标为静默待归档，避免首帧闪进 TaskInbox「待处理」。
   */
  silentPendingArchive?: boolean;
}

export function emitSessionCreated(
  sessionId: string,
  options?: SessionCreatedBroadcastOptions,
): void {
  const payload: {
    sessionId: string;
    includeArchived?: true;
    silentPendingArchive?: true;
  } = {
    sessionId,
    ...(options?.includeArchived ? { includeArchived: true as const } : {}),
    ...(options?.silentPendingArchive ? { silentPendingArchive: true as const } : {}),
  };
  // 未发送任务只在本机可见；转正时会再通知一次。
  if (!isProvisionalSession(sessionId)) tapWindowBroadcast('local-db:sessions:created', payload);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:created', payload);
    } catch {
      // best-effort UI refresh, 失败不影响业务
    }
  }
}
