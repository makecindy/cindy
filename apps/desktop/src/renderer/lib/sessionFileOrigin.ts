import type { RemoteMediaOrigin } from '../../shared/remoteMediaUrl';

export type SessionFileOrigin =
  | { kind: 'local' }
  | {
      kind: 'device';
      deviceId: string;
      ssh?: { sessionId: string; remoteHostId: string };
    }
  | { kind: 'ssh'; remoteHostId: string };

export const LOCAL_FILE_ORIGIN: SessionFileOrigin = Object.freeze({ kind: 'local' });

export function isRemoteFileOrigin(
  origin: SessionFileOrigin,
): origin is Exclude<SessionFileOrigin, { kind: 'local' }> {
  return origin.kind !== 'local';
}

export function originDeviceId(origin: SessionFileOrigin): string | undefined {
  return origin.kind === 'device' ? origin.deviceId : undefined;
}

export function toRemoteMediaOrigin(
  origin: SessionFileOrigin,
  workingDir: string,
): RemoteMediaOrigin | undefined {
  if (origin.kind === 'device') {
    if (origin.ssh && workingDir) {
      return {
        kind: 'device',
        deviceId: origin.deviceId,
        ssh: { ...origin.ssh, workdir: workingDir },
      };
    }
    return { kind: 'device', deviceId: origin.deviceId };
  }
  if (origin.kind === 'ssh' && workingDir) {
    return { kind: 'ssh', remoteHostId: origin.remoteHostId, workdir: workingDir };
  }
  return undefined;
}

export function resolveSessionFileOrigin(
  deviceId: string | undefined,
  remoteHostId: string | null | undefined,
  sessionId?: string,
): SessionFileOrigin {
  if (deviceId) {
    return remoteHostId && sessionId
      ? { kind: 'device', deviceId, ssh: { sessionId, remoteHostId } }
      : { kind: 'device', deviceId };
  }
  if (remoteHostId) return { kind: 'ssh', remoteHostId };
  return LOCAL_FILE_ORIGIN;
}
