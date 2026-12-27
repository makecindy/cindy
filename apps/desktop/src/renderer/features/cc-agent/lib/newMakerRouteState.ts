import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getLastCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import type { DialogueDeviceTarget } from './dialogueCreateTarget';

export interface NewMakerDialogueTargetRequest {
  requestId: string;
  deviceId: string | null;
  deviceName: string | null;
  preserveWorkspaceIfSameDevice?: boolean;
  keepSelectedModel?: boolean;
  workingDir?: string | null;
  explicitNoProject?: boolean;
}

export interface NewMakerWorkspaceTargetRequest {
  requestId: string;
  deviceId: string | null;
  deviceName: string | null;
  remoteHostId?: string | null;
  workingDir: string | null;
  explicitNoProject: boolean;
  preserveWorkspaceIfSameDevice?: boolean;
  rememberDeviceWorkspace?: boolean;
}

export interface NewMakerFolderPickerRequest {
  requestId: string;
}

export interface NewMakerModelInheritanceRequest {
  requestId: string;
  vendor: 'cc' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
  agentDeviceId: string | null;
  taskDeviceId: string | null;
  remoteHostId: string | null;
}

export interface NewMakerRouteState {
  workspacePrompt: 'generic' | 'dialogue' | 'project';
  dialogueTargetRequest?: NewMakerDialogueTargetRequest;
  workspaceTargetRequest?: NewMakerWorkspaceTargetRequest;
  restoreLastCreatedWorkspace?: true;
  folderPickerRequest?: NewMakerFolderPickerRequest;
  modelInheritanceRequest?: NewMakerModelInheritanceRequest;
}

export function shouldPrefillDefaultNewTaskWorkingDir(
  state: unknown,
  draft: {
    workingDir: string | null;
    explicitNoProject?: boolean;
    remoteHostId?: string | null;
    deviceLinkDeviceId?: string | null;
  },
): boolean {
  if (
    !state ||
    typeof state !== 'object' ||
    (state as NewMakerRouteState).workspacePrompt !== 'generic'
  ) {
    return false;
  }
  if (readNewMakerWorkspaceTargetRequest(state)) {
    return false;
  }
  const request = readNewMakerDialogueTargetRequest(state);
  return (
    (!request || request.deviceId === null) &&
    !draft.workingDir &&
    !draft.explicitNoProject &&
    !draft.remoteHostId &&
    !draft.deviceLinkDeviceId
  );
}

let dialogueTargetRequestSequence = 0;
let workspaceTargetRequestSequence = 0;
let folderPickerRequestSequence = 0;

export function isSameNewMakerDevice(
  deviceId: string | null,
  draft: { deviceLinkDeviceId?: string | null; remoteHostId?: string | null },
  remoteHostId: string | null = null,
): boolean {
  return (draft.remoteHostId ?? null) === remoteHostId && deviceId === (draft.deviceLinkDeviceId ?? null);
}

export function makeDialogueNewMakerRouteState(
  target: DialogueDeviceTarget | null,
): NewMakerRouteState & { dialogueTargetRequest: NewMakerDialogueTargetRequest } {
  dialogueTargetRequestSequence += 1;
  return {
    workspacePrompt: 'dialogue',
    dialogueTargetRequest: {
      requestId: `${Date.now()}-${dialogueTargetRequestSequence}`,
      deviceId: target?.deviceId ?? null,
      deviceName: target?.deviceName ?? null,
    },
  };
}

export function makeEntryNewMakerRouteState(
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): NewMakerRouteState {
  if (getLastCreatedTaskWorkspace(ownerId)) {
    return { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true };
  }
  return { workspacePrompt: 'generic' };
}

