import { isCloudDeviceId } from '@cindy/device-link/cloud-device-id';

const MAX_HOST_DEVICE_ID_LENGTH = 128;

export function isHostDeviceId(deviceId: unknown): boolean {
  return typeof deviceId === 'string' && deviceId.length > 0 && deviceId.length <= MAX_HOST_DEVICE_ID_LENGTH
    && !/[\s\p{Cc}]/u.test(deviceId);
}

export type ExecutionTarget =
  | { kind: 'local' }
  | { kind: 'host'; deviceId: string }
  | { kind: 'cloud'; deviceId: string }
  | { kind: 'ssh'; remoteHostId: string }
  | { kind: 'shared'; shareId: string; workspaceId: string; workingDir: string; projectRoot?: string };

export function switchesSessionHost(target: ExecutionTarget): boolean {
  return target.kind === 'host' || target.kind === 'cloud';
}

function isUnpaddedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value === value.trim();
}

function isSharedDirectory(value: unknown): boolean {
  return isUnpaddedText(value, 4096) && !value.includes('\0');
}

type ExecutionSelection = {
  deviceLinkDeviceId?: string | null;
  remoteHostId?: string | null;
  sharedWorkspace?: {
    shareId: string;
    workspaceId?: string;
    workingDir: string;
    projectRoot?: string;
  } | null;
};

export function resolveExecutionTarget(
  { deviceLinkDeviceId: deviceId, remoteHostId, sharedWorkspace }: ExecutionSelection,
  readiness: 'ready' | 'preparing' | 'unavailable',
): { status: 'ready'; target: ExecutionTarget } | { status: 'conflict' | 'preparing' | 'unavailable' } {
  if ((deviceId != null && remoteHostId != null) || (sharedWorkspace != null && (deviceId != null || remoteHostId != null))) {
    return { status: 'conflict' };
  }
  if (readiness !== 'ready') return { status: readiness };
  if (deviceId != null) {
    if (!isHostDeviceId(deviceId)) return { status: 'unavailable' };
    const kind = isCloudDeviceId(deviceId) ? 'cloud' : 'host';
    return { status: 'ready', target: { kind, deviceId } };
  }
  if (remoteHostId != null) {
    if (!isUnpaddedText(remoteHostId, 256)) return { status: 'unavailable' };
    return { status: 'ready', target: { kind: 'ssh', remoteHostId } };
  }
  if (sharedWorkspace != null) {
    const { shareId, workspaceId, workingDir, projectRoot } = sharedWorkspace;
    if (typeof shareId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,127}$/.test(shareId)
      || !isSharedDirectory(workingDir) || (projectRoot !== undefined && !isSharedDirectory(projectRoot))) {
      return { status: 'unavailable' };
    }
    if (workspaceId === undefined) return { status: 'preparing' };
    if (typeof workspaceId !== 'string' || !/^[a-f0-9]{64}$/.test(workspaceId)) return { status: 'unavailable' };
    return {
      status: 'ready',
      target: { kind: 'shared', shareId, workspaceId, workingDir, ...(projectRoot ? { projectRoot } : {}) },
    };
  }
  return { status: 'ready', target: { kind: 'local' } };
}

export function executionCapabilities(description: unknown): { projectContext?: true } {
  if (description && typeof description === 'object' && Object.hasOwn(description, 'projectContext')
    && Reflect.get(description, 'projectContext') === true) return { projectContext: true };
  return {};
}
