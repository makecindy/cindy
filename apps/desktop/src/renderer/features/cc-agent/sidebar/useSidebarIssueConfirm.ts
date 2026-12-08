import { useCallback, useSyncExternalStore } from 'react';

import { makerChatStore } from '@/lib/makerChatStore';

const subscribeNever = () => () => {};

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
