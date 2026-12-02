/**
 * secondaryWindowRightSidebarHandoff —— 任务在新窗口中打开时的右侧栏归属移交(renderer 侧纯逻辑)。
 *
 * 供 MainLayout 调用并可独立单测:
 *  - yieldRightSidebarToSecondaryWindow:老窗口(主窗或旧副窗)正开着目标任务的右侧栏时，
 *    保持该任务的持久化折叠偏好为展开(`false`)、释放该任务独占资源(webview / terminal PTY)、
 *    退出最大化、关闭老窗口自己的右侧栏，并回传 handoff(含非持久化会话的内存态 tab 快照)给新窗口。
 *  - applySecondaryWindowRightSidebarHandoff:新窗口接收认领结果或延迟推送的 handoff，
 *    导入非持久化 tab 快照，并在需要时展开当前会话的右侧栏。
 */

import type { RsbWindowTabSnapshot } from '../../shared/rightSidebarWindow';
import type {
  SecondaryWindowRightSidebarClaimResult,
  SecondaryWindowRightSidebarHandoffPayload,
  SecondaryWindowYieldRightSidebarPayload,
} from '../../shared/secondaryWindow';

export interface YieldRightSidebarDeps {
  currentSessionId: string | null;
  isCollapsed: boolean;
  isDetached: boolean;
  getTabSnapshot: (sessionId: string) => RsbWindowTabSnapshot | null;
  getSessionTabs: (sessionId: string) => ReadonlyArray<{ id: string; kind: string }>;
  releaseBrowserWebview: (tabId: string) => void;
  markTerminalPtyDetached: (tabId: string) => void;
  ensurePersistedExpanded: (sessionId: string) => void;
  exitMaximize: () => void;
  collapseSidebarVisually: () => void;
  sendHandoff: (payload: SecondaryWindowRightSidebarHandoffPayload) => void;
}

/**
 * 老窗口收到 `yield-right-sidebar` 推送时的处置。
 * 返回 true 表示本窗口确实正展示目标任务的右侧栏并已完成关闭与交接。
 */
export function yieldRightSidebarToSecondaryWindow(
  payload: SecondaryWindowYieldRightSidebarPayload,
  deps: YieldRightSidebarDeps,
): boolean {
  if (deps.isDetached || deps.isCollapsed) return false;
  if (!payload.sessionId || deps.currentSessionId !== payload.sessionId) return false;

  const snapshot = deps.getTabSnapshot(payload.sessionId);
  // 确保任务级折叠偏好保持展开，绝不把老窗口的视觉收起写回 collapsed=true 阻止新窗口展开。
  deps.ensurePersistedExpanded(payload.sessionId);

  for (const tab of deps.getSessionTabs(payload.sessionId)) {
    deps.releaseBrowserWebview(tab.id);
    if (tab.kind === 'terminal') {
      deps.markTerminalPtyDetached(tab.id);
    }
  }

  deps.exitMaximize();
  deps.collapseSidebarVisually();
  deps.sendHandoff({
    targetWindowId: payload.targetWindowId,
    sessionId: payload.sessionId,
    reveal: true,
    snapshot,
  });
  return true;
}

export interface ApplyRightSidebarHandoffDeps {
  currentSessionId: string | null;
  importTabSnapshot: (snapshot: RsbWindowTabSnapshot) => void;
  revealCurrentSessionSidebar: (sessionId: string) => void;
  rememberPendingReveal: (sessionId: string) => void;
}

/** 新窗口接收来自 main 认领或转发的 handoff 结果。 */
export function applySecondaryWindowRightSidebarHandoff(
  sessionId: string,
  result: SecondaryWindowRightSidebarClaimResult,
  deps: ApplyRightSidebarHandoffDeps,
): void {
  if (result.snapshot) {
    deps.importTabSnapshot(result.snapshot);
  }
  if (!result.reveal) return;
  if (deps.currentSessionId === sessionId) {
    deps.revealCurrentSessionSidebar(sessionId);
  } else {
    deps.rememberPendingReveal(sessionId);
  }
}
