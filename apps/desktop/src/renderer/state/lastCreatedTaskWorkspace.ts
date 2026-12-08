import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir';

export interface TaskWorkspace {
  deviceId: string | null;
  deviceName: string | null;
  remoteHostId: string | null;
  workingDir: string | null;
}

export interface DeviceTaskWorkspace {
  remoteHostId: string | null;
  workingDir: string | null;
}

export interface PendingCreatedTaskWorkspaceToken {
  readonly id: number;
  readonly ownerId: string;
}

interface PendingCreatedTaskWorkspaceEntry {
  id: number;
  ownerId: string;
  workspace: TaskWorkspace;
}

let nextPendingWorkspaceId = 1;
const pendingCreatedWorkspaces: PendingCreatedTaskWorkspaceEntry[] = [];

function normalizeTaskWorkspace(workspace: TaskWorkspace): TaskWorkspace {
  const deviceId =
    typeof workspace.deviceId === 'string' && workspace.deviceId.trim().length > 0
      ? workspace.deviceId.trim()
      : null;
  const deviceName =
    deviceId !== null && typeof workspace.deviceName === 'string' && workspace.deviceName.trim().length > 0
      ? workspace.deviceName.trim()
      : null;
  const workingDir = normalizeWorkingDirForProjectSettings(workspace.workingDir);
  const remoteHostId =
    deviceId === null &&
    workingDir !== null &&
    typeof workspace.remoteHostId === 'string' &&
    workspace.remoteHostId.trim().length > 0
      ? workspace.remoteHostId.trim()
      : null;
  return { deviceId, deviceName, remoteHostId, workingDir };
}

export function beginPendingCreatedTaskWorkspace(
  ownerId: string | null,
  workspace: TaskWorkspace,
): PendingCreatedTaskWorkspaceToken | null {
  if (!ownerId) return null;
  const id = nextPendingWorkspaceId++;
  pendingCreatedWorkspaces.push({
    id,
    ownerId,
    workspace: normalizeTaskWorkspace(workspace),
  });
  return { id, ownerId };
}

export function endPendingCreatedTaskWorkspace(
  token: PendingCreatedTaskWorkspaceToken | null | undefined,
): void {
  if (!token) return;
  const index = pendingCreatedWorkspaces.findIndex((entry) => entry.id === token.id);
  if (index >= 0) pendingCreatedWorkspaces.splice(index, 1);
}

export function resetPendingCreatedTaskWorkspacesForTests(): void {
  pendingCreatedWorkspaces.length = 0;
}

function findLatestPendingWorkspace(ownerId: string): TaskWorkspace | null {
  for (let i = pendingCreatedWorkspaces.length - 1; i >= 0; i -= 1) {
    if (pendingCreatedWorkspaces[i].ownerId === ownerId) {
      return { ...pendingCreatedWorkspaces[i].workspace };
    }
  }
  return null;
}

function findLatestPendingDeviceWorkspace(
  ownerId: string,
  deviceId: string | null,
): DeviceTaskWorkspace | null {
  const normalizedTarget = deviceId ? deviceId.trim() : null;
  for (let i = pendingCreatedWorkspaces.length - 1; i >= 0; i -= 1) {
    const entry = pendingCreatedWorkspaces[i];
    if (entry.ownerId === ownerId && entry.workspace.deviceId === normalizedTarget) {
      return {
        remoteHostId: entry.workspace.remoteHostId,
        workingDir: entry.workspace.workingDir,
      };
    }
  }
  return null;
}

function storageKey(ownerId: string): string {
  return 'cindy:lastCreatedTaskWorkspace:v1:' + encodeURIComponent(ownerId);
}

function deviceWorkspacesStorageKey(ownerId: string): string {
  return 'cindy:lastDeviceTaskWorkspace:v1:' + encodeURIComponent(ownerId);
}

function deviceKey(deviceId: string | null): string | null {
  if (deviceId === null) return 'local';
  const trimmed = deviceId.trim();
  return trimmed.length > 0 ? `device:${trimmed}` : null;
}

function nullableString(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.trim().length > 0);
}

