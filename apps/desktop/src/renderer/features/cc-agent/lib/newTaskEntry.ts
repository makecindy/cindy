import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getLastCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { getDraft } from '@/state/newMakerDraft';
import { newMakerDraftKeyForDevice } from '../newMakerDraftKeys';
import { makeGenericNewMakerRouteState, withCurrentTaskModelInheritance } from './genericNewMakerRouteState';
import {
  makeEntryNewMakerRouteState,
  makeExplicitDialogueWorkspaceRouteState,
  makeProjectNewMakerRouteState,
  readNewMakerDialogueTargetRequest,
  type NewMakerRouteState,
} from './newMakerRouteState';

export const NEW_TASK_ROUTE = '/cc-agent/new' as const;

export type NewTaskNavigate = (
  to: string,
  options?: { replace?: boolean; state?: unknown },
) => void;

export interface ContextualDialogueTargetOptions {
  deviceId?: string | null;
  deviceName?: string | null;
  preserveWorkspaceIfSameDevice?: boolean;
  ownerId?: string | null;
}

export interface ResolvedContextualDialogueTarget {
  deviceId: string | null;
  deviceName: string | null;
  draftKey: string;
  routeState: NewMakerRouteState;
}

export function resolveRemoteDeviceDisplayName(
  deviceId: string,
  preferredName?: string | null,
): string {
  const fromCatalog = remoteProjectsStore
    .getDeviceList()
    .find((device) => device.deviceId === deviceId)
    ?.deviceName?.trim();
  if (fromCatalog) return fromCatalog;
  const fromPreferred = typeof preferredName === 'string' ? preferredName.trim() : '';
  return fromPreferred || deviceId;
}

export function resolveContextualDialogueTarget(
  options: ContextualDialogueTargetOptions = {},
): ResolvedContextualDialogueTarget {
  const ownerId =
    options.ownerId !== undefined ? options.ownerId : getDataOwnerGeneration().dataOwnerId;
  let deviceId: string | null = null;
  let deviceName: string | null = null;

  if (typeof options.deviceId === 'string' && options.deviceId.trim().length > 0) {
    deviceId = options.deviceId.trim();
    deviceName = resolveRemoteDeviceDisplayName(deviceId, options.deviceName);
  } else if (options.deviceId === null) {
    deviceId = null;
    deviceName = null;
  } else {
    const lastCreated = getLastCreatedTaskWorkspace(ownerId);
    if (lastCreated?.deviceId) {
      deviceId = lastCreated.deviceId;
      deviceName = resolveRemoteDeviceDisplayName(lastCreated.deviceId, lastCreated.deviceName);
    }
  }

  return {
    deviceId,
    deviceName,
    draftKey: newMakerDraftKeyForDevice(deviceId),
    routeState: makeExplicitDialogueWorkspaceRouteState({
      deviceId,
      deviceName,
      preserveWorkspaceIfSameDevice: options.preserveWorkspaceIfSameDevice,
      rememberDeviceWorkspace: false,
    }),
  };
}

export function resolveLocalDialogueTarget(
  options: { preserveWorkspaceIfSameDevice?: boolean } = {},
): ResolvedContextualDialogueTarget {
  return resolveContextualDialogueTarget({
    deviceId: null,
    deviceName: null,
    preserveWorkspaceIfSameDevice: options.preserveWorkspaceIfSameDevice,
  });
}

export function resolveGenericNewTaskNavigation(
  pathname: string,
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): { routeState: NewMakerRouteState; deviceId: string | null; draftKey: string } {
  const routeState = makeGenericNewMakerRouteState(pathname, ownerId);
  let deviceId: string | null;
  if (routeState.restoreLastCreatedWorkspace) {
    deviceId = getLastCreatedTaskWorkspace(ownerId)?.deviceId ?? null;
  } else {
    const request = readNewMakerDialogueTargetRequest(routeState);
    deviceId = request ? request.deviceId : (getDraft().deviceLinkDeviceId ?? null);
  }
  return {
    routeState,
    deviceId,
    draftKey: newMakerDraftKeyForDevice(deviceId),
  };
}

export function openNewTaskGeneric(
  navigate: NewTaskNavigate,
  pathname: string,
  options: { replace?: boolean; ownerId?: string | null } = {},
): void {
  const state = makeGenericNewMakerRouteState(pathname, options.ownerId);
  navigate(NEW_TASK_ROUTE, {
    ...(options.replace ? { replace: true } : {}),
    state,
  });
}

export function openNewTaskEntry(
  navigate: NewTaskNavigate,
  options: { replace?: boolean; ownerId?: string | null } = {},
): void {
  const state = makeEntryNewMakerRouteState(options.ownerId);
  navigate(NEW_TASK_ROUTE, {
    ...(options.replace ? { replace: true } : {}),
    state,
  });
}

export function openNewTaskInProject(
  navigate: NewTaskNavigate,
  target: {
    deviceId?: string | null;
    deviceName?: string | null;
    remoteHostId?: string | null;
    workingDir: string;
    rememberDeviceWorkspace?: boolean;
  },
  sourcePathname?: string,
): void {
  const trimmedDeviceId =
    typeof target.deviceId === 'string' && target.deviceId.trim().length > 0
      ? target.deviceId.trim()
      : null;
  const resolvedDeviceName = trimmedDeviceId
    ? resolveRemoteDeviceDisplayName(trimmedDeviceId, target.deviceName)
    : null;
  const state = makeProjectNewMakerRouteState({
    deviceId: trimmedDeviceId,
    deviceName: resolvedDeviceName,
    remoteHostId: trimmedDeviceId ? null : target.remoteHostId,
    workingDir: target.workingDir,
    rememberDeviceWorkspace: target.rememberDeviceWorkspace,
  });
  navigate(NEW_TASK_ROUTE, {
    state: sourcePathname ? withCurrentTaskModelInheritance(state, sourcePathname) : state,
  });
}

export function openNewTaskLocalDialogue(
  navigate: NewTaskNavigate,
  options: { preserveWorkspaceIfSameDevice?: boolean } = {},
): ResolvedContextualDialogueTarget {
  const resolved = resolveLocalDialogueTarget(options);
  navigate(NEW_TASK_ROUTE, { state: resolved.routeState });
  return resolved;
}
