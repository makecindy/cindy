import {
  buildDraftWorkerInitialTask,
  createWorkerLabel,
  parseOrcaPermissionMode,
  type OrcaWorkerAgentKind,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';
import type { MobileOrcaEnableOptions } from '@/device-link/mobileMakerTransport';

export type OrcaWorkerFormAgentKind = OrcaWorkerAgentKind | 'acp';

export interface OrcaWorkerFormValue {
  role: string;
  modelSelectionExplicit?: boolean;
  modelGroup?: { id: string; name: string; effort?: string };
  agent: OrcaWorkerFormAgentKind;
  model: { id: string; providerId: string | null; effort: string | null; fast: boolean | 'ultrafast'; fromRemoteDefault?: boolean } | null;
  permissionMode: OrcaWorkerPermissionMode;
  followPermissionDefault?: boolean;
  initialTask: string;
  executionDeviceId?: string;
  remoteDirMode?: 'dialogue' | 'path';
  remoteDir?: string;
  agentDeviceId?: string | null;
}

const VALID_ORCA_WORKER_AGENTS = new Set<OrcaWorkerFormAgentKind>(['claude-code', 'codex', 'pi', 'acp']);

export function isAbsoluteOrcaWorkerDir(value: string): boolean {
  return /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(value.trim());
}

export function isValidOrcaWorkerDraft(value: unknown): value is OrcaWorkerFormValue {
  if (!value || typeof value !== 'object') return false;
  const form = value as Partial<OrcaWorkerFormValue>;
  if (typeof form.agent !== 'string' || !VALID_ORCA_WORKER_AGENTS.has(form.agent as OrcaWorkerFormAgentKind)) {
    return false;
  }
  const trimmedRole = typeof form.role === 'string' ? form.role.trim() : '';
  if (trimmedRole.length < 1 || trimmedRole.length > 32) return false;
  if (typeof form.initialTask !== 'string') return false;
  if (form.followPermissionDefault !== undefined && typeof form.followPermissionDefault !== 'boolean') {
    return false;
  }
  if (form.followPermissionDefault !== true && parseOrcaPermissionMode(form.permissionMode) === null) {
    return false;
  }
  if (form.remoteDirMode !== undefined && form.remoteDirMode !== 'dialogue' && form.remoteDirMode !== 'path') {
    return false;
  }
  if (form.remoteDir !== undefined && typeof form.remoteDir !== 'string') return false;
  if (form.executionDeviceId !== undefined) {
    if (typeof form.executionDeviceId !== 'string' || !form.executionDeviceId.trim()) return false;
  }
  if (form.agentDeviceId !== undefined && form.agentDeviceId !== null) {
    if (typeof form.agentDeviceId !== 'string' || !form.agentDeviceId.trim()) return false;
  }
  if (form.model !== undefined && form.model !== null) {
    if (typeof form.model !== 'object' || typeof form.model.id !== 'string' || !form.model.id.trim()) {
      return false;
    }
    if (form.model.providerId !== null && form.model.providerId !== undefined && typeof form.model.providerId !== 'string') {
      return false;
    }
    if (form.model.effort !== null && form.model.effort !== undefined && typeof form.model.effort !== 'string') {
      return false;
    }
    if (form.model.fast !== undefined && typeof form.model.fast !== 'boolean' && form.model.fast !== 'ultrafast') {
      return false;
    }
  }
  if (form.modelGroup !== undefined) {
    if (!form.modelGroup || typeof form.modelGroup !== 'object'
      || typeof form.modelGroup.id !== 'string' || !form.modelGroup.id.trim()) {
      return false;
    }
    if (form.modelGroup.effort !== undefined && typeof form.modelGroup.effort !== 'string') {
      return false;
    }
  }
  if (form.executionDeviceId && form.remoteDirMode === 'path' && !isAbsoluteOrcaWorkerDir(form.remoteDir ?? '')) {
    return false;
  }
  return true;
}

export function formWireFields(form: OrcaWorkerFormValue) {
  const executionDeviceId = typeof form.executionDeviceId === 'string' ? form.executionDeviceId.trim() : undefined;
  const agentDeviceId = typeof form.agentDeviceId === 'string' ? form.agentDeviceId.trim() : form.agentDeviceId;
  if (executionDeviceId && form.remoteDirMode === 'path' && !isAbsoluteOrcaWorkerDir(form.remoteDir ?? '')) {
    throw new Error('[INVALID_PARAMS] execution device working directory must be absolute');
  }
  const model = form.modelGroup?.effort && !executionDeviceId ? null : form.model;
  return {
    ...(model ? { model: model.id } : {}),
    ...(form.modelGroup ? { modelGroup: form.modelGroup.id } : {}),
    ...(form.modelGroup?.effort ? { effort: form.modelGroup.effort } : model?.effort ? { effort: model.effort } : {}),
    ...(model ? form.agent === 'acp' && model.fast ? { carriedFast: model.fast } : { fast: model.fast } : {}),
    ...(model?.providerId ? { providerId: model.providerId } : {}),
    ...(!form.followPermissionDefault ? { workerPermissionMode: form.permissionMode } : {}),
    ...(form.followPermissionDefault ? { followsWorkerPermissionDefault: true as const } : {}),
    ...(executionDeviceId ? {
      executionDeviceId,
      ...(form.remoteDirMode === 'path' ? { workingDir: form.remoteDir?.trim() } : {}),
    } : {}),
    ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
  };
}

export function buildOrcaEnableOptions(
  form: OrcaWorkerFormValue,
  delegateTask?: string,
): MobileOrcaEnableOptions {
  const role = form.role.trim() || 'developer';
  const task = delegateTask?.trim();
  return {
    workerAgent: form.agent,
    role,
    label: createWorkerLabel(role, []),
    ...formWireFields(form),
    ...(task ? { delegateTask: task } : {}),
  };
}

export function tryBuildCreationOrcaEnable(
  collabDraft: OrcaWorkerFormValue | null | undefined,
  firstMessage: unknown,
): MobileOrcaEnableOptions | undefined {
  if (!isValidOrcaWorkerDraft(collabDraft)) return undefined;
  const leadInput = typeof firstMessage === 'string' ? firstMessage : '';
  try {
    const delegateTask = buildDraftWorkerInitialTask(collabDraft.initialTask, leadInput);
    return buildOrcaEnableOptions(collabDraft, delegateTask);
  } catch {
    return undefined;
  }
}

export function syncCreationOrcaEnable(params: {
  collabDraft: OrcaWorkerFormValue | null | undefined;
  firstMessage: unknown;
  existingOrcaEnable: MobileOrcaEnableOptions | undefined;
  collabApplied: boolean | undefined;
  rebuild?: boolean;
}): MobileOrcaEnableOptions | undefined {
  const { collabDraft, firstMessage, existingOrcaEnable, collabApplied, rebuild = false } = params;
  if (collabApplied) return existingOrcaEnable;
  if (collabDraft === null) return undefined;
  if (collabDraft === undefined) return rebuild ? undefined : existingOrcaEnable;
  if (!isValidOrcaWorkerDraft(collabDraft)) return undefined;
  const leadInput = typeof firstMessage === 'string' ? firstMessage : '';
  if (!rebuild && existingOrcaEnable) {
    try {
      const delegateTask = buildDraftWorkerInitialTask(collabDraft.initialTask, leadInput)?.trim();
      const { delegateTask: _prev, ...rest } = existingOrcaEnable;
      return delegateTask ? { ...rest, delegateTask } : rest;
    } catch {
      return undefined;
    }
  }
  return tryBuildCreationOrcaEnable(collabDraft, leadInput);
}

export function resolveCreationOrcaEnable(
  creation: {
    collabDraft?: OrcaWorkerFormValue | null;
    orcaEnable?: MobileOrcaEnableOptions;
    collabApplied?: boolean;
    draft?: { firstMessage?: unknown };
  } | undefined,
): MobileOrcaEnableOptions | undefined {
  if (!creation || creation.collabApplied) return undefined;
  return syncCreationOrcaEnable({
    collabDraft: creation.collabDraft,
    firstMessage: creation.draft?.firstMessage ?? '',
    existingOrcaEnable: creation.orcaEnable,
    collabApplied: false,
    rebuild: false,
  });
}
