import { isCloudDeviceId } from '@cindy/device-link/cloud-device-id';

const MAX_HOST_DEVICE_ID_LENGTH = 128;

export function isHostDeviceId(deviceId: unknown): boolean {
  return typeof deviceId === 'string' && deviceId.length <= MAX_HOST_DEVICE_ID_LENGTH && deviceId.trim().length > 0;
}

export type ExecutionTarget =
  | { kind: 'local' }
  | { kind: 'host'; deviceId: string }
  | { kind: 'cloud'; deviceId: string }
  | { kind: 'ssh'; remoteHostId: string }
  | { kind: 'shared'; shareId: string; workspaceId: string; workingDir: string; projectRoot?: string };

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
    if (!remoteHostId.trim()) return { status: 'unavailable' };
    return { status: 'ready', target: { kind: 'ssh', remoteHostId } };
  }
  if (sharedWorkspace != null) {
    const { shareId, workspaceId, workingDir, projectRoot } = sharedWorkspace;
    if (!shareId.trim() || !workingDir.trim() || (projectRoot != null && !projectRoot.trim())) {
      return { status: 'unavailable' };
    }
    if (workspaceId === undefined) return { status: 'preparing' };
    if (!workspaceId.trim()) return { status: 'unavailable' };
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
