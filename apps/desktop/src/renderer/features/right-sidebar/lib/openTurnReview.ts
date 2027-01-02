import { captureSidebarSelection, requestRevealSessionTab } from '../globalTabs';
import { addOrFocusSingletonTab, ensureHydrated, patchTabState } from '../store';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';

let nextRequestNonce = 0;

export async function openTurnReview(
  sessionId: string,
  changeSetIds: string[],
  opts: {
    selectedDiffId?: string | null;
    selectedPath?: string | null;
    requestNonce?: number;
    hostSessionId?: string | null;
    isTargetCurrent?: (sessionId: string) => boolean;
  } = {},
): Promise<void> {
  const requestNonce = opts.requestNonce ?? ++nextRequestNonce;
  const hostSessionId = opts.hostSessionId ?? sessionId;
  const selectionCurrent = captureSidebarSelection();
  const canReveal = () => selectionCurrent() && (opts.isTargetCurrent?.(hostSessionId) ?? true);
  const command = {
    type: 'open-turn-review' as const,
    sessionId,
    changeSetIds,
    selectedDiffId: opts.selectedDiffId ?? null,
    selectedPath: opts.selectedPath ?? null,
    requestNonce,
    hostSessionId,
  };
  const routeResult = await routeSidebarCommand(command);
  if (routeResult !== 'attached') {
    if (routeResult === 'routed')
      requestRightSidebarVisibility('open', { sessionId: hostSessionId });
    return;
  }

  await ensureHydrated(hostSessionId);
  const tab = await addOrFocusSingletonTab(hostSessionId, 'review', null);
  await patchTabState(hostSessionId, tab.id, (current) => {
    const preserved =
      current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
    const messageSnapshot = {
      kind: 'turn-set' as const,
      changeSetIds,
      targetSessionId: sessionId,
    };
    delete preserved.turnTarget;
    return {
      ...preserved,
      descriptor: messageSnapshot,
      messageSnapshot,
      jumpTarget: {
        diffId: opts.selectedDiffId ?? null,
        path: opts.selectedPath ?? null,
        nonce: requestNonce,
      },
    };
  });
  if (canReveal()) requestRevealSessionTab(hostSessionId, tab.id);
  requestRightSidebarVisibility('open', { sessionId: hostSessionId });
}
