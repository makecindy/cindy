import { extractDisplayName } from '@/features/cc-agent/lib/projectGrouping';
import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { readDeviceLinkRecentWorkdirs, type RecentWorkdirRow } from '@/features/device-link/remoteRecentWorkdirs';
import type { Session } from '@/lib/ccAgent.types';

export interface ExistingRemoteProject {
  path: string;
  name: string;
  exists?: boolean;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function toProjects(paths: readonly string[]): ExistingRemoteProject[] {
  const posixAll = paths.map(toPosix);
  return paths.map((path, idx) => {
    const { name } = extractDisplayName(posixAll[idx], posixAll);
    return { path, name };
  });
}

interface RecentProjectsSnapshot {
  epoch: number;
  rows?: ExistingRemoteProject[];
  revision: number;
}
const snapshots = new WeakMap<ReturnType<typeof getDataOwnerGeneration>, Map<string, RecentProjectsSnapshot>>();

export function recentProjectsSnapshot(deviceId: string): RecentProjectsSnapshot {
  const owner = getDataOwnerGeneration();
  let devices = snapshots.get(owner);
  if (!devices) {
    devices = new Map();
    snapshots.set(owner, devices);
  }
  const epoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  let entry = devices.get(deviceId);
  if (!entry || entry.epoch !== epoch) {
    const seeded = remoteProjectsStore.getRecentWorkdirs().get(deviceId);
    entry = {
      epoch,
      revision: 0,
      ...(seeded ? { rows: recentWorkdirsToProjects(seeded) } : {}),
    };
    devices.set(deviceId, entry);
  } else if (!entry.rows && entry.revision === 0) {
    const seeded = remoteProjectsStore.getRecentWorkdirs().get(deviceId);
    if (seeded) entry.rows = recentWorkdirsToProjects(seeded);
  }
  return entry;
}

export function recentWorkdirsToProjects(
  rows: readonly RecentWorkdirRow[],
): ExistingRemoteProject[] {
  return toProjects(rows.map((r) => r.path)).map((project, index) => ({
    ...project,
    ...(rows[index].exists === undefined ? {} : { exists: rows[index].exists }),
  }));
}

export function sshExistingProjects(
  sessions: readonly Session[],
  hostId: string,
): ExistingRemoteProject[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const s of sessions) {
    if (s.remoteHostId !== hostId) continue;
    if (s.workspaceKind !== 'project') continue;
    const dir = s.workingDir?.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return toProjects(dirs);
}

export async function loadDeviceLinkExistingProjects(
  deviceId: string,
): Promise<ExistingRemoteProject[]> {
  const snapshot = recentProjectsSnapshot(deviceId);
  const revision = ++snapshot.revision;
  try {
    const rows = await readDeviceLinkRecentWorkdirs(deviceId);
    const projects = recentWorkdirsToProjects(rows);
    if (revision === snapshot.revision) snapshot.rows = projects;
    return projects;
  } catch (error) {
    if (revision === snapshot.revision && !isTransientRemoteError(error) && !isDeviceUnresponsiveRemoteError(error)) {
      snapshot.rows = undefined;
    }
    throw error;
  }
}

export async function removeDeviceLinkExistingProject(
  deviceId: string,
  path: string,
): Promise<void> {
  const snapshot = recentProjectsSnapshot(deviceId);
  await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:recent-workdirs:remove', [
    { path },
  ]);
  snapshot.revision++;
  snapshot.rows = snapshot.rows?.filter(row => row.path !== path);
}
