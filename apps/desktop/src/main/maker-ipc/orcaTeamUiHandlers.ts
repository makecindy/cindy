import type { DataOwnerBroadcastScope } from '../device-link/broadcastTapCore.js';
import { getDeviceLinkInvokeContext, publishMemberChange } from '../device-link/invoke-context.js';
import type { EngineKind } from '@cindy/maker-core';
import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import type { OrcaWorkerRecord } from '../localDb/orcaTeamStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isOrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';
import { MODEL_GROUP_LIMITS } from '../../shared/modelGroups.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import type { OrcaEnableTeamParams, OrcaLifecycleService } from './orcaLifecycleService.js';
import { findFocusTargetWorker, type OrcaTeamService, type OrcaWorkerEffort } from './orcaTeamService.js';
import { pickWorkerAgentDeviceId } from './orcaWorkerCreationService.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';
import { buildUiAssignmentInitialTask } from './orcaUiAssignment.js';
import type { createOrcaUiAssignmentDispatchClaims } from './orcaUiAssignmentHistoryGate.js';

interface OrcaTeamUiDeps {
  projectOptions(event: unknown, leadSessionId: string, body: Record<string, unknown>): Promise<{
    fields: Partial<Pick<OrcaEnableTeamParams, 'workingDir' | 'worktree' | 'workerDialogue'>>;
    remember(): Promise<void>;
  }>;
  assertLead(leadSessionId: string): Promise<EngineKind | undefined>;
  enableOrca(leadSessionId: string, opts: Omit<OrcaEnableTeamParams, 'leadSessionId'>): Promise<unknown>;
  disableOrca(leadSessionId: string): Promise<{ ok: true }>;
  createWorker: OrcaLifecycleService['createWorker'];
  sendToWorker: OrcaTeamService['sendToWorker'];
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerRecord[]>;
  switchFocus?(leadId: string, workerIdOrLabel: string): Promise<{ ok: true; workerId: string } | { ok: false; errorCode: string; message: string }>;
  setWorkerFocus(teamId: string, workerId: string, leadId?: string, check?: () => void): Promise<void>;
  resumeFocusedWorker(worker: OrcaWorkerRecord, assertAccess?: () => void): void;
  broadcastWorkerChanged(leadSessionId: string, scope?: DataOwnerBroadcastScope): void;
  captureAuthority(): Promise<{ assertCurrent(): Promise<void> }>;
  waitForLeadHistory(leadSessionId: string, snapshotBeforeMs: number): Promise<boolean>;
  runAssignmentOnce: ReturnType<typeof createOrcaUiAssignmentDispatchClaims>['runOnce'];
  isRemoteWorker?(workerSessionId: string): boolean;
  linkBotToCollabSession?(botId: string, sessionId: string): Promise<boolean>;
  unlinkBotCollabSession?(sessionId: string): Promise<void>;
  recordBotCreatedTask?(sourceSessionId: string, createdSessionId: string): Promise<void>;
  recordBotCollabLead?(leadBotId: string, leadSessionId: string): Promise<void>;
  notifyBotStartedCollab?(params: {
    botId: string;
    leadSessionId: string;
    sourceSessionId?: string;
  }): Promise<void>;
  prepareCompanionCollabContext?(params: {
    leadSessionId: string;
    leadBotId: string;
    sourceSessionId: string;
    initialGoal?: string;
    workerLabel?: string;
  }): Promise<{ workerContextHandoff?: string; clearOnRollback?: () => void } | null>;
}

function parseWorkerModelGroup(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > MODEL_GROUP_LIMITS.id) {
    throwIpcError('INVALID_PARAMS', 'modelGroup must be a model group id');
  }
  return value.trim();
}

