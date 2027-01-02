import { createId } from '@paralleldrive/cuid2';
import type { OrcaWorkerCreateRequest } from './orcaWorkerDefaults';
import type { AgentKind, EngineKind } from '@cindy/maker-core';

import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { createLogger } from '../logger.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import { buildUiAssignmentInitialTask } from './orcaUiAssignment.js';
import type { DispatchWorkerTaskResult, OrcaWorkerEffort } from './orcaTeamService.js';
import type {
  OrcaTeamSnapshot,
  OrcaWorkerCreatedCallback,
  OrcaWorkerCreateInTeamParams,
  OrcaWorkerCreateParams,
  OrcaWorkerCreationResult,
} from './orcaWorkerCreationService.js';
import {
  resolveDefaultOrcaWorkerPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

const log = createLogger('orca-lifecycle');

export const ORCA_WORKER_READY_MESSAGE =
  '[系统] Orca Worker 已就绪，当前没有待执行任务。不要调用任何工具来等待、观察或轮询 Lead。只回复一句简短确认并立即结束本轮；Lead 后续会主动发送任务。';

function canRetryInitialTask(result: DispatchWorkerTaskResult | undefined): boolean {
  if (!result || result.dispatched || result.queued) return false;
  const outcome = result.dispatchOutcome;
  if (outcome.kind === 'session-dispatch') return outcome.reason === 'provider-rejected-before-dispatch';
  return outcome.code === 'HOST_NOT_READY' || outcome.code === 'SESSION_RUNNING'
    || outcome.code === 'SESSION_NOT_FOUND' || outcome.code === 'LAZY_CREATE_FAILED';
}

export interface OrcaEnableTeamParams {
  leadSessionId: string;
  admittedLeadAgentKind?: EngineKind;
  workerAgent: EngineKind;
  role?: string;
  label?: string;
  model?: string;
  modelGroup?: string;
  routeTaskEffort?: string | null;
  effort?: OrcaWorkerEffort;
  fast?: boolean | 'ultrafast';
  carriedFast?: boolean | 'ultrafast';
  providerId?: string | null;
  delegateTask?: string;
  deferDelegateTask?: boolean;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  executionDeviceId?: string;
  workingDir?: string;
  worktree?: OrcaWorkerCreateParams['worktree'];
  workerDialogue?: true;
  botId?: string;
  sourceContextHandoff?: string;
  agentDeviceId?: string | null;
}

export interface OrcaStartTeamParams {
  leadSessionId: string;
  admittedLeadAgentKind?: EngineKind;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  persistWorkerPermissionMode?: boolean;
  confirmedWorkerPermissionUpgrade?: boolean;
  requireNewTeam?: true;
}

type OrcaInternalFailure = {
  ok: false;
  errorCode: 'INTERNAL';
  message: string;
};

export type OrcaStartTeamResult =
  | {
      ok: true;
      teamId: string;
      workerPermissionMode: OrcaWorkerPermissionMode;
      reused?: boolean;
    }
  | OrcaInternalFailure
  | { ok: false; errorCode: 'ALREADY_ENABLED'; message: string };

export type OrcaEnableTeamResult =
  | {
      ok: true;
      teamId: string;
      workerSessionId: string;
      workerId: string;
      dispatched: boolean;
      uiAssignmentSnapshotBeforeMs: number;
      workerPermissionMode: OrcaWorkerPermissionMode;
      dispatchOutcome?: DispatchWorkerTaskResult['dispatchOutcome'];
    }
  | Extract<OrcaWorkerCreationResult, { ok: false }>
  | (OrcaInternalFailure & { teamEnableRolledBack: true })
  | {
      ok: false;
      errorCode: 'ALREADY_EXISTS' | 'INTERNAL' | 'INVALID_PARAMS';
      message: string;
    };

export interface OrcaLifecycleDeps {
  getActiveTeamByLead(leadSessionId: string): Promise<OrcaTeamSnapshot | null>;
  getTeamByLeadSession(leadSessionId: string): Promise<(OrcaTeamSnapshot & { status: string }) | null>;
  createActiveTeam(leadSessionId: string): Promise<OrcaTeamSnapshot>;
  setTeamWorkerPermissionMode?(teamId: string, mode: OrcaWorkerPermissionMode | null): Promise<void>;
  isOrphanedTeamInit(teamId: string): Promise<boolean>;
  getWorkerPermissionMode(): OrcaWorkerPermissionMode;
  getLeadPermissionMode?(leadSessionId: string): Promise<string | null | undefined> | string | null | undefined;
  getWorkerPermissionModeOverride?(leadSessionId: string): Promise<{
    permissionMode?: OrcaWorkerPermissionMode;
    assertCurrent: () => Promise<void>;
  }>;
  setWorkerPermissionMode(workerPermissionMode: OrcaWorkerPermissionMode, confirmedUpgrade?: boolean): void | Promise<void>;
  createWorkerInTeam(params: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>,
    onCreated?: OrcaWorkerCreatedCallback): Promise<OrcaWorkerCreationResult>;
  notifyBotJoinedCollab?(params: { botId: string; leadSessionId: string; workerSessionId: string }, check?: () => void): Promise<void>;
  dispatchWorkerTask(params: {
    targetSessionId: string;
    message: string;
    initialTaskClientId?: string;
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult>;
  markTeamEnded(teamId: string, status: 'completed' | 'cancelled' | 'failed'): Promise<void>;
  setSessionOrcaRole(sessionId: string, role: 'lead' | null): Promise<void>;
  clearKnownNonOrcaSession(sessionId: string): void;
  setLeadVendorOptions(params: {
    leadSessionId: string;
    teamId: string;
    newTeam?: true;
    admittedLeadAgentKind?: EngineKind;
    workerId?: string;
    workerSessionId?: string;
  }): Promise<void>;
  clearLeadVendorOptions(leadSessionId: string): Promise<void>;
  sendWorkerReadyPlaceholder(params: {
    workerSessionId: string;
    agentKind: EngineKind;
    entrypoint: 'create_worker' | 'enable_collab_mode';
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<void>;
  rollbackCreatedWorker(params: {
    workerId: string;
    workerSessionId: string;
    releaseCreatedSession?: () => Promise<void>;
  }, check?: () => void): Promise<boolean>;
  promoteSideChatLead?(leadSessionId: string, teamId: string, workerId: string,
    assertCurrent?: () => Promise<void>, assertCommit?: () => void): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
}

export interface OrcaLifecycleService {
  getLeadPermissionMode?(leadSessionId: string): Promise<string | null | undefined> | string | null | undefined;
  startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult>;
  createWorker(params: OrcaWorkerCreateRequest & { savedTeamId?: string }, check?: () => void): Promise<OrcaWorkerCreationResult>;
  enableTeam(params: OrcaEnableTeamParams, check?: () => void): Promise<OrcaEnableTeamResult>;
}

function leaseRejection(check?: () => void): { error: unknown } | null {
  try {
    check?.();
    return null;
  } catch (error) {
    return { error };
  }
}

function internalFailure(err: unknown): OrcaInternalFailure {
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
  };
}

function normalizeEnableParams(params: OrcaEnableTeamParams): OrcaWorkerCreateParams {
  const delegateTask = params.delegateTask?.trim() || undefined;
  const role = params.role?.trim() || 'developer';
  const explicitLabel = params.label !== undefined ? params.label.trim() : undefined;
  return {
    leadSessionId: params.leadSessionId,
    role,
    label: explicitLabel ?? createDefaultWorkerLabel(role),
    agent: params.workerAgent,
    model: params.model?.trim() || undefined,
    modelGroup: params.modelGroup,
    routeTaskEffort: params.routeTaskEffort,
    effort: params.effort,
    fast: params.fast,
    ...(params.carriedFast ? { carriedFast: params.carriedFast } : {}),
    providerId: params.providerId,
    initialTask: delegateTask,
    ...(params.executionDeviceId
      ? {
          executionDeviceId: params.executionDeviceId,
        }
      : {}),
    ...(params.workingDir !== undefined ? { workingDir: params.workingDir } : {}),
    ...(params.workerDialogue !== undefined ? { workerDialogue: params.workerDialogue } : {}),
    ...(params.worktree ? { worktree: params.worktree } : {}),
    ...(params.botId !== undefined ? { botId: params.botId } : {}),
    ...(params.agentDeviceId !== undefined ? { agentDeviceId: params.agentDeviceId } : {}),
  };
}

function createDefaultWorkerLabel(role: string): string {
  return role
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'worker';
}

function validateEnableParams(normalized: OrcaWorkerCreateParams): Extract<OrcaEnableTeamResult, { ok: false }> | null {
  if (normalized.role.length < 1 || normalized.role.length > 32) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: 'role must be 1-32 chars' };
  }
  const label = normalizeOrcaWorkerLabel(normalized.label);
  if (!label.ok) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
  }
  return null;
}

function hasNonEmptyInitialTask(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createOrcaLifecycleService(deps: OrcaLifecycleDeps): OrcaLifecycleService {
  const initializingTeamIds = new Set<string>();
  const dispatchSource = 'maker-ipc/collab';

  async function workerPermissionModeForCreate(
    leadSessionId: string,
    explicitMode: OrcaWorkerPermissionMode | undefined,
    override: Awaited<ReturnType<NonNullable<OrcaLifecycleDeps['getWorkerPermissionModeOverride']>>> | undefined,
    options?: {
      teamId?: string;
      teamWorkerPermissionMode?: OrcaWorkerPermissionMode | null;
      persistPreference?: boolean;
      confirmedUpgrade?: boolean;
    },
  ): Promise<{ workerPermissionMode: OrcaWorkerPermissionMode; assertCurrent?: () => Promise<void> }> {
    if (override?.permissionMode !== undefined) return { workerPermissionMode: override.permissionMode, assertCurrent: override.assertCurrent };
    if (explicitMode === undefined) {
      if (options?.teamWorkerPermissionMode) {
        return { workerPermissionMode: options.teamWorkerPermissionMode, assertCurrent: override?.assertCurrent };
      }
      const leadPermissionMode = await deps.getLeadPermissionMode?.(leadSessionId);
      await override?.assertCurrent();
      return {
        workerPermissionMode: resolveDefaultOrcaWorkerPermissionMode(
          deps.getWorkerPermissionMode(),
          leadPermissionMode,
        ),
        assertCurrent: override?.assertCurrent,
      };
    }
    const resolved = resolveOrcaWorkerPermissionMode(explicitMode);
    await override?.assertCurrent();
    if (options?.persistPreference !== false) {
      if (options?.confirmedUpgrade === undefined) await deps.setWorkerPermissionMode(resolved);
      else await deps.setWorkerPermissionMode(resolved, options.confirmedUpgrade);
    }
    return { workerPermissionMode: resolved, assertCurrent: override?.assertCurrent };
  }

  async function dispatchInitialTask(params: {
    workerSessionId: string;
    message: string | undefined;
    initialTaskClientId?: string;
    imagePaths?: string[];
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult | undefined> {
    if (!params.message) return undefined;
    let rejected: { error: unknown } | undefined;
    const assertAccepted = assertCurrent ? async () => {
      try {
        await assertCurrent();
      } catch (error) {
        rejected = { error };
        throw error;
      }
    } : undefined;
    try {
      const result = await deps.dispatchWorkerTask({
        targetSessionId: params.workerSessionId,
        message: params.message,
        ...(params.initialTaskClientId ? { initialTaskClientId: params.initialTaskClientId } : {}),
        ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
        dispatchMeta: {
          source: dispatchSource,
          context: params.context,
        },
      }, assertAccepted);
      if (!result.queued && rejected) throw rejected.error;
      return result;
    } catch {
      if (rejected) throw rejected.error;
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SEND_FAILED',
            `Collab delegate send failed before vendor dispatch: ${params.context}`,
          ),
          source: dispatchSource,
          context: params.context,
        },
      };
    }
  }

  async function publishCommittedWorker(
    params: { leadSessionId: string; botId?: string },
    teamId: string,
    created: { workerId: string; workerSessionId: string; executionDeviceId?: string | null; hidden?: boolean },
    assertCurrent?: () => Promise<void>,
    check?: () => void,
  ): Promise<void> {
    if (leaseRejection(check)) return;
    await deps.promoteSideChatLead?.(params.leadSessionId, teamId, created.workerId, assertCurrent, check).catch(() => undefined);
    if (leaseRejection(check)) return;
    if (params.botId && !created.executionDeviceId && deps.notifyBotJoinedCollab) {
      const info = { botId: params.botId, leadSessionId: params.leadSessionId, workerSessionId: created.workerSessionId };
      if (check) await deps.notifyBotJoinedCollab(info, check).catch(() => undefined);
      else void deps.notifyBotJoinedCollab(info).catch(() => undefined);
    }
    if (leaseRejection(check)) return;
    if (created.hidden !== true) deps.broadcastSessionCreated(created.workerSessionId);
    deps.broadcastOrcaWorkerChanged(params.leadSessionId);
  }

  async function creationAuthority(lead: string, check?: () => void) {
    const original = await deps.getWorkerPermissionModeOverride?.(lead);
    return check ? { ...original, assertCurrent: async () => { await original?.assertCurrent(); check(); } } : original;
  }

  async function createWorker(params: OrcaWorkerCreateRequest & { savedTeamId?: string }, check?: () => void): Promise<OrcaWorkerCreationResult> {
    const override = await creationAuthority(params.leadSessionId, check);
    const team = await deps.getActiveTeamByLead(params.leadSessionId);
    await override?.assertCurrent();
    if (!team || (params.savedTeamId && params.savedTeamId !== team.id)) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'no active team for this lead' };
    }
    const { workerPermissionMode, assertCurrent } = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      override,
      {
        teamId: team.id,
        teamWorkerPermissionMode: params.followsWorkerPermissionDefault
          ? null
          : (team.workerPermissionMode ?? null),
        persistPreference: params.followsWorkerPermissionDefault !== true && !params.savedTeamId,
      },
    );
    const initialTask = hasNonEmptyInitialTask(params.initialTask) ? params.initialTask : undefined;
    let assertCreatedCurrent = assertCurrent;
    let releaseCreatedSession: (() => Promise<void>) | undefined;
    const created = await deps.createWorkerInTeam({
      ...params,
      teamId: team.id,
      assertLease: check,
      workerPermissionMode,
    }, assertCurrent, (guard, release) => { assertCreatedCurrent = guard; releaseCreatedSession = release; });
    if (!created.ok || created.recovered) return created;
    const abandonCreatedWorker = async (err: unknown) => {
      await rollbackWorkerUnderLease({
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
        releaseCreatedSession,
      }, check);
      return internalFailure(err);
    };
    try {
      await assertCreatedCurrent?.();
    } catch (err) {
      return abandonCreatedWorker(err);
    }

    let dispatchResult: DispatchWorkerTaskResult | undefined;
    try {
      if (initialTask) {
        const task = {
          workerSessionId: created.workerSessionId,
          message: initialTask,
          ...(params.retryRejectedInitialTask ? { initialTaskClientId: createId() } : {}),
          ...(params.initialTaskImages ? { imagePaths: params.initialTaskImages } : {}),
          context: `create_worker/${created.workerSessionId}/initial_task`,
        };
        dispatchResult = await dispatchInitialTask(task, assertCreatedCurrent);
        if (params.retryRejectedInitialTask && canRetryInitialTask(dispatchResult)) {
          await assertCreatedCurrent?.();
          dispatchResult = await dispatchInitialTask(task, assertCreatedCurrent);
        }
        if (params.retryRejectedInitialTask && dispatchResult?.dispatchOutcome.kind === 'host-send'
          && dispatchResult.dispatchOutcome.code === 'SEND_FAILED' && !dispatchResult.dispatchOutcome.rejectedBeforeDispatch) {
          dispatchResult = { dispatched: false, dispatchOutcome: {
            ...dispatchResult.dispatchOutcome, code: 'DELIVERY_UNKNOWN',
            message: 'Initial task delivery could not be confirmed.',
          } };
        }
      } else {
        await deps.sendWorkerReadyPlaceholder({
          workerSessionId: created.workerSessionId,
          agentKind: created.resolved.agent,
          entrypoint: 'create_worker',
          context: `create_worker/${created.workerSessionId}/worker-ready-placeholder`,
        }, assertCreatedCurrent);
      }
    } catch (err) {
      return abandonCreatedWorker(err);
    }
    await publishCommittedWorker(params, team.id, created, assertCreatedCurrent, check);
    return {
      ...created,
      ...(initialTask ? { dispatched: dispatchResult?.dispatched ?? false } : {}),
      ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
      ...(dispatchResult?.queued === true ? { queuedMessageId: dispatchResult.queuedMessageId } : {}),
    };
  }

  async function rollbackWorkerUnderLease(worker: {
    workerId: string;
    workerSessionId: string;
    releaseCreatedSession?: () => Promise<void>;
  }, check?: () => void): Promise<boolean> {
    const lost = leaseRejection(check);
    if (lost) {
      await worker.releaseCreatedSession?.().catch(() => undefined);
      throw lost.error;
    }
    const removed = await deps.rollbackCreatedWorker(worker, check).catch(() => false);
    check?.();
    return removed;
  }

  async function failCreatedTeam(params: {
    teamId: string;
    leadSessionId: string;
    workerId?: string;
    workerSessionId?: string;
    releaseCreatedSession?: () => Promise<void>;
    clearLeadVendorOptions?: boolean;
    confirmReadyRollback?: () => Promise<boolean>;
    err?: unknown;
    failure?: Extract<OrcaEnableTeamResult, { ok: false }>;
    check?: () => void;
  }): Promise<Extract<OrcaEnableTeamResult, { ok: false }>> {
    let removed = false;
    if (params.workerId && params.workerSessionId) {
      removed = await rollbackWorkerUnderLease({
        workerId: params.workerId,
        workerSessionId: params.workerSessionId,
        releaseCreatedSession: params.releaseCreatedSession,
      }, params.check);
    }
    params.check?.();
    const ended = await deps.markTeamEnded(params.teamId, 'failed').then(() => true, () => false);
    params.check?.();
    const cleared = await deps.setSessionOrcaRole(params.leadSessionId, null).then(() => true, () => false);
    if (params.clearLeadVendorOptions) {
      params.check?.();
      const reset = await deps.clearLeadVendorOptions(params.leadSessionId).then(() => true, () => false);
      params.check?.();
      if (params.confirmReadyRollback) {
        const confirmed = removed && ended && cleared && reset && await params.confirmReadyRollback().catch(() => false);
        params.check?.();
        log.warn('First Worker ready turn failed', { removed, ended, cleared, reset, confirmed });
        if (confirmed) return { ...internalFailure(params.err), teamEnableRolledBack: true };
      }
    }
    params.check?.();
    return params.failure ?? internalFailure(params.err);
  }

  async function failCreatedTeamOnly(params: {
    teamId: string;
    leadSessionId: string;
    err: unknown;
  }): Promise<Extract<OrcaStartTeamResult, { ok: false }>> {
    await deps.markTeamEnded(params.teamId, 'failed').catch(() => undefined);
    await deps.setSessionOrcaRole(params.leadSessionId, null).catch(() => undefined);
    await deps.clearLeadVendorOptions(params.leadSessionId).catch(() => undefined);
    return internalFailure(params.err);
  }

  async function activateLeadTeam(params: {
    leadSessionId: string;
    teamId: string;
    newTeam?: true;
    admittedLeadAgentKind?: EngineKind;
  }, assertCurrent: () => Promise<void>): Promise<void> {
    await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
    await assertCurrent();
    deps.clearKnownNonOrcaSession(params.leadSessionId);
    await deps.setLeadVendorOptions(params);
  }

  async function startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult> {
    const override = await deps.getWorkerPermissionModeOverride?.(params.leadSessionId);
    const existing = await deps.getActiveTeamByLead(params.leadSessionId);
    await assertCurrent?.();
    await override?.assertCurrent();
    if (existing && params.requireNewTeam)
      return { ok: false, errorCode: 'ALREADY_ENABLED', message: '当前协同已开启，请使用 create_workers。' };
    const admission = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      override,
      {
        teamId: existing?.id,
        teamWorkerPermissionMode: existing?.workerPermissionMode ?? null,
        persistPreference: params.persistWorkerPermissionMode,
        confirmedUpgrade: params.confirmedWorkerPermissionUpgrade,
      },
    );
    const { workerPermissionMode } = admission;
    const assertAdmission = async () => {
      await assertCurrent?.();
      await admission.assertCurrent?.();
    };
    await assertAdmission();
    if (existing) {
      try {
        await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: existing.id }, assertAdmission);
        await assertAdmission();
      } catch (err) {
        return internalFailure(err);
      }
      if (params.workerPermissionMode !== undefined && override?.permissionMode === undefined) {
        await deps.setTeamWorkerPermissionMode?.(existing.id, workerPermissionMode);
      }
      return { ok: true, teamId: existing.id, workerPermissionMode, reused: true };
    }

    const team = await deps.createActiveTeam(params.leadSessionId);
    initializingTeamIds.add(team.id);
    try {
      await assertAdmission();
      await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: team.id, newTeam: true, admittedLeadAgentKind: params.admittedLeadAgentKind }, assertAdmission);
      await assertAdmission();
    } catch (err) {
      return failCreatedTeamOnly({ teamId: team.id, leadSessionId: params.leadSessionId, err });
    } finally {
      initializingTeamIds.delete(team.id);
    }
    if (params.workerPermissionMode !== undefined && override?.permissionMode === undefined) {
      await deps.setTeamWorkerPermissionMode?.(team.id, workerPermissionMode);
    }
    return { ok: true, teamId: team.id, workerPermissionMode };
  }

  async function enableTeam(params: OrcaEnableTeamParams, check?: () => void): Promise<OrcaEnableTeamResult> {
    const normalized = normalizeEnableParams(params);
    const validationFailure = validateEnableParams(normalized);
    if (validationFailure) return validationFailure;
    const { workerPermissionMode, assertCurrent } = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      await creationAuthority(params.leadSessionId, check),
    );
    let assertCreatedCurrent = assertCurrent;
    let releaseCreatedSession: (() => Promise<void>) | undefined;

    const existing = await deps.getActiveTeamByLead(params.leadSessionId);
    await assertCurrent?.();
    if (existing) {
      const orphaned = initializingTeamIds.has(existing.id)
        ? false
        : await deps.isOrphanedTeamInit(existing.id).catch(() => false);
      await assertCurrent?.();
      if (!orphaned) {
        return {
          ok: false,
          errorCode: 'ALREADY_EXISTS',
          message: `lead session already has active orca team ${existing.id}`,
        };
      }
      await deps.markTeamEnded(existing.id, 'failed');
      await assertCurrent?.();
    }

    const team = await deps.createActiveTeam(params.leadSessionId);
    initializingTeamIds.add(team.id);
    let created: OrcaWorkerCreationResult;
    try {
      await assertCurrent?.();
      created = await deps.createWorkerInTeam({
        ...normalized,
        teamId: team.id,
        assertLease: check,
        workerPermissionMode,
      }, assertCurrent, (guard, release) => { assertCreatedCurrent = guard; releaseCreatedSession = release; });
    } catch (err) {
      return failCreatedTeam({ check, teamId: team.id, leadSessionId: params.leadSessionId, err });
    } finally {
      initializingTeamIds.delete(team.id);
    }
    if (!created.ok) {
      return failCreatedTeam({ check,
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        failure: created,
      });
    }

    let leadVendorOptionsSet = false;
    try {
      await assertCreatedCurrent?.();
      await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
      check?.();
      deps.clearKnownNonOrcaSession(params.leadSessionId);
      await deps.setLeadVendorOptions({
        leadSessionId: params.leadSessionId,
        teamId: team.id,
        newTeam: true,
        admittedLeadAgentKind: params.admittedLeadAgentKind,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
      });
      leadVendorOptionsSet = true;
      await assertCreatedCurrent?.();
    } catch (err) {
      return failCreatedTeam({ check,
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
        releaseCreatedSession,
        clearLeadVendorOptions: leadVendorOptionsSet,
        err,
      });
    }

    let dispatchResult: DispatchWorkerTaskResult | undefined;
    try {
      if (normalized.initialTask && !params.deferDelegateTask) {
        dispatchResult = await dispatchInitialTask({
          workerSessionId: created.workerSessionId,
          message: created.executionDeviceId
            ? normalized.initialTask
            : buildUiAssignmentInitialTask({
                leadSessionId: params.leadSessionId,
                initialTask: normalized.initialTask,
                ...(params.sourceContextHandoff ? { sourceContextHandoff: params.sourceContextHandoff } : {}),
              }),
          context: `enable_collab_mode/${created.workerSessionId}/delegate_task`,
        }, assertCreatedCurrent);
      } else {
        await deps.sendWorkerReadyPlaceholder({
          workerSessionId: created.workerSessionId,
          agentKind: created.resolved.agent,
          entrypoint: 'enable_collab_mode',
          context: `enable_collab_mode/${created.workerSessionId}/worker-ready-placeholder`,
        }, assertCreatedCurrent);
      }
    } catch (err) {
      return failCreatedTeam({ check,
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
        releaseCreatedSession,
        clearLeadVendorOptions: true,
        confirmReadyRollback: normalized.initialTask || created.executionDeviceId ? undefined : async () => {
          await assertCreatedCurrent?.();
          const latest = await deps.getTeamByLeadSession(params.leadSessionId);
          await assertCreatedCurrent?.();
          return latest?.id === team.id && latest.leadSessionId === params.leadSessionId && latest.status === 'failed';
        },
        err,
      });
    }

    await publishCommittedWorker(params, team.id, created, assertCreatedCurrent, check);
    return {
      ok: true,
      teamId: team.id,
      workerSessionId: created.workerSessionId,
      workerId: created.workerId,
      dispatched: dispatchResult?.dispatched ?? false,
      uiAssignmentSnapshotBeforeMs: Date.now(),
      workerPermissionMode,
      ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
    };
  }

  return {
    ...(deps.getLeadPermissionMode ? { getLeadPermissionMode: deps.getLeadPermissionMode } : {}),
    startTeam,
    createWorker,
    enableTeam,
  };
}