function nullableNonEmptyString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readNewMakerModelInheritanceRequest(
  state: unknown,
): NewMakerModelInheritanceRequest | null {
  if (!state || typeof state !== 'object') return null;
  const request = (state as Record<string, unknown>).modelInheritanceRequest;
  if (!request || typeof request !== 'object') return null;
  const record = request as Record<string, unknown>;
  const { requestId, vendor, model, fastMode } = record;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  if (vendor !== 'cc' && vendor !== 'codex' && vendor !== 'pi') return null;
  if (typeof model !== 'string' || model.length === 0) return null;
  if (typeof fastMode !== 'boolean' && fastMode !== 'ultrafast') return null;
  const providerId = nullableNonEmptyString(record.providerId);
  const effort = nullableNonEmptyString(record.effort);
  const agentDeviceId = nullableNonEmptyString(record.agentDeviceId);
  const taskDeviceId = nullableNonEmptyString(record.taskDeviceId);
  const remoteHostId = nullableNonEmptyString(record.remoteHostId);
  if (
    providerId === undefined ||
    effort === undefined ||
    agentDeviceId === undefined ||
    taskDeviceId === undefined ||
    remoteHostId === undefined
  ) {
    return null;
  }
  return {
    requestId,
    vendor,
    model,
    providerId,
    effort,
    fastMode,
    agentDeviceId,
    taskDeviceId,
    remoteHostId,
  };
}

export function consumeNewMakerModelInheritanceRequest(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.prototype.hasOwnProperty.call(state, 'modelInheritanceRequest')) return state;
  const { modelInheritanceRequest: _consumed, ...remainingState } = state as Record<
    string,
    unknown
  >;
  return remainingState;
}

export function isSameNewMakerTaskComputer(
  request: Pick<NewMakerModelInheritanceRequest, 'taskDeviceId' | 'remoteHostId'>,
  draft: { deviceLinkDeviceId?: string | null; remoteHostId?: string | null },
): boolean {
  return (
    (request.taskDeviceId ?? null) === (draft.deviceLinkDeviceId ?? null) &&
    (request.remoteHostId ?? null) === (draft.remoteHostId ?? null)
  );
}

export type NewMakerModelInheritanceStep =
  | { kind: 'switch-agent-device'; agentDeviceId: string | null }
  | { kind: 'wait' }
  | { kind: 'apply' }
  | { kind: 'skip' };

export function nextNewMakerModelInheritanceStep(
  request: Pick<
    NewMakerModelInheritanceRequest,
    'vendor' | 'providerId' | 'agentDeviceId' | 'taskDeviceId' | 'remoteHostId'
  >,
  page: {
    draft: {
      deviceLinkDeviceId?: string | null;
      remoteHostId?: string | null;
      agentDeviceId?: string | null;
    };
    sendInFlight: boolean;
    usesDeviceCatalog: boolean;
    deviceCatalogSeeded: boolean;
    deviceSelectionTouched: boolean;
    availableAgentsLoaded: boolean;
    vendorAvailable: boolean;
    localProvidersLoading: boolean;
  },
): NewMakerModelInheritanceStep {
  if (!isSameNewMakerTaskComputer(request, page.draft) || page.sendInFlight) return { kind: 'skip' };
  if (!request.remoteHostId && request.agentDeviceId !== (page.draft.agentDeviceId ?? null)) {
    return { kind: 'switch-agent-device', agentDeviceId: request.agentDeviceId };
  }
  if (page.usesDeviceCatalog && !page.deviceCatalogSeeded) return { kind: 'wait' };
  if (page.availableAgentsLoaded && !page.vendorAvailable) return { kind: 'skip' };
  if (page.usesDeviceCatalog) {
    return page.deviceSelectionTouched ? { kind: 'skip' } : { kind: 'apply' };
  }
  const localCatalogTarget =
    !request.agentDeviceId &&
    !request.taskDeviceId &&
    !(request.remoteHostId && request.vendor === 'codex');
  if (request.providerId === null && localCatalogTarget && page.localProvidersLoading) {
    return { kind: 'wait' };
  }
  return { kind: 'apply' };
}

export function makeFolderPickerNewMakerRouteState(): NewMakerRouteState {
  folderPickerRequestSequence += 1;
  return {
    workspacePrompt: 'generic',
    folderPickerRequest: {
      requestId: `${Date.now()}-${folderPickerRequestSequence}`,
    },
  };
}

