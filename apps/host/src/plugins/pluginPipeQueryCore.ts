import {
  ghostDeclaresHiddenTasks,
  ghostInstallApprovalToken,
  type GhostCindyPreferenceResult,
  type GhostControlPointInfo,
  type GhostPipeCompanionsChanged,
  type GhostResourceUsageResult,
  type InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import type {
  PluginCompanion,
  PluginCompanionAnswer,
  PluginCompanionAvatar,
  PluginCompanionHistory,
  PluginCompanionInteractionDetail,
  PluginCompanionReply,
} from '../../../desktop/src/shared/pluginCompanions.js';
import type { PluginObserveTask, PluginSessionStatus } from '../../../desktop/src/shared/pluginObserve.js';
import { pluginTargetWorktreeStatus } from '../../../desktop/src/shared/pluginTargets.js';
import type {
  PluginTargetCandidate,
  PluginTargetKind,
  PluginTargetRef,
  PluginTargetRequest,
  PluginTargetView,
} from '../../../desktop/src/shared/pluginTargets.js';
import type { PluginPageTaskView, PluginTaskErrorDetails, PluginTaskPermissionMode, PluginTaskRequest, PluginTaskResult, PluginTaskRun, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { pluginTaskCreatePermissionModes, pluginTaskErrorDetails } from '../../../desktop/src/shared/pluginTasks.js';
import { getGhostControlPointInfo } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import {
  orgImProviderOf,
  readOrgImStatus,
  type readRegisteredOrgImLane,
} from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import {
  createCompanionWatchHub,
  handlePluginCompanionRequest,
  type PluginCompanionAdapter,
} from '../../../desktop/src/main/cindy-brain/pluginCompanionSlot.js';
import {
  handlePluginObserveRequest,
  type PluginObserveAdapter,
} from '../../../desktop/src/main/cindy-brain/pluginObserveSlot.js';
import type { PluginTargetStore } from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import {
  hasPluginCompanionsApproval,
  hasPluginHostToolGroupApproval,
  hasPluginObserveApproval,
  hasPluginTargetApproval,
  hasPluginTaskApproval,
  pluginCapabilityApproval,
  type PluginTaskCapability,
} from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { validPluginTaskRequest } from '../../../desktop/src/main/cindy-brain/taskSlot.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostPluginCapabilityConsent } from './pluginCapabilityConsentCore.js';
import type { HostPluginHostRequests } from './pluginHostRequestCore.js';
import type { HostPluginImProjectRequest } from './pluginImProjectsCore.js';
import { HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE, hostPluginInvocationRefusal } from './pluginInvocationGateCore.js';

export const HOST_PLUGIN_TASK_OPERATIONS = [
  'capabilities',
  'list',
  'get',
  'getRun',
  'listRuns',
  'readMessages',
  'setHidden',
] as const;

const IM_LANE_TASK_KINDS: ReadonlySet<string> = new Set([
  'listBindings', 'setPairingCandidates', 'reportStatus', 'ensureLane', 'listLanes', 'archiveLane', 'resetLane', 'setLaneModel',
]);

export interface HostPluginPipeQueryContext {
  isLive(): boolean;
  canWrite(): boolean;
  isDbOwnerCurrent(): boolean;
  isBoundaryPending(): boolean;
}

export interface HostPluginPipeObservePorts {
  selfDeviceId?(): string | null;
  projectTasks(project: string, assertAuthorized: () => void): Promise<PluginObserveTask[]>;
  sessionStatus(ids: string[], assertAuthorized: () => void): Promise<PluginSessionStatus[]>;
  remoteSessionStatus?(ids: string[], deviceId: string, guard: () => void): Promise<PluginSessionStatus[]>;
  openTask?(taskId: string, guard: () => void): Promise<void>;
  openSession?(sessionId: string, guard: () => void): Promise<void>;
}

export interface HostPluginPipeCompanionsPorts {
  list(assertAuthorized: () => void): Promise<PluginCompanion[]>;
  avatar(companionId: string, assertAuthorized: () => void): Promise<PluginCompanionAvatar>;
  reply(companionId: string, assertAuthorized: () => void): Promise<PluginCompanionReply | null>;
  history(companionId: string, limit: number, assertAuthorized: () => void): Promise<PluginCompanionHistory | null>;
  interaction?(companionId: string, ref: string, assertAuthorized: () => void): Promise<PluginCompanionInteractionDetail>;
  open?(companionId: string, ref: string | undefined, assertAuthorized: () => void): Promise<void>;
  answer?(
    ghostId: string,
    companionId: string,
    ref: string,
    answer: PluginCompanionAnswer,
    assertWritable: () => void,
  ): Promise<{ answered: boolean }>;
}

export interface HostPluginPipeTargetsPorts {
  store(assertAuthorized: () => void): PluginTargetStore;
  candidates(kind: PluginTargetKind, assertAuthorized: () => void): Promise<PluginTargetCandidate[]>;
  targetForSession(sessionId: string, assertAuthorized: () => void): Promise<PluginTargetRef>;
  session(kind: 'task' | 'bot', id: string, assertAuthorized: () => void): Promise<string>;
  deliverySettled?(taskId: string, clientId: string, assertAuthorized: () => void): Promise<boolean>;
  deliver?(pluginId: string, request: PluginTargetRequest, assertAuthorized: () => void, canWrite: () => boolean): Promise<unknown>;
  delegationExecution?(): boolean;
}

export interface HostPluginPipeTasksPorts {
  canDispatch?(): boolean;
  dispatch?(pluginId: string, request: Extract<PluginTaskRequest, { kind: 'send' | 'cancel' }>,
    check: () => void): Promise<PluginTaskRun>;
  canCreate?(): boolean;
  createPermissionModes?(pluginId: string): readonly PluginTaskPermissionMode[];
  create?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'create' }>,
    check: () => void,
  ): Promise<PluginTaskView>;
  canAutoTitle?(): boolean;
  list(
    pluginId: string,
    after: string | undefined,
    limit: number | undefined,
    assertAuthorized: () => void,
  ): Promise<{ items: PluginTaskView[]; nextCursor: string | null }>;
  get(pluginId: string, taskId: string, assertAuthorized: () => void): Promise<PluginTaskView>;
  canWriteAccess?(): boolean;
  canFullAccessWriteRequest?(): boolean;
  requestWriteAccess?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'requestWriteAccess' }>,
    assertWritable: () => void,
  ): Promise<{ granted: false } | { granted: true; task: PluginTaskView }>;
  canTeam?(): boolean;
  canReadTeam?(): boolean;
  startTeam?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'startTeam' }>,
    assertWritable: () => void,
  ): Promise<unknown>;
  setTeamPlan?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'setTeamPlan' }>,
    assertWritable: () => void,
  ): Promise<unknown>;
  getTeam?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'getTeam' }>,
    assertAuthorized: () => void,
  ): Promise<unknown>;
  releaseWorker?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'releaseWorker' }>,
    assertWritable: () => void,
  ): Promise<unknown>;
  getRun(pluginId: string, runId: string, assertAuthorized: () => void, allowPreview?: () => boolean): Promise<PluginTaskRun>;
  listRuns(
    pluginId: string,
    taskId: string,
    after: string | undefined,
    limit: number | undefined,
    assertAuthorized: () => void,
  ): Promise<{ items: PluginTaskRun[]; nextCursor: string | null }>;
  readMessages(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'readMessages' }>,
    assertAuthorized: () => void,
  ): Promise<{ progressForRun?: string; items: Array<{ id: string; role: string; content: unknown; createdAt: number }>; nextCursor: string | null }>;
  setHidden(
    pluginId: string,
    taskId: string,
    hidden: boolean,
    assertWritable: () => void,
  ): Promise<PluginTaskView>;
  models?(pluginId: string, assertAuthorized: () => void): Promise<unknown>;
  canSetModel?(): boolean;
  canPluginDefaultModel?(): boolean;
  canRunPreview?(): boolean;
  setModel?(pluginId: string, request: Extract<PluginTaskRequest, { kind: 'setModel' }>, assertWritable: () => void): Promise<unknown>;
  canOpen?(): boolean;
  open?(pluginId: string, taskId: string, assertAuthorized: () => void): Promise<unknown>;
  canArchive?(): boolean;
  archive?(pluginId: string, taskId: string, assertWritable: () => void): Promise<PluginTaskView>;
  canImProjects?(): boolean;
  imProject?(pluginId: string, request: HostPluginImProjectRequest, check: () => void): Promise<unknown>;
  canRestoreImProject?(): boolean;
  canPage?(): boolean;
  page?(
    pluginId: string,
    request: Extract<PluginTaskRequest, { kind: 'createPage' | 'updatePage' }>,
    assertWritable: () => void,
  ): Promise<PluginPageTaskView>;
}

