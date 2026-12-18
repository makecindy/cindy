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
    return { paths, truncated: missing.sort().join('\0') };
  }, [snapshot, changeSets, repoRoot, activeSession]);

  const owner = getDataOwnerGeneration();
  const request = useMemo(
    () => activeSession && repoRoot && truncated
      ? { sessionId: activeSession, repoRoot, deviceId, owner, ids: truncated.split('\0') }
      : null,
    [activeSession, repoRoot, deviceId, owner, truncated],
  );
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    extra: Set<string>;
    failed: string[];
    loading: boolean;
  } | null>(null);
  const loaded = result?.request === request ? result : null;
  const loading = Boolean(request && (!loaded || loaded.loading));
  useEffect(() => {
    if (!request || !loading) return;
    let cancelled = false;
    const current = () => !cancelled && isDataOwnerGenerationCurrent(request.owner);
    async function load() {
      if (!request) return;
      const extra = new Set(loaded?.extra);
      const failed: string[] = [];
      for (const id of loaded?.failed ?? request.ids) {
        if (!current()) return;
        try {
          const [detail] = await turnChangeReadApiFor(request.deviceId)
            .getTurnChangeSets(request.sessionId, [id]);
          if (!detail || detail.id !== id || detail.sessionId !== request.sessionId) {
            failed.push(id);
            continue;
          }
          addFilePaths(extra, detail.diffs, detail.cwd, request.repoRoot);
          if (detail.diffs.length < detail.fileCount) failed.push(id);
        } catch {
          failed.push(id);
        }
      }
      if (current()) setResult({ request, extra, failed, loading: false });
    }
    void load();
    return () => { cancelled = true; };
  }, [request, loaded, loading]);

  const merged = useMemo(() => loaded ? new Set([...paths, ...loaded.extra]) : paths, [paths, loaded]);
  const refresh = useCallback(() => {
    if (status === 'failed') retryList();
    if (loaded?.failed.length && !loaded.loading) {
      setResult((current) => current === loaded ? { ...loaded, loading: true } : current);
    }
  }, [status, retryList, loaded]);
  return {
    paths: merged,
    loading: status === 'loading' || loading,
    partial: status === 'failed' || Boolean(loaded?.failed.length),
    refresh,
  };
}
