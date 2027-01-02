import { useEffect, useState } from 'react';

import { groupingWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';

import {
  useObservedWorktreeForSession,
  useRefreshObservedWorktree,
  useReportWorktreeLiveness,
  useWorktreeForSession,
} from '@/contexts/WorktreeContext';
import { onRepositoryTrusted } from '@/lib/repositoryTrust';
import type { Session } from '@/lib/ccAgent.types';
import type { GitContextDirSource } from '@/lib/gitContext.types';
import type { DetectCwdResp, WorktreeMeta } from '@/lib/worktree.types';

export interface SessionWorktreeInfo {
  path: string;
  name: string;
  branch: string | null;
  source: 'managed' | 'observed';
  canReveal: boolean;
}

const DETECT_CWD_CHANNEL = 'worktree:detect-cwd';

export function resolveManagedWorktree(
  official: Pick<WorktreeMeta, 'path' | 'name' | 'branch'> | null,
): SessionWorktreeInfo | null {
  if (!official?.path) return null;
  return {
    path: official.path,
    name: official.name || pathBasename(official.path),
    branch: official.branch ?? null,
    source: 'managed',
    canReveal: true,
  };
}

export function observedWorktreeFromTelemetry(opts: {
  source: GitContextDirSource;
  workdir: string | null;
  branch: string | null;
  isInsideWorktree: boolean;
}): SessionWorktreeInfo | null {
  if (opts.source !== 'telemetry' || !opts.workdir || !opts.isInsideWorktree) return null;
  return {
    path: opts.workdir,
    name: pathBasename(opts.workdir),
    branch: opts.branch,
    source: 'observed',
    canReveal: false,
  };
}

export function selectDisplayedWorktree(opts: {
  enabled: boolean;
  managed: SessionWorktreeInfo | null;
  officialStillLive: boolean;
  observed: SessionWorktreeInfo | null;
}): SessionWorktreeInfo | null {
  if (!opts.enabled) return null;
  if (opts.managed && opts.officialStillLive) return opts.managed;
  return opts.observed;
}

export function pathBasename(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function formatWorktreeChipText(info: SessionWorktreeInfo): string {
  const base = groupingWorktreeBaseRepo(info.path);
  if (base) return `${pathBasename(base)} (${info.name})`;
  return info.name;
}

export function composerWorkingDirPath(opts: {
  workingDir: string | null | undefined;
  liveWorktree: SessionWorktreeInfo | null;
  isRemote: boolean;
}): string | null {
  if (opts.isRemote) return opts.workingDir ?? null;
  return opts.liveWorktree?.path ?? opts.workingDir ?? null;
}

export function useTaskInfoWorktree(
  session: Pick<
    Session,
    'id' | 'workingDir' | 'worktreePath' | 'deviceLinkDeviceId' | 'remoteHostId'
  >,
  enabled: boolean,
  opts?: { observeTelemetry?: boolean },
): SessionWorktreeInfo | null {
  const observeTelemetry = Boolean(opts?.observeTelemetry);
  const liveOfficial = useWorktreeForSession(session.id);
  const official = useWorktreeForSession(session.id, { includeInvalid: observeTelemetry });
  const reportLiveness = useReportWorktreeLiveness();
  const managed = resolveManagedWorktree(official);
  const observedMeta = useObservedWorktreeForSession(session.id);
  const observed = observedWorktreeFromTelemetry({
    source: 'telemetry',
    workdir: observedMeta?.workdir ?? null,
    branch: observedMeta?.branch ?? null,
    isInsideWorktree: observedMeta !== null,
  });
  const refreshObserved = useRefreshObservedWorktree();
  const initialOfficialStillLive = !observeTelemetry || liveOfficial !== null;
  const [liveness, setLiveness] = useState({
    sessionId: session.id,
    official,
    live: initialOfficialStillLive,
  });
  const matchesSnapshot = liveness.sessionId === session.id && liveness.official === official;
  if (!matchesSnapshot) {
    setLiveness({ sessionId: session.id, official, live: initialOfficialStillLive });
  }
  const displayedOfficialStillLive = matchesSnapshot ? liveness.live : initialOfficialStillLive;
  const officialPath = official?.path ?? null;
  const deviceId = session.deviceLinkDeviceId ?? null;
  const isRemote = Boolean(deviceId || session.remoteHostId);

  useEffect(() => {
    if (!enabled || isRemote || !observeTelemetry) {
      return;
    }
    let cancelled = false;
    let generation = 0;
    let inflight: Promise<void> | null = null;
    let queued = false;
    const refreshOnce = async () => {
      const gen = ++generation;
      if (officialPath) {
        const live = await probeIsInsideWorktree(officialPath, deviceId);
        if (cancelled || gen !== generation) return;
        if (live === null) return;
        setLiveness({ sessionId: session.id, official, live });
        if (official) reportLiveness(official, live);
        if (live) {
          return;
        }
      } else if (gen === generation) {
        setLiveness({ sessionId: session.id, official, live: false });
      }
      await refreshObserved(session.id);
    };
    const refresh = () => {
      if (inflight) {
        queued = true;
        return inflight;
      }
      inflight = refreshOnce().finally(() => {
        inflight = null;
        if (cancelled) return;
        if (queued) {
          queued = false;
          void refresh();
        }
      });
      return inflight;
    };
    void refresh();
    const unsubscribe = window.electronAPI.onWorktreeChanged?.(({ sessionId }) => {
      if (sessionId === session.id) void refresh();
    });
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    const unsubscribeTrust = onRepositoryTrusted(onFocus);
    return () => {
      cancelled = true;
      unsubscribe?.();
      unsubscribeTrust();
      window.removeEventListener('focus', onFocus);
    };
  }, [
    enabled,
    official,
    officialPath,
    deviceId,
    isRemote,
    observeTelemetry,
    session.id,
    reportLiveness,
    refreshObserved,
  ]);

  if (isRemote) return null;
  if (!observeTelemetry) {
    return selectDisplayedWorktree({
      enabled,
      managed,
      officialStillLive: true,
      observed,
    });
  }
  return selectDisplayedWorktree({
    enabled,
    managed,
    officialStillLive: displayedOfficialStillLive,
    observed,
  });
}

async function probeIsInsideWorktree(
  cwd: string,
  deviceId: string | null,
): Promise<boolean | null> {
  try {
    const detect: DetectCwdResp = deviceId
      ? ((await window.electronAPI.deviceLink.invoke(deviceId, DETECT_CWD_CHANNEL, [
          { cwd },
        ])) as DetectCwdResp)
      : await window.electronAPI.worktreeDetectCwd({ cwd });
    return Boolean(detect?.isInsideWorktree);
  } catch {
    return null;
  }
}
