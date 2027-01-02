import { useEffect, useId, useState } from 'react';

import type { GitHeadInfo } from '@/lib/gitContext.types';
import type { ProjectNode } from '../lib/projectGrouping';

type ProjectBranchTarget = Pick<
  ProjectNode,
  'scope' | 'workingDir' | 'remoteHostId' | 'deviceLinkDeviceId'
>;

interface ProjectBranchState {
  target: string;
  head: GitHeadInfo | null;
}

function projectBranchTargetKey(project: ProjectBranchTarget): string | null {
  const workingDir = project.workingDir;
  if (!workingDir) return null;
  if (project.deviceLinkDeviceId) return null;
  if (project.remoteHostId) return `ssh:${project.remoteHostId}:${workingDir}`;
  return `local:${workingDir}`;
}

export function resolveProjectBranchLabel(
  head: GitHeadInfo | null,
  detachedLabel: string,
): string | null {
  if (!head) return null;
  if (head.kind === 'branch') return head.branch;
  if (head.shortSha) return `${detachedLabel} ${head.shortSha}`;
  return detachedLabel;
}

export function useProjectGitBranch(project: ProjectBranchTarget): GitHeadInfo | null {
  const consumer = useId();
  const targetKey = projectBranchTargetKey(project);
  const workingDir = project.workingDir;
  const remoteHostId = project.remoteHostId;
  const [state, setState] = useState<ProjectBranchState | null>(null);

  useEffect(() => {
    if (targetKey === null || !workingDir) return;
    const gitContext = window.electronAPI?.gitContext;
    if (!gitContext) return;
    let cancelled = false;

    if (remoteHostId) {
      let revision = 0;
      let hostReady: boolean | undefined;
      const publishHead = (head: GitHeadInfo | null) => {
        if (cancelled) return;
        setState({ target: targetKey, head });
      };
      const readHead = async () => {
        const request = ++revision;
        const head = await gitContext
          .getForSshDraft({ remoteHostId, workingDir })
          .catch(() => null);
        if (cancelled || request !== revision) return;
        publishHead(head);
      };
      const unsubscribe = window.electronAPI?.remoteSsh?.onStatusChanged?.((host) => {
        if (host.config.id !== remoteHostId) return;
        const ready = host.status === 'ready';
        if (hostReady === ready) return;
        hostReady = ready;
        if (ready) {
          void readHead();
          return;
        }
        revision += 1;
        publishHead(null);
      });
      void readHead();
      return () => {
        cancelled = true;
        revision += 1;
        unsubscribe?.();
      };
    }

    let watched: string | null = null;
    const publishHead = (head: GitHeadInfo | null) => {
      if (cancelled) return;
      setState({ target: targetKey, head });
    };
    const unsubscribe = gitContext.onChanged((snapshot) => {
      if (cancelled || watched === null) return;
      if (snapshot.workdir !== watched) return;
      publishHead(snapshot.head);
    });
    const resolveAndWatch = async () => {
      const snapshot = await gitContext.get(workingDir).catch(() => null);
      if (cancelled || !snapshot) return;
      watched = snapshot.workdir;
      publishHead(snapshot.head);
      if (watched === null) return;
      await gitContext.watch(watched, consumer).catch(() => undefined);
    };
    void resolveAndWatch();
    return () => {
      cancelled = true;
      unsubscribe();
      const activeWorkdir = watched;
      if (activeWorkdir !== null) {
        void gitContext.unwatch(activeWorkdir, consumer).catch(() => undefined);
      }
    };
  }, [consumer, remoteHostId, targetKey, workingDir]);

  if (state === null || state.target !== targetKey) return null;
  return state.head;
}