export function registerOrcaTeamUiHandlers(registry: IpcHandlerRegistry, deps: OrcaTeamUiDeps): void {
  registry.handle(
    MAKER_INVOKE.SESSION_ENABLE_ORCA,
    async (_e, leadSessionId: unknown, opts: unknown) => {
      if (typeof leadSessionId !== 'string')
        throwIpcError('INVALID_PARAMS', 'leadSessionId required');
      const body = (opts ?? {}) as {
        modelGroup?: unknown;
        workerAgent?: unknown;
        delegateTask?: unknown;
        role?: unknown;
        label?: unknown;
        model?: unknown;
        effort?: unknown;
        fast?: unknown;
        providerId?: unknown;
        workerPermissionMode?: unknown;
        deferDelegateTask?: unknown;
        executionDeviceId?: unknown;
        workingDir?: unknown;
        worktree?: unknown;
        projectPath?: unknown;
        workerDialogue?: unknown;
        agentDeviceId?: unknown;
        botId?: unknown;
        leadBotId?: unknown;
        sourceSessionId?: unknown;
        carrySourceContext?: unknown;
      };
      const workerAgent: EngineKind =
        body.workerAgent === 'codex' ? 'codex'
          : body.workerAgent === 'pi' ? 'pi'
            : body.workerAgent === 'acp' ? 'acp' : 'claude-code';
      const delegateTask = typeof body.delegateTask === 'string' ? body.delegateTask : undefined;
      const botId = typeof body.botId === 'string' && body.botId.trim().length > 0 ? body.botId.trim() : undefined;
      const leadBotId = typeof body.leadBotId === 'string' && body.leadBotId.trim().length > 0 ? body.leadBotId.trim() : undefined;
      const sourceSessionId = typeof body.sourceSessionId === 'string' && body.sourceSessionId.trim().length > 0 ? body.sourceSessionId.trim() : undefined;
      const carrySourceContext = body.carrySourceContext !== false;
      if (
        body.workerPermissionMode !== undefined &&
        !isOrcaWorkerPermissionMode(body.workerPermissionMode)
      ) {
        throwIpcError('INVALID_PARAMS', 'workerPermissionMode must be auto or bypassPermissions');
      }
      if (body.deferDelegateTask !== undefined && typeof body.deferDelegateTask !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'deferDelegateTask must be a boolean');
      }
      const project = await deps.projectOptions(_e, leadSessionId, body);
      let linkedLeadBot = false;
      if (leadBotId && deps.linkBotToCollabSession) {
        const linked = await deps.linkBotToCollabSession(leadBotId, leadSessionId);
        if (!linked) {
          throwIpcError('NOT_FOUND', `companion ${leadBotId} not found or inactive`);
        }
        linkedLeadBot = true;
      }
      let companionContext: { workerContextHandoff?: string; clearOnRollback?: () => void } | null = null;
      if (leadBotId && sourceSessionId && carrySourceContext && deps.prepareCompanionCollabContext) {
        companionContext = await deps.prepareCompanionCollabContext({
          leadSessionId,
          leadBotId,
          sourceSessionId,
          initialGoal: delegateTask,
          workerLabel:
            typeof body.role === 'string' && body.role.trim()
              ? body.role.trim()
              : typeof body.label === 'string' && body.label.trim()
                ? body.label.trim()
                : undefined,
        }).catch(() => null);
      }
      let result: unknown;
      try {
        result = await deps.enableOrca(leadSessionId, {
          ...project.fields,
          workerAgent,
          delegateTask,
          role: typeof body.role === 'string' ? body.role : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          model: typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : undefined,
          modelGroup: parseWorkerModelGroup(body.modelGroup),
          effort: typeof body.effort === 'string' ? (body.effort as OrcaWorkerEffort) : undefined,
          fast: (typeof body.fast === 'boolean' || body.fast === 'ultrafast') ? body.fast : undefined,
          providerId:
            typeof body.providerId === 'string' && body.providerId.trim().length > 0
              ? body.providerId.trim()
              : undefined,
          workerPermissionMode: body.workerPermissionMode,
          deferDelegateTask: body.deferDelegateTask,
          ...(botId ? { botId } : {}),
          ...(companionContext?.workerContextHandoff
            ? { sourceContextHandoff: companionContext.workerContextHandoff }
            : {}),
          ...(typeof body.executionDeviceId === 'string' && body.executionDeviceId.trim()
            ? {
                executionDeviceId: body.executionDeviceId.trim(),
                ...(typeof body.workingDir === 'string' && body.workingDir.trim()
                  ? { workingDir: body.workingDir.trim() }
                  : {}),
              }
            : {}),
          ...pickWorkerAgentDeviceId(body.agentDeviceId),
        });
      } catch (err) {
        companionContext?.clearOnRollback?.();
        if (linkedLeadBot) {
          await deps.unlinkBotCollabSession?.(leadSessionId).catch(() => undefined);
        }
        throw err;
      }
      if (leadBotId && deps.recordBotCollabLead) {
        void deps.recordBotCollabLead(leadBotId, leadSessionId).catch(() => undefined);
      } else if (sourceSessionId) {
        void deps.recordBotCreatedTask?.(sourceSessionId, leadSessionId).catch(() => undefined);
      }
      if (leadBotId && deps.notifyBotStartedCollab) {
        void deps.notifyBotStartedCollab({
          botId: leadBotId,
          leadSessionId,
          sourceSessionId,
        }).catch(() => undefined);
      }
      await project.remember();
      return result;
    },
  );

  registry.handle(
    MAKER_INVOKE.WORKER_DISPATCH_UI_ASSIGNMENT,
    async (
      _e,
      leadSessionId: unknown,
      workerSessionId: unknown,
      initialTask: unknown,
      snapshotBeforeMs: unknown,
      waitForLeadHistory: unknown,
    ) => {
      if (typeof leadSessionId !== 'string' || leadSessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'leadSessionId required');
      }
      if (typeof workerSessionId !== 'string' || workerSessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'workerSessionId required');
      }
      if (typeof initialTask !== 'string' || initialTask.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'initialTask required');
      }
      if (
        typeof snapshotBeforeMs !== 'number' ||
        !Number.isFinite(snapshotBeforeMs) ||
        snapshotBeforeMs < 0
      ) {
        throwIpcError('INVALID_PARAMS', 'snapshotBeforeMs must be a non-negative number');
      }
      if (typeof waitForLeadHistory !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'waitForLeadHistory must be a boolean');
      }
      const { assertCurrent } = await deps.captureAuthority();
      if (waitForLeadHistory) {
        const queryable = await deps.waitForLeadHistory(
          leadSessionId,
          snapshotBeforeMs,
        );
        if (!queryable) {
          throwIpcError(
            'PRECONDITION_FAILED',
            'Lead input was not queryable before the UI assignment deadline',
          );
        }
      }
      return deps.runAssignmentOnce(
        { leadSessionId, workerSessionId, snapshotBeforeMs },
        async () => {
          const result = await deps.sendToWorker({
            callerLeadSessionId: leadSessionId,
            targetSessionId: workerSessionId,
            message: deps.isRemoteWorker?.(workerSessionId)
              ? initialTask.trim()
              : buildUiAssignmentInitialTask({
                  leadSessionId,
                  initialTask: initialTask.trim(),
                  snapshotBeforeMs,
                }),
          }, assertCurrent);
          if (!result.ok) throwOrcaServiceFailure(result);
          return result;
        },
      );
    },
  );

  registry.handle(MAKER_INVOKE.SESSION_DISABLE_ORCA, async (_e, leadSessionId: unknown) => {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    return deps.disableOrca(leadSessionId);
  });

  registry.handle(MAKER_INVOKE.WORKER_CREATE, async (_e, body: unknown) => {
    const b = body as Record<string, unknown> | null | undefined;
    if (!b || typeof b.leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    if (typeof b.role !== 'string' || b.role.length < 1 || b.role.length > 32)
      throwIpcError('INVALID_PARAMS', 'role must be 1-32 chars');
    if (typeof b.label !== 'string') throwIpcError('INVALID_PARAMS', 'label required');
    const label = normalizeOrcaWorkerLabel(b.label);
    if (!label.ok) throwIpcError('INVALID_PARAMS', label.message);
    const agent =
      b.agent === 'codex'
        ? ('codex' as const)
        : b.agent === 'pi'
          ? ('pi' as const)
          : b.agent === 'acp'
            ? ('acp' as const)
            : ('claude-code' as const);
    const model = typeof b.model === 'string' && b.model.length > 0 ? b.model : undefined;
    if (
      b.workerPermissionMode !== undefined &&
      !isOrcaWorkerPermissionMode(b.workerPermissionMode)
    ) {
      throwIpcError('INVALID_PARAMS', 'workerPermissionMode must be auto or bypassPermissions');
    }
    const project = await deps.projectOptions(_e, b.leadSessionId, b);
    await deps.assertLead(b.leadSessionId);
    const result = await deps.createWorker({
      ...project.fields,
      leadSessionId: b.leadSessionId,
      role: b.role,
      agent,
      model,
      modelGroup: parseWorkerModelGroup(b.modelGroup),
      effort: typeof b.effort === 'string' ? (b.effort as OrcaWorkerEffort) : undefined,
      fast: (typeof b.fast === 'boolean' || b.fast === 'ultrafast') ? b.fast : undefined,
      providerId:
        typeof b.providerId === 'string' && b.providerId.trim().length > 0
          ? b.providerId.trim()
          : undefined,
      workerPermissionMode: b.workerPermissionMode,
      ...(b.followsWorkerPermissionDefault === true ? { followsWorkerPermissionDefault: true as const } : {}),
      label: label.value,
      initialTask:
        typeof b.initialTask === 'string' && b.initialTask.length > 0 ? b.initialTask : undefined,
      ...(typeof b.botId === 'string' && b.botId.trim().length > 0 ? { botId: b.botId.trim() } : {}),
      ...(typeof b.executionDeviceId === 'string' && b.executionDeviceId.trim()
        ? {
            executionDeviceId: b.executionDeviceId.trim(),
            ...(typeof b.workingDir === 'string' && b.workingDir.trim()
              ? { workingDir: b.workingDir.trim() }
              : {}),
          }
        : {}),
      ...pickWorkerAgentDeviceId(b.agentDeviceId),
    });
    if (!result.ok) throwOrcaServiceFailure(result);
    await project.remember();
    return {
      ok: true,
      workerId: result.workerId,
      workerSessionId: result.workerSessionId,
      softLimitExceeded: result.softLimitExceeded,
      ...(result.dispatched !== undefined ? { dispatched: result.dispatched } : {}),
      ...(result.dispatchOutcome ? { dispatchOutcome: result.dispatchOutcome } : {}),
    };
  });

  registry.handle(MAKER_INVOKE.WORKER_LIST, async (_e, leadSessionId: unknown) => {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    return deps.listWorkersByLead(leadSessionId);
  });

  registry.handle(MAKER_INVOKE.WORKER_SWITCH_FOCUS, async (_e, body: unknown) => {
    const b = body as Record<string, unknown> | null | undefined;
    if (!b || typeof b.leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    if (typeof b.workerIdOrLabel !== 'string')
      throwIpcError('INVALID_PARAMS', 'workerIdOrLabel required');

    if (deps.switchFocus) {
      const result = await deps.switchFocus(b.leadSessionId, b.workerIdOrLabel);
      if (!result.ok) throwOrcaServiceFailure(result);
      return result;
    }
    const workers = await deps.listWorkersByLead(b.leadSessionId);
    const target = findFocusTargetWorker(workers, b.workerIdOrLabel);
    if (!target) throwIpcError('WORKER_NOT_FOUND', `no worker matching "${b.workerIdOrLabel}"`);

    const access = getDeviceLinkInvokeContext()?.assertOrcaMemberAccess;
    if (access) {
      await deps.setWorkerFocus(target.teamId, target.id, b.leadSessionId, access);
      publishMemberChange(deps.broadcastWorkerChanged, b.leadSessionId);
      access();
    } else await deps.setWorkerFocus(target.teamId, target.id);

    if (target.status === 'idle') {
      if (access) {
        access();
        deps.resumeFocusedWorker(target, access);
      } else {
        deps.resumeFocusedWorker(target);
      }
    }

    if (!access) publishMemberChange(deps.broadcastWorkerChanged, b.leadSessionId);
    return { ok: true, workerId: target.id };
  });

  registry.handle(MAKER_INVOKE.TEAM_END, async (_e, leadSessionId: unknown) => {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    const result = await deps.disableOrca(leadSessionId);
    deps.broadcastWorkerChanged(leadSessionId);
    return result;
  });
}
