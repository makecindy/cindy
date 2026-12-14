import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useTurnChangeSetList } from '@/components/chat/useTurnChangeSets';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { turnChangeReadApiFor } from '@/lib/gitReviewTransport';
import { resolveToolFilePath } from '@/lib/localPathResolver';
import { makerChatStore } from '@/lib/makerChatStore';
import { absoluteToWorkdirRelative, collectLastTurnEvidence } from '../../lib/lastTurnChangedFiles';

export {
  absoluteToWorkdirRelative as absoluteToRepoRelative,
  collectLastTurnPaths,
} from '../../lib/lastTurnChangedFiles';

function addFilePaths(
  paths: Set<string>,
  files: readonly { path: string; oldPath: string | null }[],
  cwd: string,
  repoRoot: string,
) {
  for (const file of files) {
    for (const path of [file.path, file.oldPath]) {
      if (!path) continue;
      const relative = absoluteToWorkdirRelative(resolveToolFilePath(path, cwd), repoRoot);
      if (relative) paths.add(relative);
    }
  }
}

export function useLastTurnFilter(
  sessionId: string | null,
  repoRoot: string | null,
  remoteHostId: string | null = null,
  enabled = true,
  deviceId: string | null = null,
) {
  const activeSession = enabled && repoRoot && remoteHostId === null ? sessionId : null;
  const { summaries: changeSets, status, retry: retryList } = useTurnChangeSetList(
    activeSession ?? undefined,
    remoteHostId,
  );
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!sessionId || !enabled) return () => undefined;
      return makerChatStore.subscribe(sessionId, onChange);
    },
    [enabled, sessionId],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId || !repoRoot || !enabled) return '[[],[]]';
    const { messages } = makerChatStore.getSnapshot(sessionId);
    const { paths, anchors } = collectLastTurnEvidence(messages, repoRoot);
    return JSON.stringify([[...paths].sort(), [...anchors]]);
  }, [enabled, repoRoot, sessionId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const { paths, truncated } = useMemo(() => {
    const [toolPaths, anchorIds] = JSON.parse(snapshot) as [string[], string[]];
    const anchors = new Set(anchorIds);
    const paths = new Set(toolPaths);
    const missing: string[] = [];
    if (repoRoot && activeSession) {
      for (const summary of changeSets) {
        if (!anchors.has(summary.anchorClientId)) continue;
        addFilePaths(paths, summary.files, summary.cwd, repoRoot);
        if (summary.fileCount > summary.files.length) missing.push(summary.id);
      }
    }
    return { paths, truncated: missing.join('\0') };
  }, [snapshot, changeSets, repoRoot, activeSession]);

  const [retry, setRetry] = useState(0);
  const owner = getDataOwnerGeneration();
  const request = useMemo(
    () => activeSession && repoRoot && truncated
      ? { sessionId: activeSession, repoRoot, deviceId, owner, ids: truncated.split('\0'), retry }
      : null,
    [activeSession, repoRoot, deviceId, owner, truncated, retry],
  );
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    extra: Set<string>;
    partial: boolean;
  } | null>(null);
  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const current = () => !cancelled && isDataOwnerGenerationCurrent(request.owner);
    async function load() {
      if (!request) return;
      const extra = new Set<string>();
      let partial = false;
      for (const id of request.ids) {
        if (!current()) return;
        try {
          const [detail] = await turnChangeReadApiFor(request.deviceId)
            .getTurnChangeSets(request.sessionId, [id]);
          if (!detail || detail.id !== id || detail.sessionId !== request.sessionId) {
            partial = true;
            continue;
          }
          addFilePaths(extra, detail.diffs, detail.cwd, request.repoRoot);
          if (detail.diffs.length < detail.fileCount) partial = true;
        } catch {
          partial = true;
        }
      }
      if (current()) setResult({ request, extra, partial });
    }
    void load();
    return () => { cancelled = true; };
  }, [request]);

  const loaded = result?.request === request ? result : null;
  const merged = useMemo(() => loaded ? new Set([...paths, ...loaded.extra]) : paths, [paths, loaded]);
  const refresh = useCallback(() => {
    if (status === 'failed') retryList();
    if (loaded?.partial) setRetry((value) => value + 1);
  }, [status, retryList, loaded]);
  return {
    paths: merged,
    loading: status === 'loading' || Boolean(request && !loaded),
    partial: status === 'failed' || Boolean(loaded?.partial),
    refresh,
  };
}