export interface HostPluginPipeQueryPorts {
  getGhost(id: string): InstalledGhost | null;
  invocationsCarried?(): boolean;
  availableGhosts(): readonly InstalledGhost[];
  readOrgImLane: typeof readRegisteredOrgImLane;
  sendToPlugin(id: string, payload: GhostPipeCompanionsChanged): boolean;
  hostRequests: HostPluginHostRequests;
  observe: HostPluginPipeObservePorts;
  companions: HostPluginPipeCompanionsPorts;
  targets: HostPluginPipeTargetsPorts;
  tasks: HostPluginPipeTasksPorts;
  consent?: HostPluginCapabilityConsent;
}

export interface HostPluginPipeQueries {
  flushTaskWrites?(id?: string): Promise<unknown> | undefined;
  canPluginDefaultModel?(): boolean;
  handleHostRequest(id: string, payload: unknown, ctx: HostPluginPipeQueryContext, signal: AbortSignal): unknown;
  handleObserveRequest(id: string, payload: unknown, ctx: HostPluginPipeQueryContext): Promise<unknown>;
  handleCompanionsRequest(id: string, payload: unknown, ctx: HostPluginPipeQueryContext): Promise<unknown>;
  handleTargetsRequest(id: string, payload: unknown, ctx: HostPluginPipeQueryContext): Promise<unknown>;
  handleTasksRequest(id: string, payload: unknown, ctx: HostPluginPipeQueryContext): Promise<PluginTaskResult>;
  mediaWaitSignal(id: string): AbortSignal;
  cancelMediaPreferences(id: string): void;
  revalidate(): void;
  invalidateCompanions(): void;
  pause(): void;
  close(): void;
}

