import { readWorkerProjectContextCore, normalizedProjectPath, type ProjectLead, type WorkerProjectContextDependencies } from './orcaWorkerProjectContextCore.js';
import { getNewMakerWorktreeBranchPreference } from '../maker-host/newMakerWorktreeBranchPreferenceCache';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file';
import { createLogger } from '../logger';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { listRecentWorkdirs } from '../localDb/ipc/recentWorkdirs';
import {
  resolveSessionGitDirLive,
  resolveWorkerInheritedDirectory,
  type WorkerProjectProbe,
} from '../git-context/sessionDirResolver';
import {
  type WorkerProjectContext,
  type WorkerWorktreeSourceSelection,
} from '../../shared/orca-worker-project';

import {
  probeWorkerProject, resolveWorkerWorktreeSourceSelection as resolveWorktreeSourceCore,
} from './orcaWorkerWorktreeCore.js';
export { probeWorkerProject, getWorkerOwnedWorktree, createWorkerWorktree } from './orcaWorkerWorktreeCore.js';

const log = createLogger('orca-worker-project');
const recents = createOverrideSettingsFile<{ byOwner: Record<string, string[]> }>({
  filePath: () => path.join(app.getPath('userData'), 'orca-worker-projects.json'),
  defaults: { byOwner: {} },
  normalize: (raw) => {
    const values = (raw as { byOwner?: Record<string, unknown> } | null)?.byOwner ?? {};
    return {
      byOwner: Object.fromEntries(
        Object.entries(values).map(([owner, dirs]) => [
          owner,
          Array.isArray(dirs)
            ? [
                ...new Set(
                  dirs.filter(
                    (dir): dir is string => typeof dir === 'string' && path.isAbsolute(dir),
                  ),
                ),
              ].slice(0, 10)
            : [],
        ]),
      ),
    };
  },
  log,
  label: 'worker project history',
  logLoadedValue: false,
});

export async function rememberWorkerProject(directory: string, owner: string, assertWritable?: () => void): Promise<void> {
  await recents.updateAtomic(({ value }) => {
    const seen = new Set<string>();
    return {
      byOwner: {
        ...value.byOwner,
        [owner]: [directory, ...(value.byOwner[owner] ?? [])]
          .filter((value) => {
            const key = normalizedProjectPath(value);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .slice(0, 10),
      },
    };
  }, { assertWritable });
}

const contextDependencies: WorkerProjectContextDependencies = {
  realpath: (directory) => fs.realpath(directory),
  inherit: (lead) =>
    resolveWorkerInheritedDirectory(lead, {
      infer: resolveSessionGitDirLive,
      probe: probeWorkerProject,
    }),
  recentDirectories: async (globalLimit) => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new Error('DbClient not ready');
    recents.invalidateIfChanged();
    const recent = await listRecentWorkdirs(snapshot.client);
    return [...(recents.read().byOwner[snapshot.userId] ?? []), ...(globalLimit === undefined ? recent : recent.slice(0, globalLimit)).map((row) => row.path)];
  },
  isDirectory: async (directory) => {
    try {
      return (await fs.stat(directory)).isDirectory();
    } catch {
      return false;
    }
  },
};

export function readWorkerProjectContext(
  lead: ProjectLead,
  deps: WorkerProjectContextDependencies = contextDependencies,
  remote = false,
): Promise<WorkerProjectContext> {
  return readWorkerProjectContextCore(lead, deps, remote);
}

export function resolveWorkerWorktreeSourceSelection(
  directory: string,
  sourceBranch?: string,
  probe: (directory: string) => Promise<WorkerProjectProbe> = probeWorkerProject,
  leadDirectory?: string | null,
  readPreference = getNewMakerWorktreeBranchPreference,
): Promise<WorkerWorktreeSourceSelection> {
  return resolveWorktreeSourceCore(directory, sourceBranch, probe, leadDirectory, readPreference);
}

export async function resolveWorkerWorktreeSource(
  directory: string,
  sourceBranch?: string,
  probe: (directory: string) => Promise<WorkerProjectProbe> = probeWorkerProject,
): Promise<string> {
  return (await resolveWorkerWorktreeSourceSelection(directory, sourceBranch, probe)).sourceBranch;
}
