import { useCallback, useSyncExternalStore } from 'react';

import { makerChatStore } from '@/lib/makerChatStore';

const EMPTY_PENDING_ISSUE_CONFIRM_IDS: ReadonlySet<string> = new Set();
const subscribeNever = () => () => {};

function getEmptyPendingIssueConfirmIds(): ReadonlySet<string> {
  return EMPTY_PENDING_ISSUE_CONFIRM_IDS;
}

export function useSidebarIssueConfirm(localSessionId: string | undefined): boolean {
  const getSnapshot = useCallback(
    () => localSessionId !== undefined && makerChatStore.hasPendingIssueConfirm(localSessionId),
    [localSessionId],
  );
  return useSyncExternalStore(
    localSessionId === undefined ? subscribeNever : makerChatStore.subscribeAll,
    getSnapshot,
  );
}

export function usePendingIssueConfirmSessionIds(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(
    enabled ? makerChatStore.subscribePendingIssueConfirmSessionIds : subscribeNever,
    enabled ? makerChatStore.getPendingIssueConfirmSessionIds : getEmptyPendingIssueConfirmIds,
    enabled ? makerChatStore.getPendingIssueConfirmSessionIds : getEmptyPendingIssueConfirmIds,
  );
}
