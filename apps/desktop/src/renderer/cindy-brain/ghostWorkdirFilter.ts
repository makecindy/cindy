import { collapseWorktreeDirForGrouping } from '@cindy/maker-shared/worktree-paths';
import { useEffect, useState } from 'react';
import type { InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '../contexts/dataOwnerGeneration';

export function getWorkdirDisabledGhostIds(workdir: string | null | undefined): Set<string> {
  if (!workdir || workdir.trim().length === 0) return new Set();
  try {
    return new Set(window.electronAPI.ghosts.workdirPrefsSync(workdir).disabled);
  } catch {
    return new Set();
  }
}

export function filterGhostsForWorkdir(
  ghosts: InstalledGhost[],
  workdir: string | null | undefined,
): InstalledGhost[] {
  if (ghosts.length === 0) return ghosts;
  const disabled = getWorkdirDisabledGhostIds(workdir);
  if (disabled.size === 0) return ghosts;
  const filtered = ghosts.filter((g) => !disabled.has(installedGhostStoragePart(g)));
  return filtered.length === ghosts.length ? ghosts : filtered;
}

const NO_DISABLED_GHOSTS = new Set<string>();

export function useWorkdirDisabledGhostIds(
  workdir: string | null | undefined,
  ghosts: InstalledGhost[],
  enabled = true,
  project = false,
): Set<string> | null {
  const [snapshot, setSnapshot] = useState<{
    workdir: typeof workdir; project: boolean; ghosts: InstalledGhost[]; disabled: Set<string>;
  } | null>(null);
  useEffect(() => {
    if (!enabled || !workdir?.trim() || ghosts.length === 0) return;
    let current = true;
    let workdirKey: string | undefined;
    let revision = 0;
    const view = crypto.randomUUID();
    const refresh = () => {
      const owner = getDataOwnerGeneration();
      const requested = ++revision;
      void Promise.resolve().then(async () => {
        const api = window.electronAPI.ghosts;
        if (!project || !api.projectPrefs) return api.workdirPrefs(workdir);
        const result = await api.projectPrefs({ directory: workdir, view });
        return { disabled: result.disabled, workdirKey: undefined };
      }).then((policy) => {
        if (!current || requested !== revision || !isDataOwnerGenerationCurrent(owner)) return;
        workdirKey = policy.workdirKey;
        setSnapshot({ workdir, project, ghosts, disabled: new Set(policy.disabled) });
      }).catch(() => {
        if (current && requested === revision && isDataOwnerGenerationCurrent(owner)) setSnapshot(null);
      });
    };
    const unsubscribe = window.electronAPI.ghosts.onWorkdirPrefsChanged?.((policy, ownerStamp) => {
      if (!current || !isDataOwnerPushCurrent(ownerStamp)) return;
      if (workdirKey === undefined) { refresh(); return; }
      if (collapseWorktreeDirForGrouping(workdirKey) !== workdirKey) { refresh(); return; }
      if (workdirKey !== policy.workdirKey) return;
      revision++;
      setSnapshot({ workdir, project, ghosts, disabled: new Set(policy.disabled) });
    });
    refresh();
    return () => { current = false; unsubscribe?.(); };
  }, [workdir, ghosts, enabled, project]);
  if (!enabled || !workdir?.trim() || ghosts.length === 0) return NO_DISABLED_GHOSTS;
  return snapshot?.workdir === workdir && snapshot.project === project && snapshot.ghosts === ghosts ? snapshot.disabled : null;
}