export function readNewMakerFolderPickerRequest(
  state: unknown,
): NewMakerFolderPickerRequest | null {
  if (!state || typeof state !== 'object') return null;
  const request = (state as Record<string, unknown>).folderPickerRequest;
  if (!request || typeof request !== 'object') return null;
  const requestId = (request as Record<string, unknown>).requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  return { requestId };
}

export function consumeNewMakerFolderPickerRequest(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.prototype.hasOwnProperty.call(state, 'folderPickerRequest')) return state;
  const remainingState = { ...(state as Record<string, unknown>) };
  delete remainingState.folderPickerRequest;
  return remainingState;
}

export function readNewMakerDialogueTargetRequest(
  state: unknown,
): NewMakerDialogueTargetRequest | null {
  if (!state || typeof state !== 'object') return null;
  const request = (state as Record<string, unknown>).dialogueTargetRequest;
  if (!request || typeof request !== 'object') return null;
  const record = request as Record<string, unknown>;
  if (typeof record.requestId !== 'string' || record.requestId.length === 0) return null;
  const deviceId = record.deviceId;
  const deviceName = record.deviceName;
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.length === 0)) return null;
  if (deviceName !== null && typeof deviceName !== 'string') return null;
  if (deviceId === null && deviceName !== null) return null;
  const rawWorkingDir = record.workingDir;
  if (rawWorkingDir !== undefined && rawWorkingDir !== null) {
    if (deviceId === null || typeof rawWorkingDir !== 'string' || rawWorkingDir.trim().length === 0) {
      return null;
    }
  }
  const workingDir = typeof rawWorkingDir === 'string' ? rawWorkingDir : null;
  if (record.explicitNoProject !== undefined && typeof record.explicitNoProject !== 'boolean') {
    return null;
  }
  if (record.explicitNoProject === true && (deviceId === null || workingDir !== null)) {
    return null;
  }
  return {
    requestId: record.requestId,
    deviceId,
    deviceName,
    ...(record.preserveWorkspaceIfSameDevice === true
      ? { preserveWorkspaceIfSameDevice: true }
      : {}),
    ...(record.keepSelectedModel === true ? { keepSelectedModel: true } : {}),
    ...(workingDir ? { workingDir } : {}),
    ...(record.explicitNoProject === true ? { explicitNoProject: true } : {}),
  };
}

export function newTaskTargetWorkingDir(workingDir: string, remoteTargetId: string | null): string {
  return remoteTargetId && workingDir.startsWith('/') ? workingDir : workingDir.trim();
}

export function makeProjectNewMakerRouteState(target: {
  deviceId?: string | null;
  deviceName?: string | null;
  remoteHostId?: string | null;
  workingDir: string;
  rememberDeviceWorkspace?: boolean;
}): NewMakerRouteState & { workspaceTargetRequest: NewMakerWorkspaceTargetRequest } {
  workspaceTargetRequestSequence += 1;
  const deviceId =
    typeof target.deviceId === 'string' && target.deviceId.trim().length > 0
      ? target.deviceId.trim()
      : null;
  const deviceName =
    deviceId !== null
      ? (typeof target.deviceName === 'string' && target.deviceName.trim().length > 0
          ? target.deviceName.trim()
          : deviceId)
      : null;
  const remoteHostId =
    deviceId === null && typeof target.remoteHostId === 'string' && target.remoteHostId.trim().length > 0
      ? target.remoteHostId.trim()
      : null;
  const workingDir = newTaskTargetWorkingDir(target.workingDir, remoteHostId ?? deviceId);
  return {
    workspacePrompt: 'project',
    workspaceTargetRequest: {
      requestId: `${Date.now()}-${workspaceTargetRequestSequence}`,
      deviceId,
      deviceName,
      ...(remoteHostId ? { remoteHostId } : {}),
      workingDir,
      explicitNoProject: false,
      ...(target.rememberDeviceWorkspace !== false ? { rememberDeviceWorkspace: true } : {}),
    },
  };
}

