import type {
  RsbWindowPluginFilePreviewHandoff,
  RsbWindowTabSnapshot,
} from '../../shared/rightSidebarWindow';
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
  getSessionPluginFilePreviews?: (sessionId: string) => RsbWindowPluginFilePreviewHandoff[];
  releaseBrowserWebview: (tabId: string) => void;
  markTerminalPtyDetached: (tabId: string) => void;
  ensurePersistedExpanded: (sessionId: string) => void;
  exitMaximize: () => void;
  collapseSidebarVisually: () => void;
  sendHandoff: (payload: SecondaryWindowRightSidebarHandoffPayload) => void;
}

export function yieldRightSidebarToSecondaryWindow(
  payload: SecondaryWindowYieldRightSidebarPayload,
  deps: YieldRightSidebarDeps,
): boolean {
  if (deps.isDetached || deps.isCollapsed) return false;
  if (!payload.sessionId || deps.currentSessionId !== payload.sessionId) return false;

  const snapshot = deps.getTabSnapshot(payload.sessionId);
  const pluginFilePreviews = deps.getSessionPluginFilePreviews?.(payload.sessionId) ?? [];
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
    ...(pluginFilePreviews.length > 0 ? { pluginFilePreviews } : {}),
  });
  return true;
}

export interface ApplyRightSidebarHandoffDeps {
  currentSessionId: string | null;
  importTabSnapshot: (snapshot: RsbWindowTabSnapshot) => void;
  applyPluginFilePreviews?: (
    sessionId: string,
    previews: readonly RsbWindowPluginFilePreviewHandoff[],
  ) => void;
  revealCurrentSessionSidebar: (sessionId: string) => void;
  rememberPendingReveal: (sessionId: string) => void;
}

export function applySecondaryWindowRightSidebarHandoff(
  sessionId: string,
  result: SecondaryWindowRightSidebarClaimResult,
  deps: ApplyRightSidebarHandoffDeps,
): void {
  if (result.snapshot) {
    deps.importTabSnapshot(result.snapshot);
  }
  if (result.pluginFilePreviews && result.pluginFilePreviews.length > 0) {
    deps.applyPluginFilePreviews?.(sessionId, result.pluginFilePreviews);
  }
  if (!result.reveal) return;
  if (deps.currentSessionId === sessionId) {
    deps.revealCurrentSessionSidebar(sessionId);
  } else {
    deps.rememberPendingReveal(sessionId);
  }
}