const TARGET_ERROR_CODES = new Set([
  'PERMISSION_DENIED',
  'UNSUPPORTED_CAPABILITY',
  'HOST_NOT_READY',
  'INVALID_PARAMS',
  'INVALID_ATTACHMENTS',
  'INVALID_INVOCATION',
  'TASK_BUSY',
  'TARGET_UNAVAILABLE',
  'SUPERSEDED',
  'REQUEST_KEY_CONFLICT',
  'DELIVERY_UNCERTAIN',
  'DELIVERY_REJECTED',
  'STALE_REVISION',
  'ROUTE_UNAVAILABLE',
  'WORKTREE_UNAVAILABLE',
]);

function targetFailure(error: unknown) {
  const rawCode = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : '');
  const code = TARGET_ERROR_CODES.has(String(rawCode)) ? String(rawCode) : 'HOST_NOT_READY';
  return structuredFailure(code, code, code === 'TASK_BUSY', pluginTaskErrorDetails(error));
}

const TARGET_KINDS: readonly PluginTargetKind[] = ['project', 'task', 'bot'];

function isTargetKeyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\0');
}

function isTargetRef(value: unknown): value is PluginTargetRef {
  const target = value as PluginTargetRef | null;
  return Boolean(
    target
    && TARGET_KINDS.includes(target.kind)
    && typeof target.id === 'string'
    && target.id.length > 0
    && target.id.length <= 4096
    && !target.id.includes('\0'),
  );
}

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function structuredFailure(code: string, message = code, retryable = false, details: PluginTaskErrorDetails = {}) {
  return { ok: false as const, error: { code, message, retryable, ...details } };
}