function readDeviceWorkspaceMap(ownerId: string): Record<string, DeviceTaskWorkspace> {
  try {
    const raw = localStorage.getItem(deviceWorkspacesStorageKey(ownerId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, DeviceTaskWorkspace> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const isLocal = key === 'local';
      if (!isLocal && !key.startsWith('device:')) continue;
      if (!nullableString(record.remoteHostId) || !nullableString(record.workingDir)) continue;
      const workingDir = normalizeWorkingDirForProjectSettings(record.workingDir);
      const remoteHostId = isLocal && workingDir !== null ? record.remoteHostId : null;
      if (record.remoteHostId && (!isLocal || !workingDir)) continue;
      out[key] = { remoteHostId, workingDir };
    }
    return out;
  } catch {
    return {};
  }
}

function readPersistedCreatedTaskWorkspace(ownerId: string): TaskWorkspace | null {
  try {
    const raw = localStorage.getItem(storageKey(ownerId));
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (
      !value ||
      !nullableString(value.deviceId) ||
      !nullableString(value.deviceName) ||
      !nullableString(value.remoteHostId) ||
      !nullableString(value.workingDir) ||
      (!value.deviceId && value.deviceName) ||
      (value.remoteHostId && (value.deviceId || !value.workingDir))
    ) return null;
    const { deviceId, deviceName, remoteHostId, workingDir } = value;
    return { deviceId, deviceName, remoteHostId, workingDir };
  } catch {
    return null;
  }
}

export function getLastCreatedTaskWorkspace(ownerId: string | null): TaskWorkspace | null {
  return ownerId
    ? findLatestPendingWorkspace(ownerId) ?? readPersistedCreatedTaskWorkspace(ownerId)
    : null;
}

export function rememberDeviceTaskWorkspace(
  ownerId: string | null,
  deviceId: string | null,
  selection: DeviceTaskWorkspace,
): void {
  if (!ownerId) return;
  const key = deviceKey(deviceId);
  if (!key) return;
  const workingDir = normalizeWorkingDirForProjectSettings(selection.workingDir);
  const remoteHostId =
    deviceId === null &&
    workingDir !== null &&
    typeof selection.remoteHostId === 'string' &&
    selection.remoteHostId.trim().length > 0
      ? selection.remoteHostId.trim()
      : null;
  try {
    const map = readDeviceWorkspaceMap(ownerId);
    map[key] = { remoteHostId, workingDir };
    localStorage.setItem(deviceWorkspacesStorageKey(ownerId), JSON.stringify(map));
  } catch {
  }
}

export function getLastDeviceTaskWorkspace(
  ownerId: string | null,
  deviceId: string | null,
): DeviceTaskWorkspace | null {
  if (!ownerId) return null;
  const pending = findLatestPendingDeviceWorkspace(ownerId, deviceId);
  if (pending) return pending;
  const key = deviceKey(deviceId);
  if (!key) return null;
  const remembered = readDeviceWorkspaceMap(ownerId)[key];
  if (remembered) return remembered;
  const lastCreated = getLastCreatedTaskWorkspace(ownerId);
  if (lastCreated && lastCreated.deviceId === (deviceId ? deviceId.trim() : null)) {
    return {
      remoteHostId: lastCreated.remoteHostId,
      workingDir: lastCreated.workingDir,
    };
  }
  return null;
}

export function resolveDeviceSwitchWorkspace(
  ownerId: string | null,
  deviceId: string | null,
  fallbackLocalDefaultDir?: string | null,
): { workingDir: string | null; remoteHostId: string | null; explicitNoProject: boolean } {
  const remembered = getLastDeviceTaskWorkspace(ownerId, deviceId);
  if (remembered) {
    return {
      workingDir: remembered.workingDir,
      remoteHostId: remembered.remoteHostId,
      explicitNoProject: remembered.workingDir === null,
    };
  }
  if (deviceId === null && fallbackLocalDefaultDir) {
    const normalized = normalizeWorkingDirForProjectSettings(fallbackLocalDefaultDir);
    if (normalized) {
      return {
        workingDir: normalized,
        remoteHostId: null,
        explicitNoProject: false,
      };
    }
  }
  return {
    workingDir: null,
    remoteHostId: null,
    explicitNoProject: true,
  };
}

function writeCreatedTaskWorkspace(ownerId: string, workspace: TaskWorkspace): void {
  try {
    localStorage.setItem(storageKey(ownerId), JSON.stringify(workspace));
  } catch {
  }
}

export function rememberCreatedTaskWorkspace(ownerId: string | null, workspace: TaskWorkspace): void {
  if (!ownerId) return;
  const { deviceId, deviceName, remoteHostId, workingDir } = workspace;
  const normalizedDir = normalizeWorkingDirForProjectSettings(workingDir);
  writeCreatedTaskWorkspace(ownerId, {
    deviceId, deviceName, remoteHostId, workingDir: normalizedDir,
  });
  rememberDeviceTaskWorkspace(ownerId, deviceId, {
    remoteHostId,
    workingDir: normalizedDir,
  });
}

export function clearMatchingLocalTaskWorkspaces(
  ownerId: string,
  matches: (workingDir: string | null) => boolean,
): void {
  const noFolder = { remoteHostId: null, workingDir: null };
  const local = readDeviceWorkspaceMap(ownerId).local;
  if (local && local.remoteHostId === null && matches(local.workingDir)) {
    rememberDeviceTaskWorkspace(ownerId, null, noFolder);
  }

  const persisted = readPersistedCreatedTaskWorkspace(ownerId);
  if (persisted && persisted.deviceId === null && persisted.remoteHostId === null && matches(persisted.workingDir)) {
    writeCreatedTaskWorkspace(ownerId, { deviceId: null, deviceName: null, ...noFolder });
  }

  for (const entry of pendingCreatedWorkspaces) {
    const { deviceId, remoteHostId, workingDir } = entry.workspace;
    if (entry.ownerId === ownerId && deviceId === null && remoteHostId === null && matches(workingDir)) {
      entry.workspace = { deviceId: null, deviceName: null, ...noFolder };
    }
  }
}
