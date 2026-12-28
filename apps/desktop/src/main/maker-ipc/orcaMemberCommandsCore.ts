import { normalizeOrcaRemoteWorkerWorkingDir } from '@cindy/device-link';
import type { EngineKind } from '@cindy/maker-core';
import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isOrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';
import { createLogger } from '../logger.js';
import { MODEL_GROUP_LIMITS } from '../../shared/modelGroups.js';
import type { OrcaEnableTeamParams, OrcaLifecycleService } from './orcaLifecycleService.js';
import type { OrcaTeamService, OrcaWorkerEffort } from './orcaTeamService.js';
import { pickWorkerAgentDeviceId } from './orcaWorkerCreationService.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';
import { buildUiAssignmentInitialTask } from './orcaUiAssignment.js';
import type { createOrcaUiAssignmentDispatchClaims } from './orcaUiAssignmentHistoryGate.js';


export interface OrcaMemberCommandPorts {
  projectOptions(event: unknown, leadSessionId: string, body: Record<string, unknown>): Promise<{
    fields: Partial<Pick<OrcaEnableTeamParams, 'workingDir' | 'worktree' | 'workerDialogue'>>;
    remember(check?: () => void): Promise<void>;
  }>;
  assertLead(leadSessionId: string): Promise<EngineKind | undefined>;
  enableOrca(leadSessionId: string, opts: Omit<OrcaEnableTeamParams, 'leadSessionId'>, check?: () => void): Promise<unknown>;
  disableOrca(leadSessionId: string, check?: () => void): Promise<{ ok: true }>;
  createWorker: OrcaLifecycleService['createWorker'];
  sendToWorker: OrcaTeamService['sendToWorker'];
  captureAuthority(): Promise<{ assertCurrent(): Promise<void> }>;
  waitForLeadHistory(leadSessionId: string, snapshotBeforeMs: number): Promise<boolean>;
  runAssignmentOnce: ReturnType<typeof createOrcaUiAssignmentDispatchClaims>['runOnce'];
  isRemoteWorker?(workerSessionId: string): boolean;
  linkBotToCollabSession?(botId: string, sessionId: string, check?: () => void): Promise<boolean>;
  unlinkBotCollabSession?(sessionId: string): Promise<void>;
  recordBotCreatedTask?(sourceSessionId: string, createdSessionId: string, check?: () => void): Promise<void>;
  recordBotCollabLead?(leadBotId: string, leadSessionId: string, check?: () => void): Promise<void>;
  notifyBotStartedCollab?(params: {
    botId: string;
    leadSessionId: string;
    sourceSessionId?: string;
  }, check?: () => void): Promise<void>;
  prepareCompanionCollabContext?(params: {
    leadSessionId: string;
    leadBotId: string;
    sourceSessionId: string;
    initialGoal?: string;
    workerLabel?: string;
  }, check?: () => void): Promise<{ workerContextHandoff?: string; clearOnRollback?: () => void } | null>;
}

function parseWorkerModelGroup(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > MODEL_GROUP_LIMITS.id) {
    throwIpcError('INVALID_PARAMS', 'modelGroup must be a model group id');
  }
  return value.trim();
}

function workerEngine(value: unknown): EngineKind {
  return value === 'codex' || value === 'pi' || value === 'acp' ? value : 'claude-code';
}

