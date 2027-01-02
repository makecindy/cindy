import type { TaskMigrationView, TaskMoveOptions } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import { pluginEngineKeyFromProviderId, pluginEngineProviderId } from '../../../../shared/pluginEngines';
import { canHoldTasks, requestTaskMove, taskMoveErrorCode } from './taskMoveClient';
import { moveTaskNow } from './taskMoveDispatch';

export type TaskMoveTargetUnavailable =
  | 'offline'
  | 'asleep'
  | 'remoteControl'
  | 'upgrade'
  | 'model'
  | 'sourceUpgrade'
  | 'unreachable'
  | 'checking'
  | 'MIGRATION_PEER_REJECTED'
  | 'MIGRATION_NO_SPACE'
  | 'MIGRATION_RELAY_BLOCKED'
  | 'MIGRATION_HOST_NOT_READY';

function unavailableReason(error: unknown): TaskMoveTargetUnavailable {
  const code = taskMoveErrorCode(error);
  switch (code) {
    case 'MIGRATION_UNSUPPORTED':
      return 'upgrade';
    case 'MIGRATION_TARGET_UNREACHABLE':
      return 'offline';
    case 'MIGRATION_PEER_REJECTED':
    case 'MIGRATION_NO_SPACE':
    case 'MIGRATION_RELAY_BLOCKED':
    case 'MIGRATION_HOST_NOT_READY':
      return code;
    default:
      return 'unreachable';
  }
}

export interface TaskMoveTarget {
  device: DeviceLinkDeviceView;
  unavailable: TaskMoveTargetUnavailable | null;
  projects: string[];
  gitMove: boolean;
  hasEngine: boolean;
  anyModel: boolean;
}

const noCaps = { projects: [], gitMove: false, hasEngine: false, anyModel: false };

function offersEngine(session: Session, caps: TaskMigrationView): boolean {
  if (session.agentKind && !caps.agents?.includes(session.agentKind)) return false;
  const engine = pluginEngineKeyFromProviderId(session.providerId);
  return !engine || !!caps.acpProviders?.includes(pluginEngineProviderId(engine));
}

export function taskMoveModelBlock(
  candidate: TaskMoveTarget,
  source: TaskMigrationView['moveInfo'] | null,
  sourceIsHost: boolean,
  remoteAgent: boolean,
): TaskMoveTargetUnavailable | null {
  if (candidate.hasEngine && !remoteAgent) return null;
  if (!candidate.anyModel) return candidate.device.app === 'cindy-host' ? 'model' : 'upgrade';
  if (!source) return 'checking';
  if (source.anyModel) return null;
  return sourceIsHost ? 'model' : 'sourceUpgrade';
}

function candidateFor(device: DeviceLinkDeviceView): TaskMoveTarget {
  return {
    device,
    unavailable: !device.online
      ? 'offline'
      : !device.remoteControlEnabled || !device.controlEnabled
        ? 'remoteControl'
        : 'checking',
    ...noCaps,
  };
}

export async function checkTaskMoveTarget(session: Session, device: DeviceLinkDeviceView): Promise<TaskMoveTarget> {
  const listed = candidateFor(device);
  if (listed.unavailable !== 'checking') return listed;
  try {
    const caps = await window.electronAPI.deviceLink.taskMigration(
      device.isSelf ? null : device.deviceId,
      { action: 'caps' },
    );
    return {
      device,
      unavailable:
        caps.taskMove !== true || (session.orcaRole === 'lead' && caps.teamMigration !== true)
          ? 'upgrade'
          : null,
      projects: caps.projects ?? [],
      gitMove: caps.gitMove === true,
      hasEngine: offersEngine(session, caps),
      anyModel: caps.anyModel === true,
    };
  } catch (error) {
    return { ...listed, unavailable: unavailableReason(error) };
  }
}

export interface TaskMoveTargets {
  targets: TaskMoveTarget[];
  modelHost: string;
  sourceIsHost: boolean;
}

export async function listTaskMoveTargets(
  session: Session,
  current: () => boolean,
): Promise<TaskMoveTargets | null> {
  if (await isDeviceLinkDirectoryStopped())
    return current() ? { targets: [], modelHost: '', sourceIsHost: false } : null;
  if (!current()) return null;
  const [{ devices }, source] = await Promise.all([
    window.electronAPI.deviceLink.listDevices().catch((err: unknown) => {
      if (isDeviceLinkPermissionDeniedError(err)) {
        return { devices: [] as DeviceLinkDeviceView[] };
      }
      throw err;
    }),
    requestTaskMove(session, { action: 'caps' }),
  ]);
  if (!current()) return null;
  if (source.taskMove !== true) throw new Error('MIGRATION_SOURCE_UNSUPPORTED');
  const host = session.agentDeviceId ?? source.deviceId;
  return {
    targets: devices
      .filter((device) => device.deviceId !== source.deviceId && canHoldTasks(device))
      .map(candidateFor),
    modelHost: devices.find((device) => device.deviceId === host)?.name ?? '',
    sourceIsHost: devices.some(
      (device) => device.deviceId === source.deviceId && device.app === 'cindy-host',
    ),
  };
}

export async function startTaskMove(
  session: Session,
  targetDeviceId: string,
  targetProject: string | null,
  move: TaskMoveOptions,
  current: () => boolean,
): Promise<void> {
  await moveTaskNow(session.id, session.deviceLinkDeviceId, async () => {
    if (!current()) return;
    await requestTaskMove(session, {
      action: 'start',
      sessionId: session.id,
      targetDeviceId,
      targetProject,
      move,
    });
  });
}