export function makeExplicitDialogueWorkspaceRouteState(target: {
  deviceId?: string | null;
  deviceName?: string | null;
  preserveWorkspaceIfSameDevice?: boolean;
  rememberDeviceWorkspace?: boolean;
}): NewMakerRouteState & { workspaceTargetRequest: NewMakerWorkspaceTargetRequest } {
  workspaceTargetRequestSequence += 1;
  const deviceId =
    typeof target.deviceId === 'string' && target.deviceId.trim().length > 0
      ? target.deviceId.trim()
      : null;
  const deviceName =
    deviceId !== null
      ? (typeof target.deviceName === 'string' && target.deviceName.trim().length > 0
          ? target.deviceName.trim()
          : deviceId)
      : null;
  return {
    workspacePrompt: 'dialogue',
    workspaceTargetRequest: {
      requestId: `${Date.now()}-${workspaceTargetRequestSequence}`,
      deviceId,
      deviceName,
      workingDir: null,
      explicitNoProject: true,
      ...(target.preserveWorkspaceIfSameDevice === true ? { preserveWorkspaceIfSameDevice: true } : {}),
      ...(target.rememberDeviceWorkspace === true ? { rememberDeviceWorkspace: true } : {}),
    },
  };
}

export function readNewMakerWorkspaceTargetRequest(
  state: unknown,
): NewMakerWorkspaceTargetRequest | null {
  if (!state || typeof state !== 'object') return null;
  const request = (state as Record<string, unknown>).workspaceTargetRequest;
  if (!request || typeof request !== 'object') return null;
  const record = request as Record<string, unknown>;
  if (typeof record.requestId !== 'string' || record.requestId.length === 0) return null;
  const deviceId = record.deviceId;
  const deviceName = record.deviceName;
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.trim().length === 0)) return null;
  if (deviceName !== null && typeof deviceName !== 'string') return null;
  if (deviceId === null && deviceName !== null) return null;
  const rawWorkingDir = record.workingDir;
  if (rawWorkingDir !== null && (typeof rawWorkingDir !== 'string' || rawWorkingDir.trim().length === 0)) {
    return null;
  }
  if (typeof record.explicitNoProject !== 'boolean') return null;
  if (rawWorkingDir !== null && record.explicitNoProject) return null;
  const rawRemoteHostId = record.remoteHostId;
  if (rawRemoteHostId !== undefined && rawRemoteHostId !== null) {
    if (
      deviceId !== null ||
      rawWorkingDir === null ||
      typeof rawRemoteHostId !== 'string' ||
      rawRemoteHostId.trim().length === 0
    ) {
      return null;
    }
  }
  const remoteHostId = typeof rawRemoteHostId === 'string' ? rawRemoteHostId.trim() : null;
  const workingDir = rawWorkingDir === null ? null : newTaskTargetWorkingDir(rawWorkingDir, remoteHostId ?? deviceId);
  return {
    requestId: record.requestId,
    deviceId: deviceId === null ? null : deviceId.trim(),
    deviceName: deviceId === null ? null : (deviceName?.trim() || deviceId.trim()),
    ...(remoteHostId ? { remoteHostId } : {}),
    workingDir,
    explicitNoProject: record.explicitNoProject,
    ...(record.preserveWorkspaceIfSameDevice === true ? { preserveWorkspaceIfSameDevice: true } : {}),
    ...(record.rememberDeviceWorkspace === true ? { rememberDeviceWorkspace: true } : {}),
  };
}

export function consumeNewMakerWorkspaceTargetRequest(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.prototype.hasOwnProperty.call(state, 'workspaceTargetRequest')) return state;
  const remainingState = { ...(state as Record<string, unknown>) };
  delete remainingState.workspaceTargetRequest;
  return remainingState;
}

export function consumeNewMakerDialogueTargetRequest(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.prototype.hasOwnProperty.call(state, 'dialogueTargetRequest')) return state;
  const remainingState = { ...(state as Record<string, unknown>) };
  delete remainingState.dialogueTargetRequest;
  return remainingState;
}