function trimmed(value: unknown) {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function workerWorkingDir(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeOrcaRemoteWorkerWorkingDir(value);
  return normalized || undefined;
}

const log = createLogger('orca-worker-create-commands');

function workerRouting(body: Record<string, unknown>) {
  const executionDeviceId = trimmed(body.executionDeviceId);
  const workingDir = workerWorkingDir(body.workingDir);
  const modelGroup = parseWorkerModelGroup(body.modelGroup);
  const routeTaskEffort = body.routeTaskEffort;
  const validRouteTaskEffort = routeTaskEffort === null || typeof routeTaskEffort === 'string';
  if (modelGroup && routeTaskEffort !== undefined && !validRouteTaskEffort) {
    log.debug('Ignoring invalid Worker route task effort');
  }
  return {
    ...(modelGroup && validRouteTaskEffort ? { routeTaskEffort } : {}),
    modelGroup,
    effort: typeof body.effort === 'string' ? body.effort as OrcaWorkerEffort : undefined,
    fast: typeof body.fast === 'boolean' ? body.fast : body.fast === 'ultrafast' ? 'ultrafast' as const : undefined,
    ...(body.carriedFast === true || body.carriedFast === 'ultrafast' ? { carriedFast: body.carriedFast as true | 'ultrafast' } : {}),
    providerId: trimmed(body.providerId),
    ...(executionDeviceId ? { executionDeviceId, ...(workingDir ? { workingDir } : {}) } : {}),
    ...pickWorkerAgentDeviceId(body.agentDeviceId),
  };
}

export function createOrcaMemberCommands(deps: OrcaMemberCommandPorts, check?: () => void) {
  const guard: [() => void] | [] = check ? [check] : [];
  async function enable(event: unknown, leadSessionId: unknown, opts: unknown) {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    const body = (opts ?? {}) as Record<string, unknown>;
    const workerAgent = workerEngine(body.workerAgent);
    const delegateTask = typeof body.delegateTask === 'string' ? body.delegateTask : undefined;
    const botId = trimmed(body.botId);
    const leadBotId = trimmed(body.leadBotId);
    const sourceSessionId = trimmed(body.sourceSessionId);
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
    const project = await deps.projectOptions(event, leadSessionId, body);
    check?.();
    let linkedLeadBot = false;
    if (leadBotId && deps.linkBotToCollabSession) {
      const linked = await deps.linkBotToCollabSession(leadBotId, leadSessionId, ...guard);
      if (!linked) {
        throwIpcError('NOT_FOUND', `companion ${leadBotId} not found or inactive`);
      }
      linkedLeadBot = true;
    }
    let companionContext: { workerContextHandoff?: string; clearOnRollback?: () => void } | null = null;
    if (leadBotId && sourceSessionId && carrySourceContext && deps.prepareCompanionCollabContext) {
      check?.();
      companionContext = await deps.prepareCompanionCollabContext({
        leadSessionId,
        leadBotId,
        sourceSessionId,
        initialGoal: delegateTask,
        workerLabel: trimmed(body.role) ?? trimmed(body.label),
      }, ...guard).catch(() => null);
    }
    let result: unknown;
    try {
      check?.();
      result = await deps.enableOrca(leadSessionId, {
        ...project.fields,
        workerAgent,
        delegateTask,
        role: typeof body.role === 'string' ? body.role : undefined,
        label: typeof body.label === 'string' ? body.label : undefined,
        model: trimmed(body.model),
        ...workerRouting(body),
        workerPermissionMode: body.workerPermissionMode,
        deferDelegateTask: body.deferDelegateTask,
        ...(botId ? { botId } : {}),
        ...(companionContext?.workerContextHandoff
          ? { sourceContextHandoff: companionContext.workerContextHandoff }
          : {}),
      }, ...guard);
    } catch (err) {
      check?.();
      companionContext?.clearOnRollback?.();
      if (linkedLeadBot) {
        await deps.unlinkBotCollabSession?.(leadSessionId).catch(() => undefined);
      }
      throw err;
    }
    check?.();
    const pending: Promise<void>[] = [];
    if (leadBotId && deps.recordBotCollabLead) {
      pending.push(deps.recordBotCollabLead(leadBotId, leadSessionId, ...guard).catch(() => undefined));
    } else if (sourceSessionId && deps.recordBotCreatedTask) {
      pending.push(deps.recordBotCreatedTask(sourceSessionId, leadSessionId, ...guard).catch(() => undefined));
    }
    if (leadBotId && deps.notifyBotStartedCollab) {
      check?.();
      pending.push(deps.notifyBotStartedCollab({
        botId: leadBotId,
        leadSessionId,
        sourceSessionId,
      }, ...guard).catch(() => undefined));
    }
    if (check) await Promise.all(pending);
    check?.();
    await project.remember(...guard);
    return result;
  }

  async function dispatch(leadSessionId: unknown, workerSessionId: unknown, initialTask: unknown, snapshotBeforeMs: unknown, waitForLeadHistory: unknown) {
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
        check?.();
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
        }, check ? async () => { await assertCurrent(); check(); } : assertCurrent);
        if (!result.ok) throwOrcaServiceFailure(result);
        return result;
      },
    );
  }

  async function disable(leadSessionId: unknown) {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    check?.();
    return deps.disableOrca(leadSessionId, ...guard);
  }

  async function create(event: unknown, body: unknown) {
    const b = body as Record<string, unknown> | null | undefined;
    if (!b || typeof b.leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    if (typeof b.role !== 'string' || b.role.length < 1 || b.role.length > 32)
      throwIpcError('INVALID_PARAMS', 'role must be 1-32 chars');
    if (typeof b.label !== 'string') throwIpcError('INVALID_PARAMS', 'label required');
    const label = normalizeOrcaWorkerLabel(b.label);
    if (!label.ok) throwIpcError('INVALID_PARAMS', label.message);
    const agent = workerEngine(b.agent);
    const model = typeof b.model === 'string' && b.model.length > 0 ? b.model : undefined;
    if (
      b.workerPermissionMode !== undefined &&
      !isOrcaWorkerPermissionMode(b.workerPermissionMode)
    ) {
      throwIpcError('INVALID_PARAMS', 'workerPermissionMode must be auto or bypassPermissions');
    }
    const project = await deps.projectOptions(event, b.leadSessionId, b);
    await deps.assertLead(b.leadSessionId);
    check?.();
    const result = await deps.createWorker({
      ...project.fields,
      leadSessionId: b.leadSessionId,
      role: b.role,
      agent,
      model,
      ...workerRouting(b),
      workerPermissionMode: b.workerPermissionMode,
      ...(b.followsWorkerPermissionDefault === true ? { followsWorkerPermissionDefault: true as const } : {}),
      label: label.value,
      initialTask:
        typeof b.initialTask === 'string' && b.initialTask.length > 0 ? b.initialTask : undefined,
      ...(typeof b.botId === 'string' && b.botId.trim().length > 0 ? { botId: b.botId.trim() } : {}),
    }, ...guard);
    if (!result.ok) throwOrcaServiceFailure(result);
    check?.();
    await project.remember(...guard);
    return {
      ok: true,
      workerId: result.workerId,
      workerSessionId: result.workerSessionId,
      softLimitExceeded: result.softLimitExceeded,
      ...(result.dispatched !== undefined ? { dispatched: result.dispatched } : {}),
      ...(result.dispatchOutcome ? { dispatchOutcome: result.dispatchOutcome } : {}),
    };
  }

  return { enable, dispatch, disable, create };
}
