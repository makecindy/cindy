import { useEffect, useMemo, useState } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import type {
  GitContextDirSource,
  GitContextSnapshot,
  GitHeadInfo,
  SessionGitDirResult,
  SessionPrRef,
  PrStatusResult,
} from '@/lib/gitContext.types';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { usePrActions, usePrRefsForSession, usePrStatuses } from '@/contexts/PrRefsContext';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { MAX_STATUS_QUERIES, PR_STATUS_REFRESH_INTERVAL_MS, prStatusKey } from '@/lib/prStatus';
import { createLogger } from '@/lib/logger';
import { extractRemoteOptionalReadMiss } from '@/utils/ipcError';

const log = createLogger('useSessionGitContext');

export { MAX_STATUS_QUERIES, PR_STATUS_REFRESH_INTERVAL_MS, prStatusKey } from '@/lib/prStatus';

const DIR_RERESOLVE_INTERVAL_MS = 60_000;

const GET_FOR_SESSION_CHANNEL = 'git-context:get-for-session';

interface ResolvedBranch {
  head: GitHeadInfo | null;
  branchSource: GitContextDirSource;
}

const LAST_BRANCH_LIMIT = 64;
const lastBranchBySession = new Map<string, ResolvedBranch>();

function rememberBranch(sessionId: string, value: ResolvedBranch): void {
  lastBranchBySession.delete(sessionId);
  if (!value.head && !value.branchSource) return;
  lastBranchBySession.set(sessionId, value);
  if (lastBranchBySession.size > LAST_BRANCH_LIMIT) {
    const oldest = lastBranchBySession.keys().next().value;
    if (oldest !== undefined) lastBranchBySession.delete(oldest);
  }
}

async function invokeRemoteGitContext<T>(
  deviceId: string,
  channel: string,
  args: unknown[],
): Promise<T> {
  return (await window.electronAPI.deviceLink.invoke(deviceId, channel, args)) as T;
}

export interface SessionGitContext {
  head: GitHeadInfo | null;
  branchSource: GitContextDirSource;
  prRefs: SessionPrRef[];
  prStatuses: Map<string, PrStatusResult>;
}

export function useSessionGitContext(session: Session): SessionGitContext {
  const sessionId = session.id;
  const worktreeMeta = useWorktreeForSession(sessionId);
  const deviceLinkDeviceId =
    session.deviceLinkDeviceId ?? getStickySessionDeviceId(sessionId) ?? null;
  const remoteHostId = session.remoteHostId ?? null;
  const isDeviceLinkSession = Boolean(deviceLinkDeviceId);
  const isSshSession = Boolean(remoteHostId) && !isDeviceLinkSession;
  const isLocalSession = !isDeviceLinkSession && !isSshSession;
  const workingDir = session.workingDir ?? null;
  const worktreePath = isLocalSession
    ? (worktreeMeta?.path ?? null)
    : (session.worktreePath ?? null);

  const [resolved, setResolved] = useState<{ sessionId: string } & ResolvedBranch>(() => ({
    sessionId,
    head: lastBranchBySession.get(sessionId)?.head ?? null,
    branchSource: lastBranchBySession.get(sessionId)?.branchSource ?? null,
  }));
  const current =
    resolved.sessionId === sessionId
      ? resolved
      : (lastBranchBySession.get(sessionId) ?? { head: null, branchSource: null });
  const { head, branchSource } = current;

  useEffect(() => {
    const publish = (next: ResolvedBranch) => {
      rememberBranch(sessionId, next);
      setResolved({ sessionId, ...next });
    };
    let cancelled = false;
    const watchedRef: { current: string | null } = { current: null };
    const pendingPush: { current: GitContextSnapshot | null } = { current: null };
    let resolveGen = 0;
    let watchAttempt = 0;
    let lastSource: GitContextDirSource = lastBranchBySession.get(sessionId)?.branchSource ?? null;

    const unsubscribe = isLocalSession
      ? window.electronAPI.gitContext.onChanged((snapshot) => {
          if (watchedRef.current === null) {
            pendingPush.current = snapshot;
            return;
          }
          if (snapshot.workdir === watchedRef.current) {
            publish({ head: snapshot.head, branchSource: lastSource });
          }
        })
      : () => undefined;

    const resolveAndWatch = async () => {
      const gen = ++resolveGen;
      try {
        const input = {
          sessionId,
          workingDir,
          worktreePath,
          ...(remoteHostId ? { remoteHostId } : {}),
        };
        const res = isDeviceLinkSession
          ? await invokeRemoteGitContext<SessionGitDirResult>(
              deviceLinkDeviceId as string,
              GET_FOR_SESSION_CHANNEL,
              [input],
            )
          : await window.electronAPI.gitContext.getForSession(input);
        if (cancelled || gen !== resolveGen) return;
        lastSource = res.source;
        publish({ head: res.head, branchSource: res.source });
        const next = res.workdir;
        if (!isLocalSession) return;
        if (next === watchedRef.current) return;
        const attempt = ++watchAttempt;
        const prev = watchedRef.current;
        watchedRef.current = next;
        if (next && pendingPush.current && pendingPush.current.workdir === next) {
          publish({ head: pendingPush.current.head, branchSource: lastSource });
        }
        pendingPush.current = null;
        if (prev) void window.electronAPI.gitContext.unwatch(prev).catch(() => undefined);
        if (next && !cancelled && gen === resolveGen) {
          try {
            await window.electronAPI.gitContext.watch(next);
          } catch (error) {
            if (!cancelled && watchAttempt === attempt) watchedRef.current = null;
            throw error;
          }
        }
      } catch (err) {
        if (extractRemoteOptionalReadMiss(err, GET_FOR_SESSION_CHANNEL, { allowMissingHandler: false })) {
          log.debug('git context resolve failed', 'channel unsupported by peer', GET_FOR_SESSION_CHANNEL);
        } else {
          log.warn('git context resolve failed', String(err));
        }
        if (!cancelled && gen === resolveGen) {
          lastSource = null;
          publish({ head: null, branchSource: null });
        }
      }
    };

    void resolveAndWatch();
    const onFocus = () => void resolveAndWatch();
    window.addEventListener('focus', onFocus);
    const interval = setInterval(() => void resolveAndWatch(), DIR_RERESOLVE_INTERVAL_MS);

    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('focus', onFocus);
      clearInterval(interval);
      if (watchedRef.current) {
        void window.electronAPI.gitContext.unwatch(watchedRef.current).catch(() => undefined);
      }
    };
  }, [
    sessionId,
    isLocalSession,
    isSshSession,
    isDeviceLinkSession,
    deviceLinkDeviceId,
    remoteHostId,
    workingDir,
    worktreePath,
  ]);

  const { registerPrConsumer } = usePrActions();
  const sharedPrRefs = usePrRefsForSession(sessionId);
  const { statuses: allStatuses } = usePrStatuses(sessionId);
  useEffect(
    () => registerPrConsumer(sessionId, deviceLinkDeviceId ?? undefined),
    [sessionId, deviceLinkDeviceId, registerPrConsumer],
  );

  const prRefs = sharedPrRefs;
  const prStatuses = useMemo(() => {
    const map = new Map<string, PrStatusResult>();
    for (const ref of prRefs.slice(0, MAX_STATUS_QUERIES)) {
      const key = prStatusKey(ref);
      const status = allStatuses.get(key);
      if (status) map.set(key, status);
    }
    return map;
  }, [prRefs, allStatuses]);

  return { head, branchSource, prRefs, prStatuses };
}