export function createHostPluginPipeQueryCore(ports: HostPluginPipeQueryPorts): HostPluginPipeQueries {
  let disposed = false;
  const mediaPreferences = new Map<string, AbortController>();
  const mediaWaitSignal = (id: string) => {
    let lifecycle = mediaPreferences.get(id);
    if (!lifecycle) {
      lifecycle = new AbortController();
      mediaPreferences.set(id, lifecycle);
    }
    return lifecycle.signal;
  };

  const taskRevisionOf = (id: string): string | null => {
    const ghost = ports.getGhost(id);
    return hasPluginTaskApproval(ghost) && ghost?.approval.state === 'approved' ? ghost.approval.revision : null;
  };
  const targetRevisionOf = (id: string): string | null => {
    const ghost = ports.getGhost(id);
    return hasPluginTargetApproval(ghost) ? taskRevisionOf(id) : null;
  };
  const observeRevisionOf = (id: string): string | null => {
    const ghost = ports.getGhost(id);
    return hasPluginObserveApproval(ghost) ? ghostInstallApprovalToken(ghost!.approval) : null;
  };
  const companionRevisionOf = (id: string): string | null => {
    const ghost = ports.getGhost(id);
    return hasPluginCompanionsApproval(ghost) ? ghostInstallApprovalToken(ghost!.approval) : null;
  };
  const consentWaits = new Set<{ isCurrent: () => boolean; release: AbortController }>();
  const releaseConsentWaits = (stale: (isCurrent: () => boolean) => boolean) => {
    for (const wait of consentWaits) if (stale(wait.isCurrent)) wait.release.abort();
  };
  const consented = async (id: string, ctx: HostPluginPipeQueryContext, capabilities: readonly PluginTaskCapability[]) => {
    for (const capability of capabilities) {
      if (pluginCapabilityApproval(capability)(ports.getGhost(id))) continue;
      const isCurrent = () => !disposed && !ctx.isBoundaryPending() && ctx.canWrite() && ctx.isDbOwnerCurrent();
      if (!ports.consent || !isCurrent()) return false;
      const wait = { isCurrent, release: new AbortController() };
      consentWaits.add(wait);
      try {
        if (!await ports.consent.ensure(id, capability, isCurrent, wait.release.signal)) return false;
      } finally {
        consentWaits.delete(wait);
      }
    }
    return true;
  };

  const watchChecks = new Map<string, () => void>();
  const watchHub = createCompanionWatchHub({
    approved(ghostId) {
      const check = watchChecks.get(ghostId);
      if (!check) return false;
      try {
        check();
        return true;
      } catch {
        watchChecks.delete(ghostId);
        return false;
      }
    },
    send(ghostId, payload) {
      const sent = ports.sendToPlugin(ghostId, payload);
      if (!sent) watchChecks.delete(ghostId);
      return sent;
    },
  });

  function handleHostRequest(
    id: string,
    payload: unknown,
    ctx: HostPluginPipeQueryContext,
    signal: AbortSignal,
  ): { ok: true; points: GhostControlPointInfo[] } | ReturnType<typeof readOrgImStatus> | { ok: false; errorCode: string }
    | Promise<GhostCindyPreferenceResult | GhostResourceUsageResult> {
    if (ctx.isBoundaryPending() || !ctx.isLive()) throw codedError('PLUGIN_PAGE_UNAVAILABLE');
    const request = payload as { kind?: unknown; capability?: unknown; mobilePageId?: unknown } | null;
    if (request?.mobilePageId !== undefined) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
    const kind = request?.kind;
    if (kind === 'control-points') {
      return { ok: true, points: getGhostControlPointInfo(ports.availableGhosts(), id) };
    }
    if (kind === 'org-im-status') {
      return readOrgImStatus(payload, ports.readOrgImLane);
    }
    if (kind === 'open-org-im-settings') {
      if (!orgImProviderOf(payload)) return { ok: false, errorCode: 'INVALID_REQUEST' };
      const intent = (payload as { intent?: unknown }).intent;
      if (intent !== undefined && intent !== 'connect') return { ok: false, errorCode: 'INVALID_REQUEST' };
      const ghost = ports.getGhost(id);
      if (!ghost?.enabled || ghost.approval.state !== 'approved') return { ok: false, errorCode: 'PERMISSION_DENIED' };
      return { ok: false, errorCode: 'HOST_NOT_READY' };
    }
    const live = () => !disposed && !ctx.isBoundaryPending() && ctx.isLive() && ctx.isDbOwnerCurrent();
    if (kind === 'cindy-preference') {
      return ports.hostRequests.cindyPreference(
        () => ports.getGhost(id), request?.capability, live, AbortSignal.any([signal, mediaWaitSignal(id)]),
      );
    }
    if (kind === 'resource-usage') return ports.hostRequests.resourceUsage(() => ports.getGhost(id), live);
    throwIpcError('INVALID_PARAMS', '未知的宿主请求类型');
  }

  async function handleObserveRequest(
    id: string,
    payload: unknown,
    ctx: HostPluginPipeQueryContext,
  ): Promise<unknown> {
    if (ports.getGhost(id)?.manifest.agent?.observe !== true) {
      return structuredFailure('PERMISSION_DENIED');
    }
    if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
      return structuredFailure('UNSUPPORTED_CAPABILITY');
    }
    if (!await consented(id, ctx, ['observe'])) return structuredFailure('PERMISSION_DENIED');
    const revision = observeRevisionOf(id);
    if (!revision) return structuredFailure('PERMISSION_DENIED');
    const assertAuthorized = () => {
      if (disposed || ctx.isBoundaryPending() || !ctx.isLive() || !ctx.isDbOwnerCurrent() || observeRevisionOf(id) !== revision) {
        throw codedError('PERMISSION_DENIED');
      }
    };
    const isLocalDevice = (deviceId: string | undefined) =>
      deviceId === undefined || deviceId === 'local' || deviceId === (ports.observe.selfDeviceId?.() ?? null);
    const adapter: PluginObserveAdapter = {
      projectTasks: project => ports.observe.projectTasks(project, assertAuthorized),
      openTask: async (taskId, guard) => {
        guard();
        if (!ports.observe.openTask) throw codedError('UNSUPPORTED_CAPABILITY');
        await ports.observe.openTask(taskId, guard);
      },
      openSession: async (sessionId, deviceId, guard) => {
        guard();
        if (!isLocalDevice(deviceId) || !ports.observe.openSession) throw codedError('UNSUPPORTED_CAPABILITY');
        await ports.observe.openSession(sessionId, guard);
      },
      sessionStatus: async (ids, deviceId, guard) => {
        guard();
        if (isLocalDevice(deviceId)) return await ports.observe.sessionStatus(ids, guard);
        if (!ports.observe.remoteSessionStatus) throw codedError('UNSUPPORTED_CAPABILITY');
        return await ports.observe.remoteSessionStatus(ids, deviceId!, guard);
      },
    };
    return await handlePluginObserveRequest(
      adapter,
      payload,
      assertAuthorized,
      () => hasPluginHostToolGroupApproval(ports.getGhost(id), 'history'),
    );
  }

  async function handleCompanionsRequest(
    id: string,
    payload: unknown,
    ctx: HostPluginPipeQueryContext,
  ): Promise<unknown> {
    if (ports.getGhost(id)?.manifest.agent?.companions !== true) {
      return structuredFailure('PERMISSION_DENIED');
    }
    if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
      return structuredFailure('UNSUPPORTED_CAPABILITY');
    }
    const request = payload as { kind?: unknown } | null;
    const answering = request?.kind === 'answer';
    if (answering && ports.getGhost(id)?.manifest.agent?.targets !== true) {
      return structuredFailure('PERMISSION_DENIED');
    }
    const unsupported = (request?.kind === 'open' && !ports.companions.open) || (answering && !ports.companions.answer);
    if (!unsupported && !await consented(id, ctx, answering ? ['companions', 'tasks', 'targets'] : ['companions'])) {
      return structuredFailure('PERMISSION_DENIED');
    }
    const revision = companionRevisionOf(id);
    const targetRevision = answering ? targetRevisionOf(id) : null;
    if (!revision || (answering && !targetRevision)) {
      return structuredFailure('PERMISSION_DENIED');
    }
    const assertAuthorized = () => {
      if (
        disposed
        || ctx.isBoundaryPending()
        || !ctx.isLive()
        || !ctx.isDbOwnerCurrent()
        || companionRevisionOf(id) !== revision
        || (answering && (!targetRevision || targetRevisionOf(id) !== targetRevision))
      ) {
        throw codedError('PERMISSION_DENIED');
      }
    };
    try { assertAuthorized(); } catch { return structuredFailure('PERMISSION_DENIED'); }
    if (unsupported) {
      return structuredFailure('UNSUPPORTED_CAPABILITY');
    }
    const adapter: PluginCompanionAdapter = {
      list: guard => ports.companions.list(guard),
      avatar: (companionId, guard) => ports.companions.avatar(companionId, guard),
      reply: (companionId, guard) => ports.companions.reply(companionId, guard),
      history: (companionId, limit, guard) => ports.companions.history(companionId, limit, guard),
      open: async (companionId, ref, guard) => {
        guard();
        if (!ports.companions.open) throw codedError('TARGET_UNAVAILABLE');
        await ports.companions.open(companionId, ref, guard);
      },
      interaction: async (companionId, ref, guard) => {
        guard();
        if (!ports.companions.interaction) throw codedError('TARGET_UNAVAILABLE');
        return await ports.companions.interaction(companionId, ref, guard);
      },
      answer: async (companionId, ref, answer, answerCtx) => {
        const assertWritable = () => {
          answerCtx.guard();
          if (!ctx.canWrite()) throw codedError('PERMISSION_DENIED');
        };
        assertWritable();
        if (!ports.companions.answer) throw codedError('TARGET_UNAVAILABLE');
        return await ports.companions.answer(answerCtx.ghostId, companionId, ref, answer, assertWritable);
      },
    };
    const subscriptions = {
      ...watchHub,
      watch(ghostId: string) {
        const subscriptionId = watchHub.watch(ghostId);
        watchChecks.set(ghostId, assertAuthorized);
        return subscriptionId;
      },
      unwatch(ghostId: string, subscriptionId: string) {
        const stopped = watchHub.unwatch(ghostId, subscriptionId);
        if (stopped) watchChecks.delete(ghostId);
        return stopped;
      },
    };
    return await handlePluginCompanionRequest(adapter, subscriptions, payload, {
      ghostId: id,
      assertAuthorized,
    });
  }

  async function handleTargetsRequest(
    id: string,
    payload: unknown,
    ctx: HostPluginPipeQueryContext,
  ): Promise<unknown> {
    const request = payload as { kind?: unknown; mobilePageId?: unknown; delegation?: unknown } | null;
    if (request?.mobilePageId !== undefined) {
      throw new Error('UNSUPPORTED_CAPABILITY');
    }
    if (ports.getGhost(id)?.manifest.agent?.targets !== true) {
      return structuredFailure('PERMISSION_DENIED');
    }
    const invocationRefusal = hostPluginInvocationRefusal(payload, () => (
      !disposed && !ctx.isBoundaryPending() && ctx.isLive() && ctx.isDbOwnerCurrent() && targetRevisionOf(id) !== null
    ), ports.invocationsCarried?.() === true);
    if (invocationRefusal) return structuredFailure(invocationRefusal);
    const delegating = request?.kind === 'send' && request.delegation !== undefined;
    const delegationUnsupported = delegating && ports.targets.delegationExecution?.() !== true;
    if (!delegationUnsupported && !await consented(id, ctx, delegating ? ['tasks', 'targets', 'delegation'] : ['tasks', 'targets'])) {
      return structuredFailure('PERMISSION_DENIED');
    }
    const revision = targetRevisionOf(id);
    if (!revision) return structuredFailure('PERMISSION_DENIED');
    const assertAuthorized = () => {
      if (disposed || ctx.isBoundaryPending() || !ctx.isLive() || !ctx.isDbOwnerCurrent() || targetRevisionOf(id) !== revision) {
        throw codedError('PERMISSION_DENIED');
      }
    };
    if (delegationUnsupported) {
      try { assertAuthorized(); } catch { return structuredFailure('PERMISSION_DENIED'); }
      return structuredFailure('UNSUPPORTED_CAPABILITY');
    }
    if (request?.kind === 'capabilities') {
      try { assertAuthorized(); } catch { return structuredFailure('PERMISSION_DENIED'); }
      return {
        ok: true,
        data: {
          remoteRoutes: false,
          delegation: {
            version: 1,
            execution: ports.targets.delegationExecution?.() === true,
            targetKinds: ['bot'],
            delivery: ['queue'],
            receiptQuery: true,
            settled: true,
          },
        },
      };
    }
    if (request?.kind === 'send' || request?.kind === 'cancel' || (request?.kind === 'get' && ports.targets.deliver)) {
      try { assertAuthorized(); } catch { return structuredFailure('PERMISSION_DENIED'); }
      if (!ports.targets.deliver) return structuredFailure('UNSUPPORTED_CAPABILITY');
      try {
        return { ok: true, data: await ports.targets.deliver(id, payload as PluginTargetRequest, assertAuthorized, ctx.canWrite) };
      } catch (error) {
        return targetFailure(error);
      }
    }
    const targetRequest = payload as PluginTargetRequest | null;
    const resolveTarget = async (target: PluginTargetRef): Promise<PluginTargetView> => {
      const candidates = await ports.targets.candidates(target.kind, assertAuthorized);
      assertAuthorized();
      const found = candidates.find(item => item.id === target.id);
      if (!found) throw codedError('TARGET_UNAVAILABLE');
      return { kind: target.kind, id: found.id, label: found.label, detail: found.detail };
    };
    try {
      assertAuthorized();
      if (!targetRequest || !['list', 'resolve', 'get'].includes(targetRequest.kind)) {
        throw codedError('INVALID_PARAMS');
      }
      if (targetRequest.kind === 'list') {
        if (!TARGET_KINDS.includes(targetRequest.targetKind)) throw codedError('INVALID_PARAMS');
        const candidates = await ports.targets.candidates(targetRequest.targetKind, assertAuthorized);
        assertAuthorized();
        return {
          ok: true,
          data: { targets: candidates.map(item => ({ ...item, kind: targetRequest.targetKind })) },
        };
      }
      if (targetRequest.kind === 'resolve') {
        if (targetRequest.session !== undefined) {
          if (targetRequest.target !== undefined || !isTargetKeyString(targetRequest.session)) {
            throw codedError('INVALID_PARAMS');
          }
          const target = await ports.targets.targetForSession(targetRequest.session, assertAuthorized);
          assertAuthorized();
          const view = await resolveTarget(target);
          if (target.kind === 'bot' && await ports.targets.session('bot', target.id, assertAuthorized) !== targetRequest.session) {
            throw codedError('TARGET_UNAVAILABLE');
          }
          assertAuthorized();
          return { ok: true, data: view };
        }
        if (!isTargetRef(targetRequest.target)) throw codedError('INVALID_PARAMS');
        return { ok: true, data: await resolveTarget(targetRequest.target) };
      }
      if (targetRequest.kind !== 'get') throw codedError('INVALID_PARAMS');
      if (!isTargetKeyString(targetRequest.requestKey)) throw codedError('INVALID_PARAMS');
      const store = ports.targets.store(assertAuthorized);
      const receipt = await store.get(id, targetRequest.requestKey);
      assertAuthorized();
      if (!receipt) return { ok: true, data: { found: false } };
      const settled = Boolean(receipt.terminal) || (
        receipt.status === 'cancelled'
        && (!receipt.taskId || await ports.targets.deliverySettled?.(receipt.taskId, receipt.id, assertAuthorized) === true)
      );
      assertAuthorized();
      return {
        ok: true,
        data: {
          found: true,
          executionId: receipt.id,
          requestKey: receipt.requestKey,
          target: receipt.target,
          taskId: receipt.taskId,
          status: receipt.status,
          delivery: receipt.delivery,
          ...pluginTargetWorktreeStatus(receipt.worktreeBaseStaleReason),
          settled,
          ...(receipt.terminal ? { result: receipt.terminal } : {}),
        },
      };
    } catch (error) {
      return targetFailure(error);
    }
  }

  async function handleTasksRequest(
    id: string,
    payload: unknown,
    ctx: HostPluginPipeQueryContext,
  ): Promise<PluginTaskResult> {
    const raw = payload as { mobilePageId?: unknown } | null;
    if (raw?.mobilePageId !== undefined) {
      throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    }
    if (!validPluginTaskRequest(payload)) {
      return structuredFailure('INVALID_REQUEST', 'Invalid task request');
    }
    const invocationRefusal = hostPluginInvocationRefusal(payload, () => (
      !disposed && !ctx.isBoundaryPending() && ctx.isLive() && ctx.isDbOwnerCurrent() && taskRevisionOf(id) !== null
    ), ports.invocationsCarried?.() === true);
    if (invocationRefusal === 'PERMISSION_DENIED') {
      return structuredFailure(invocationRefusal, 'Plugin task capability is unavailable');
    }
    if (invocationRefusal) return structuredFailure(invocationRefusal, HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE);
    if (!await consented(id, ctx, ['tasks'])) {
      return structuredFailure('PERMISSION_DENIED', 'Plugin task capability is unavailable');
    }
    const needsTargets = payload.kind === 'imProjects'
      || payload.kind === 'followImProject'
      || payload.kind === 'imProjectConfig'
      || payload.kind === 'confirmImPermission'
      || (payload.kind === 'create' && payload.imProject !== undefined);
    if (needsTargets && !await consented(id, ctx, ['targets'])) {
      return structuredFailure('PERMISSION_DENIED', 'Shared IM projects require agent.targets approval');
    }
    const revision = taskRevisionOf(id);
    if (!revision) {
      return structuredFailure('PERMISSION_DENIED', 'Plugin task capability is unavailable');
    }
    const declaresHidden = () => ghostDeclaresHiddenTasks(ports.getGhost(id)?.manifest);
    if (((payload.kind === 'create' && payload.hidden === true) || payload.kind === 'setHidden') && !declaresHidden()) {
      return structuredFailure('PERMISSION_DENIED', 'Background tasks require agent.hiddenTasks in ghost.json');
    }
    const assertAuthorized = () => {
      if (disposed || ctx.isBoundaryPending() || !ctx.isLive() || !ctx.isDbOwnerCurrent() || taskRevisionOf(id) !== revision) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task capability is unavailable');
      }
      if (needsTargets && !hasPluginTargetApproval(ports.getGhost(id))) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Shared IM projects require agent.targets approval');
      }
    };
    const assertWritable = () => {
      assertAuthorized();
      if (!ctx.canWrite()) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task write authority is unavailable');
      }
      if ((payload.kind === 'setHidden' || (payload.kind === 'create' && payload.hidden)) && !declaresHidden()) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Background tasks require agent.hiddenTasks in ghost.json');
      }
    };
    if (payload.kind === 'capabilities') {
      try { assertAuthorized(); } catch { return structuredFailure('PERMISSION_DENIED', 'Plugin task capability is unavailable'); }
      const canDispatch = Boolean(ports.tasks.dispatch && ports.tasks.canDispatch?.() && ctx.canWrite());
      const canCreate = Boolean(ports.tasks.create && ports.tasks.canCreate?.() && ctx.canWrite());
      const createPermissionModes = canCreate
        ? [...(ports.tasks.createPermissionModes?.(id) ?? pluginTaskCreatePermissionModes(
          ports.getGhost(id)?.manifest.showTaskPreferences, undefined))] : [];
      const writable = (port: unknown, ready?: () => boolean) => Boolean(port && ready?.() && ctx.canWrite());
      const canFullAccessWriteRequest = writable(ports.tasks.requestWriteAccess, ports.tasks.canFullAccessWriteRequest);
      const canWriteAccess = canFullAccessWriteRequest || writable(ports.tasks.requestWriteAccess, ports.tasks.canWriteAccess);
      const canTeam = writable(ports.tasks.startTeam, ports.tasks.canTeam)
        && Boolean(ports.tasks.setTeamPlan && ports.tasks.releaseWorker && ports.tasks.getTeam);
      const canReadTeam = Boolean(ports.tasks.getTeam && ports.tasks.canReadTeam?.());
      const imProjects = canCreate && canDispatch && writable(ports.tasks.imProject, ports.tasks.canImProjects);
      const canSetModel = writable(ports.tasks.setModel, ports.tasks.canSetModel);
      const canPluginDefaultModel = canSetModel && Boolean(ports.tasks.canPluginDefaultModel?.());
      const canRunPreview = ctx.canWrite() && Boolean(ports.tasks.canRunPreview?.());
      return {
        ok: true,
        data: {
          version: 1,
          experimental: true,
          operations: [
            ...HOST_PLUGIN_TASK_OPERATIONS,
            ...(ports.tasks.models ? ['models' as const] : []),
            ...(canCreate ? ['create' as const] : []),
            ...(canDispatch ? ['send' as const, 'cancel' as const] : []),
            ...(canWriteAccess ? ['requestWriteAccess' as const] : []),
            ...(canTeam ? ['startTeam' as const, 'setTeamPlan' as const, 'releaseWorker' as const] : []),
            ...(canReadTeam ? ['getTeam' as const] : []),
            ...(canSetModel ? ['setModel' as const] : []),
            ...(ports.tasks.open && ports.tasks.canOpen?.() ? ['open' as const] : []),
            ...(writable(ports.tasks.archive, ports.tasks.canArchive) ? ['archive' as const] : []),
            ...(writable(ports.tasks.page, ports.tasks.canPage) ? ['createPage' as const, 'updatePage' as const] : []),
            ...(imProjects ? ['imProjects' as const, 'imProjectConfig' as const, 'confirmImPermission' as const, 'followImProject' as const] : []),
          ],
          targets: ['own-plugin-local-session'],
          maxPageSize: 100,
          exactRoute: canCreate,
          remoteRoutes: false,
          pluginDefaultModel: canPluginDefaultModel,
          sourceCallContext: false,
          invocationContext: ports.invocationsCarried?.() === true,
          messageContext: false,
          messageRelay: canDispatch,
          autoTitle: canCreate && canDispatch && Boolean(ports.tasks.canAutoTitle?.()),
          createPermissionMode: canCreate,
          createPermissionModes,
          teamWorkerPermissions: canTeam,
          teamArchivedWorkers: canReadTeam,
          fullAccessWriteRequest: canFullAccessWriteRequest,
          runPreview: canRunPreview,
          runProgress: true,
          followUps: false,
          imProjects,
          imProjectOverrides: imProjects,
          imProjectRestore: imProjects && ports.tasks.canRestoreImProject?.() === true,
          companionImLanes: false,
          companionImGroupPluginTools: false,
          hiddenTasks: declaresHidden(),
        },
      };
    }
    try {
      assertAuthorized();
      if (IM_LANE_TASK_KINDS.has(payload.kind)) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'IM task lanes are unavailable on this Host');
      let data: unknown;
      switch (payload.kind) {
        case 'list':
          data = await ports.tasks.list(id, payload.after, payload.limit, assertAuthorized);
          break;
        case 'requestWriteAccess':
          assertWritable();
          if (!ports.tasks.requestWriteAccess) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.requestWriteAccess(id, payload, assertWritable);
          break;
        case 'startTeam':
          assertWritable();
          if (!ports.tasks.startTeam) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.startTeam(id, payload, assertWritable);
          break;
        case 'setTeamPlan':
          assertWritable();
          if (!ports.tasks.setTeamPlan) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.setTeamPlan(id, payload, assertWritable);
          break;
        case 'getTeam':
          if (!ports.tasks.getTeam) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.getTeam(id, payload, assertAuthorized);
          break;
        case 'releaseWorker':
          assertWritable();
          if (!ports.tasks.releaseWorker) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.releaseWorker(id, payload, assertWritable);
          break;
        case 'get':
          data = await ports.tasks.get(id, payload.taskId, assertAuthorized);
          break;
        case 'getRun':
          if (payload.lane !== undefined) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'IM task lanes are unavailable');
          data = await ports.tasks.getRun(
            id,
            payload.runId,
            assertAuthorized,
            () => !disposed && !ctx.isBoundaryPending() && ctx.canWrite() && ctx.isDbOwnerCurrent() && taskRevisionOf(id) === revision,
          );
          break;
        case 'listRuns':
          if (payload.lane !== undefined) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'IM task lanes are unavailable');
          data = await ports.tasks.listRuns(id, payload.taskId, payload.after, payload.limit, assertAuthorized);
          break;
        case 'readMessages':
          if (payload.lane !== undefined) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'IM task lanes are unavailable');
          data = await ports.tasks.readMessages(id, payload, assertAuthorized);
          break;
        case 'create':
          assertWritable();
          if (!ports.tasks.create) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task creation is unavailable');
          data = await ports.tasks.create(id, payload, assertWritable);
          break;
        case 'send':
        case 'cancel':
          assertWritable();
          if (!ports.tasks.dispatch) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task execution is unavailable');
          data = await ports.tasks.dispatch(id, payload, assertWritable);
          break;
        case 'setHidden':
          assertWritable();
          data = await ports.tasks.setHidden(id, payload.taskId, payload.hidden, assertWritable);
          break;
        case 'models':
          if (!ports.tasks.models) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.models(id, assertAuthorized);
          break;
        case 'setModel':
          assertWritable();
          if (!ports.tasks.setModel) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.setModel(id, payload, assertWritable);
          break;
        case 'open':
          if (!ports.tasks.open) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.open(id, payload.taskId, assertAuthorized);
          break;
        case 'archive':
          assertWritable();
          if (!ports.tasks.archive) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          data = await ports.tasks.archive(id, payload.taskId, assertWritable);
          break;
        case 'imProjects':
        case 'imProjectConfig':
        case 'confirmImPermission':
        case 'followImProject': {
          const request: HostPluginImProjectRequest = payload.kind === 'imProjectConfig' || payload.kind === 'confirmImPermission'
            || payload.kind === 'followImProject' ? payload : { kind: 'imProjects' };
          const readOnly = request.kind === 'imProjects' || request.kind === 'imProjectConfig';
          if (!ports.tasks.imProject || !ports.tasks.canImProjects?.()) {
            throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Shared IM projects are unavailable on this Host');
          }
          if (!readOnly) assertWritable();
          data = await ports.tasks.imProject(id, request, readOnly ? assertAuthorized : assertWritable);
          break;
        }
        case 'createPage':
        case 'updatePage':
          assertWritable();
          if (!ports.tasks.page) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Plugin page tasks are unavailable');
          data = await ports.tasks.page(id, payload, assertWritable);
          break;
        default:
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
      }
      assertAuthorized();
      return { ok: true, data };
    } catch (error) {
      if (error instanceof PluginTaskError) {
        return structuredFailure(error.code, error.message, error.retryable === true, pluginTaskErrorDetails(error));
      }
      const record = error as { name?: unknown; code?: unknown; message?: unknown; retryable?: unknown } | null;
      if (record && record.name === 'PluginTaskError' && typeof record.code === 'string' && typeof record.message === 'string') {
        return structuredFailure(record.code, record.message, record.retryable === true, pluginTaskErrorDetails(record));
      }
      if (payload.kind === 'requestWriteAccess') {
        return structuredFailure('PERMISSION_DENIED', 'Task write permission was not confirmed');
      }
      return structuredFailure('HOST_NOT_READY', 'Task operation could not be confirmed; reuse the same request key', true);
    }
  }

  return {
    canPluginDefaultModel: () => !disposed && Boolean(ports.tasks.setModel && ports.tasks.canSetModel?.() && ports.tasks.canPluginDefaultModel?.()),
    handleHostRequest,
    handleObserveRequest,
    handleCompanionsRequest,
    handleTargetsRequest,
    handleTasksRequest,
    mediaWaitSignal,
    cancelMediaPreferences(id) {
      const lifecycle = mediaPreferences.get(id);
      mediaPreferences.delete(id);
      lifecycle?.abort();
    },
    revalidate() {
      watchHub.revalidate();
      releaseConsentWaits(isCurrent => !isCurrent());
    },
    invalidateCompanions() {
      watchHub.invalidate();
    },
    pause() {
      watchChecks.clear();
      watchHub.dispose();
      releaseConsentWaits(() => true);
    },
    close() {
      disposed = true;
      watchChecks.clear();
      watchHub.dispose();
      releaseConsentWaits(() => true);
    },
  };
}
