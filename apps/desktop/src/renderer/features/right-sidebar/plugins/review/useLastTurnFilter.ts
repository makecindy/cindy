import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { useTurnChangeSets } from '@/components/chat/useTurnChangeSets';
import { resolveToolFilePath } from '@/lib/localPathResolver';
import { makerChatStore } from '@/lib/makerChatStore';
import { absoluteToWorkdirRelative, collectLastTurnPaths, startsUserTurn } from '../../lib/lastTurnChangedFiles';

const EMPTY_PATH_SNAPSHOT = '[]';

export {
  absoluteToWorkdirRelative as absoluteToRepoRelative,
  collectLastTurnPaths,
} from '../../lib/lastTurnChangedFiles';

export function useLastTurnFilter(
  sessionId: string | null,
  repoRoot: string | null,
  remoteHostId: string | null = null,
  enabled = true,
): Set<string> {
  const changeSets = useTurnChangeSets(
    enabled && repoRoot ? (sessionId ?? undefined) : undefined,
    remoteHostId,
  );
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!sessionId) return () => undefined;
      return makerChatStore.subscribe(sessionId, onChange);
    },
    [sessionId],
  );
  const getSnapshot = useCallback((): string => {
    if (!sessionId || !repoRoot) return EMPTY_PATH_SNAPSHOT;
    const { messages } = makerChatStore.getSnapshot(sessionId);
    const paths = collectLastTurnPaths(messages, repoRoot);
    const user = messages.findLast(startsUserTurn);
    if (user) {
      for (const changeSet of changeSets) {
        if (changeSet.anchorClientId !== user.clientId) continue;
        for (const file of changeSet.files) {
          for (const path of [file.path, file.oldPath]) {
            if (!path) continue;
            const relative = absoluteToWorkdirRelative(
              resolveToolFilePath(path, changeSet.cwd),
              repoRoot,
            );
            if (relative) paths.add(relative);
          }
        }
      }
    }
    return JSON.stringify([...paths].sort());
  }, [changeSets, repoRoot, sessionId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  return useMemo(
    () => new Set<string>(JSON.parse(snapshot) as string[]),
    [snapshot],
  );
}
