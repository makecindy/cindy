import { isScopedPeer } from '@cindy/device-link';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { parseAgentCapabilities, type AgentCapabilities } from '@/hooks/useAgentCapabilities';
import type { Session } from '@/lib/ccAgent.types';
import { getSessionOnDevice, makerApiForDevice } from '@/lib/makerTransport';
import * as sessionService from '@/lib/sessionService';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { confirmSessionRoute } from '@/features/model-groups/confirmSessionRoute';
import { resolveDeviceModelGroup } from '@/features/model-groups/remoteModelGroups';
import { resolveModelGroup } from '@/features/model-groups/modelGroupsClient';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';
import {
  findModelGroupRoute, isModelGroupTaskEffort, modelGroupSelectionForOwner, type ModelGroupsConfig,
  type ModelGroupBindSessionResult, type ModelGroupDeferredChoice, type ModelGroupSelection, type ModelGroupSessionBindingView,
} from '../../../shared/modelGroups';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { isRemoteSessionWriteBlocked } from './lib/remoteSessionWriteGuard';

export type WorkerRuntimeReason = 'unknownDevice' | 'offline' | 'scope' | 'unsupported' | 'loadFailed';
export type WorkerRuntimeTarget = { sessionId: string; deviceId: string | null; crossDevice: boolean };
export type WorkerRuntimeTeam = { id: string; leadSessionId: string; leadDeviceId: string | null; localDeviceId: string | null };
export type WorkerRuntimeSelection = {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
  group: ModelGroupSelection | null;
  routeTaskEffort: string | null;
};
export type WorkerRuntimeDecision = 'effective' | 'deferred';
type WorkerRuntimeWrite = {
  decision: WorkerRuntimeDecision;
  selection: WorkerRuntimeSelection;
  stagedGroup?: Pick<ModelGroupDeferredChoice, 'effort' | 'fastMode'>;
};
export type WorkerRuntimeRead = {
  session: Session;
  effective: WorkerRuntimeSelection;
  pending: WorkerRuntimeSelection | null;
  binding: ModelGroupSessionBindingView | null;
  groupSupport: 'available' | 'unsupported' | 'loadFailed';
  intentKnown: boolean;
  intentFailed: boolean;
};

export class WorkerRuntimeUnavailable extends Error {
  constructor(readonly reason: WorkerRuntimeReason) { super(reason); }
}

export class WorkerRuntimeContextConfirmationRequired extends Error {}

export class WorkerRuntimePartial extends Error {
  constructor(readonly cause?: unknown) { super('Worker runtime partially saved'); }
}

export function resolveWorkerRuntimeTarget(worker: WorkerInfo, team: WorkerRuntimeTeam): WorkerRuntimeTarget {
  if (worker.teamId !== team.id || worker.leadSessionId !== team.leadSessionId
    || !isActiveWorkerStatus(worker.status) || isScopedPeer(team.leadDeviceId)) {
    throw new WorkerRuntimeUnavailable('scope');
  }
  const execution = worker.executionDevice;
  if (worker.executionDeviceUnresolved || (execution && (!execution.deviceId || !team.localDeviceId))) {
    throw new WorkerRuntimeUnavailable('unknownDevice');
  }
  const physicalDeviceId = execution?.deviceId ?? team.leadDeviceId;
  if (isScopedPeer(physicalDeviceId)) throw new WorkerRuntimeUnavailable('scope');
  const deviceId = physicalDeviceId === team.localDeviceId ? null : physicalDeviceId;
  if (deviceId && execution?.reachable === false) throw new WorkerRuntimeUnavailable('offline');
  const sessionId = execution ? execution.remoteSessionId : worker.sessionId;
  if (!sessionId || sessionId === worker.bot?.id
    || (sessionId === team.leadSessionId && (!execution || deviceId === team.leadDeviceId))) {
    throw new WorkerRuntimeUnavailable('scope');
  }
  return { sessionId, deviceId, crossDevice: !!execution };
}

export function sameWorkerRuntimeTarget(a: WorkerRuntimeTarget, b: WorkerRuntimeTarget): boolean {
  return a.sessionId === b.sessionId && a.deviceId === b.deviceId && a.crossDevice === b.crossDevice;
}

export function assertWorkerRuntimeOrigin(target: WorkerRuntimeTarget) {
  const origin = getStickySessionDeviceId(target.sessionId);
  if (origin && origin !== target.deviceId) throw new WorkerRuntimeUnavailable('scope');
}

export async function readWorkerRuntimeSession(target: WorkerRuntimeTarget, team: WorkerRuntimeTeam): Promise<Session> {
  assertWorkerRuntimeOrigin(target);
  let session: Session;
  try {
    session = target.deviceId
      ? await getSessionOnDevice(target.sessionId, target.deviceId)
      : await sessionService.get(target.sessionId);
  } catch (error) {
    const code = extractIpcError(error)?.code;
    if (target.deviceId && (code === 'DEVICE_LINK_TIMEOUT' || code === 'DEVICE_LINK_NOT_CONNECTED')) {
      throw new WorkerRuntimeUnavailable('offline');
    }
    throw error;
  }
  const remoteLead = session?.orcaRemoteLead;
  if (!session || session.id !== target.sessionId || session.status !== 'active' || session.remoteHostId || session.source === 'shared'
    || (session.deviceLinkDeviceId && session.deviceLinkDeviceId !== target.deviceId)
    || (target.crossDevice
      ? !remoteLead || remoteLead.releasedAt !== undefined || remoteLead.leadSessionId !== team.leadSessionId
        || remoteLead.leadDeviceId !== (team.leadDeviceId ?? team.localDeviceId)
      : session.orcaRole !== 'worker'
        || (session.orcaLeadSessionId != null && session.orcaLeadSessionId !== team.leadSessionId)
        || !session.workingDir || !!remoteLead)) {
    throw new WorkerRuntimeUnavailable('scope');
  }
  if (isRemoteSessionWriteBlocked(session)) throw new WorkerRuntimeUnavailable('offline');
  return session;
}

function makerForWorker(target: WorkerRuntimeTarget) {
  return target.deviceId ? makerApiForDevice(target.deviceId) : window.electronAPI.maker;
}

export function workerRuntimeSelection(session: Session): WorkerRuntimeSelection {
  const effective = session.runtimeEffective;
  const kind: string = session.agentKind;
  return {
    agentKind: effective?.agentKind ?? (kind === 'codex' || kind === 'pi' || kind === 'acp' ? kind : 'claude-code'),
    model: effective?.model ?? session.model,
    providerId: effective ? effective.providerId : session.providerId ?? null,
    agentDeviceId: effective?.agentDeviceId === undefined ? session.agentDeviceId ?? null : effective.agentDeviceId,
    effort: effective ? effective.effort : session.effort ?? null,
    fastMode: effective?.fastMode ?? session.fastMode ?? false,
    group: null,
    routeTaskEffort: null,
  };
}

function readBinding(target: WorkerRuntimeTarget): Promise<ModelGroupSessionBindingView | null> {
  const request = { sessionId: target.sessionId };
  return target.deviceId
    ? window.electronAPI.deviceLink.invoke(target.deviceId, 'model-groups:get-session-binding', [request]) as Promise<ModelGroupSessionBindingView | null>
    : window.electronAPI.modelGroups.getSessionBinding(request);
}

export async function readWorkerRuntime(target: WorkerRuntimeTarget, team: WorkerRuntimeTeam, current: () => void): Promise<WorkerRuntimeRead> {
  const session = await readWorkerRuntimeSession(target, team);
  current();
  const [intent, group] = await Promise.allSettled([
    makerForWorker(target).getSessionAgentSwitchIntent(target.sessionId),
    readBinding(target),
  ]);
  current();
  const effective = workerRuntimeSelection(session);
  const binding = group.status === 'fulfilled' ? group.value ?? null : session.modelGroupBinding ?? null;
  effective.group = binding?.currentSelection ?? (!binding?.pendingSwitch ? binding?.selection ?? null : null);
  effective.routeTaskEffort = effective.group && binding?.taskEffort && binding.taskEffortLevel
    ? binding.taskEffortLevel : null;
  const future = session.runtimePending?.profile;
  const switchIntent = intent.status === 'fulfilled' ? intent.value : null;
  const intentFailed = !!switchIntent && 'preparation' in switchIntent && switchIntent.preparation === 'failed';
  const pending = switchIntent && (!future || !intentFailed) ? {
    ...effective, agentKind: switchIntent.targetAgentKind, model: switchIntent.model, providerId: switchIntent.providerId,
    agentDeviceId: 'agentDeviceId' in switchIntent ? (switchIntent.agentDeviceId as string | null) ?? null : effective.agentDeviceId,
    effort: switchIntent.effort ?? (future ? null : effective.effort),
    fastMode: switchIntent.fastMode ?? (future ? false : effective.fastMode),
  } : future ? {
    ...effective, ...future, agentDeviceId: future.agentDeviceId === undefined ? effective.agentDeviceId : future.agentDeviceId,
  } : binding?.pendingSwitch ? effective : null;
  return {
    session, effective,
    pending: pending && binding?.pendingSwitch ? {
      ...pending,
      group: binding.selection,
      effort: binding.deferredEffort ?? pending.effort,
      routeTaskEffort: binding.taskEffort ? binding.taskEffortLevel ?? null : binding.deferredEffort ?? null,
      fastMode: binding.deferredFastMode ?? pending.fastMode,
    } : pending,
    binding,
    intentFailed,
    groupSupport: group.status === 'fulfilled' ? 'available' : extractRemoteOptionalReadMiss(group.reason, 'model-groups:get-session-binding') !== null ? 'unsupported' : 'loadFailed',
    intentKnown: intent.status === 'fulfilled' || extractRemoteOptionalReadMiss(intent.reason, 'maker:get-session-agent-switch-intent') !== null,
  };
}

type RuntimeCapabilities = Pick<AgentCapabilities,
  'supportsSessionAgentSwitch' | 'supportsSessionAgentSwitchCas' | 'supportsOrcaAgentRelocation' | 'supportsOrcaRemoteWorkerAgentRelocation'>;

export async function readWorkerRuntimeFeatures(target: WorkerRuntimeTarget, kind: WorkerRuntimeSelection['agentKind']) {
  if (!target.deviceId) return workerRuntimeFeatures(target, null);
  const caps = await window.electronAPI.deviceLink.invoke(
    target.deviceId, 'maker:get-capabilities', [kind === 'acp' ? 'codex' : kind],
  );
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) throw new WorkerRuntimeUnavailable('loadFailed');
  try {
    return workerRuntimeFeatures(target, parseAgentCapabilities({ ...caps }));
  } catch {
    throw new WorkerRuntimeUnavailable('loadFailed');
  }
}

export function workerRuntimeFeatures(
  target: WorkerRuntimeTarget,
  capabilities: RuntimeCapabilities | null,
) {
  const remote = target.deviceId !== null;
  const cas = !remote || capabilities?.supportsSessionAgentSwitchCas === true;
  const engine = !remote || (capabilities?.supportsSessionAgentSwitch === true && cas);
  const relocate = engine && (!remote || (target.crossDevice
    ? capabilities?.supportsOrcaRemoteWorkerAgentRelocation === true
    : capabilities?.supportsOrcaAgentRelocation === true));
  return { cas, engine, relocate };
}

export function sameWorkerModelGroup(a: ModelGroupSelection | null, b: ModelGroupSelection | null): boolean {
  return a?.type === b?.type && a?.id === b?.id && (a?.deviceId ?? null) === (b?.deviceId ?? null);
}

export function pendingWorkerRoute(read: WorkerRuntimeRead | undefined, groups: ModelGroupsConfig | null | undefined) {
  const binding = read?.binding;
  if (!read?.pending?.group || !binding?.pendingSwitch
    || !sameWorkerModelGroup(read.pending.group, binding.selection)) return undefined;
  const route = groups && findModelGroupRoute(groups, binding.selection);
  const candidates = route?.candidates.filter(candidate => !candidate.off) ?? [];
  const builtin = candidates.find(candidate => candidate.agentKind !== 'acp');
  if (!builtin) return { binding, model: undefined };
  if (binding.isSourceRoute) return { binding, model: route?.parent?.model };
  const sameModel = candidates.every(candidate => candidate.model === builtin.model);
  return { binding, model: sameModel ? builtin.model : undefined };
}

export function sameWorkerModelLocation(a: WorkerRuntimeSelection, b: WorkerRuntimeSelection): boolean {
  return a.agentKind === b.agentKind && a.agentDeviceId === b.agentDeviceId
    && (a.agentKind !== 'acp' || a.providerId === b.providerId);
}

export function sameWorkerRuntime(a: WorkerRuntimeSelection, b: WorkerRuntimeSelection): boolean {
  return sameWorkerModelLocation(a, b) && a.providerId === b.providerId && a.model === b.model
    && a.effort === b.effort && a.fastMode === b.fastMode && sameWorkerModelGroup(a.group, b.group)
    && (a.routeTaskEffort ?? null) === (b.routeTaskEffort ?? null);
}

export function selectWorkerModelGroup(
  current: WorkerRuntimeSelection, group: ModelGroupSelection, baseline?: WorkerRuntimeSelection | null,
): WorkerRuntimeSelection {
  const routeTaskEffort = sameWorkerModelGroup(group, current.group)
    ? current.routeTaskEffort
    : baseline?.routeTaskEffort && sameWorkerModelGroup(group, baseline.group)
      ? baseline.routeTaskEffort
      : null;
  return { ...current, group, routeTaskEffort };
}

export function changeWorkerRouteTaskEffort(
  current: WorkerRuntimeSelection, effort: string | null,
): WorkerRuntimeSelection {
  if (!current.group) return { ...current, effort };
  return { ...current, routeTaskEffort: isModelGroupTaskEffort(effort) ? effort : null };
}

export function pickWorkerMergedRoute(
  current: WorkerRuntimeSelection, group: ModelGroupSelection,
  context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  baseline?: WorkerRuntimeSelection | null,
): WorkerRuntimeSelection {
  const explicit = context.taskEffort === true && isModelGroupTaskEffort(context.effort) ? context.effort : null;
  const routeTaskEffort = explicit ?? selectWorkerModelGroup(current, group, baseline).routeTaskEffort;
  return {
    ...current, group, effort: context.effort ?? null, fastMode: context.fastMode ?? false, routeTaskEffort,
  };
}

export function confirmWorkerRuntimeWrite(
  read: WorkerRuntimeRead, write: WorkerRuntimeWrite,
): WorkerRuntimeDecision {
  if (!read.intentKnown) throw new WorkerRuntimeUnavailable('loadFailed');
  if (read.intentFailed) throw new Error('[CONFLICT]');
  const selection = write.selection;
  const matches = (candidate: WorkerRuntimeSelection) =>
    sameWorkerRuntime({
      ...candidate,
      providerId: selection.providerId === null ? null : candidate.providerId,
      effort: selection.effort ? candidate.effort : selection.effort,
    }, selection);
  if (write.stagedGroup) {
    const { effort, fastMode } = write.stagedGroup;
    const matchesOptions = (candidateEffort: string | null | undefined, candidateFastMode: WorkerRuntimeSelection['fastMode']) =>
      (effort === undefined || candidateEffort === effort) && (fastMode === undefined || candidateFastMode === fastMode);
    if (read.binding?.pendingSwitch) {
      const confirmedFastMode = fastMode === false
        ? (read.binding.deferredFastMode ?? read.pending?.fastMode ?? read.effective.fastMode)
        : (read.binding.deferredFastMode ?? false);
      if (sameWorkerModelGroup(read.binding.selection, selection.group)
        && matchesOptions(read.binding.deferredEffort, confirmedFastMode)) return 'deferred';
      throw new Error('[CONFLICT]');
    }
    const candidate = read.pending ?? read.effective;
    if (!matchesOptions(candidate.effort, candidate.fastMode)) throw new Error('[CONFLICT]');
  }
  if (read.pending) {
    if (matches(read.pending)) return 'deferred';
    throw new Error('[CONFLICT]');
  }
  if (matches(read.effective)) return 'effective';
  throw new Error('[CONFLICT]');
}

function requireFinalWindowConfirmation(receipt: object | undefined | null) {
  const required = (receipt as { contextWindowConfirmationRequired?: unknown } | null | undefined)?.contextWindowConfirmationRequired;
  if (required) {
    throw new WorkerRuntimeContextConfirmationRequired();
  }
}

type Check = () => Promise<void>;
type Features = ReturnType<typeof workerRuntimeFeatures>;

async function writeSelection(
  target: WorkerRuntimeTarget, baseline: WorkerRuntimeSelection, next: WorkerRuntimeSelection,
  pending: boolean, features: Features, check: Check,
): Promise<WorkerRuntimeDecision> {
  const api = makerForWorker(target);
  const { sessionId } = target;
  const relocate = next.agentDeviceId !== baseline.agentDeviceId;
  const switches = !sameWorkerModelLocation(next, baseline) || pending;
  if ((relocate && !features.relocate) || (switches && !features.engine)) throw new WorkerRuntimeUnavailable('unsupported');
  let revision: number | undefined;
  if (switches) {
    await check();
    const args = [sessionId, next.agentKind, next.model, next.providerId, next.effort ?? '', next.fastMode] as const;
    const result = relocate || (next.agentKind === 'acp' && next.agentDeviceId !== null)
      ? await api.switchSessionAgent(...args, { agentDeviceId: next.agentDeviceId })
      : await api.switchSessionAgent(...args);
    requireFinalWindowConfirmation(result);
    if (result?.sameEngineSuperseded) throw new Error('[CONFLICT]');
    if (result?.deferred) return 'deferred';
    if (!result?.engineReady) {
      if (result?.switched) throw new WorkerRuntimePartial();
      throw new Error('[PRECONDITION_FAILED]');
    }
    if (result.switched) return 'effective';
    revision = result.sameEngineRevision;
  }

  const modelChanged = switches || next.model !== baseline.model || next.providerId !== baseline.providerId;
  const effortChanged = next.effort !== baseline.effort;
  const speedChanged = next.fastMode !== baseline.fastMode;
  if (!modelChanged && !effortChanged && !speedChanged) return 'effective';
  if (features.cas && (modelChanged || next.agentKind === 'acp' || (effortChanged && speedChanged))) {
    await check();
    const result = await api.setModel(sessionId, next.model, next.providerId, revision, {
      effort: next.effort, fastMode: next.fastMode,
    });
    requireFinalWindowConfirmation(result);
    if (result?.superseded) throw new Error('[CONFLICT]');
    return result?.deferred ? 'deferred' : 'effective';
  }
  if (next.agentKind === 'acp') throw new WorkerRuntimeUnavailable('unsupported');
  let changed = false;
  try {
    if (modelChanged) {
      await check();
      const result = await api.setModel(sessionId, next.model, next.providerId);
      requireFinalWindowConfirmation(result);
      if (result?.superseded) throw new Error('[CONFLICT]');
      if (result?.deferred) {
        if (effortChanged || speedChanged) throw new WorkerRuntimePartial();
        return 'deferred';
      }
      changed = true;
    }
    if (effortChanged) {
      await check();
      await api.setEffort(sessionId, next.effort ?? '');
      changed = true;
    }
    if (speedChanged) {
      await check();
      await api.setFastMode(sessionId, next.fastMode);
    }
    return 'effective';
  } catch (error) {
    if (changed) throw new WorkerRuntimePartial(error);
    throw error;
  }
}

export async function saveWorkerRuntime(
  target: WorkerRuntimeTarget, read: WorkerRuntimeRead, desired: WorkerRuntimeSelection,
  features: Features, check: Check,
): Promise<WorkerRuntimeWrite> {
  const { deviceId, sessionId } = target;
  const normalized = desired.group ? desired : { ...desired, routeTaskEffort: null };
  let next = normalized;
  const group = normalized.group;
  const bindingChanged = !sameWorkerModelGroup(read.binding?.selection ?? null, group);
  if ((group || bindingChanged) && read.groupSupport !== 'available') throw new WorkerRuntimeUnavailable('unsupported');
  const selection = group && (deviceId ? modelGroupSelectionForOwner(group) : group);
  let decision;
  if (group && selection) {
    await check();
    const routeTaskEffort = normalized.routeTaskEffort ?? null;
    const context = { ...(routeTaskEffort ? { effort: routeTaskEffort, taskEffort: true as const } : {}),
      ...(normalized.fastMode ? { fastMode: normalized.fastMode } : {}) };
    const options = { existingSession: true as const, throwOnError: true as const };
    const result = deviceId
      ? await resolveDeviceModelGroup(deviceId, group, context, undefined, options)
      : await resolveModelGroup(group, context, undefined, options);
    if (result?.outcome !== 'routed') throw new Error('[PRECONDITION_FAILED]');
    next = {
      agentKind: result.route.agentKind === 'cc' ? 'claude-code' : result.route.agentKind,
      model: result.route.model,
      providerId: result.route.providerId,
      agentDeviceId: result.route.agentDeviceId ?? null,
      effort: result.route.effort ?? null,
      fastMode: result.route.fastMode ?? false,
      group: selection,
      routeTaskEffort,
    };
    if ((!sameWorkerModelLocation(next, read.effective) && !features.engine)
      || (next.agentDeviceId !== read.effective.agentDeviceId && !features.relocate)) {
      throw new WorkerRuntimeUnavailable('unsupported');
    }
    const writeBinding = (request: Parameters<typeof window.electronAPI.modelGroups.bindSession>[0]) => deviceId
      ? window.electronAPI.deviceLink.invoke(deviceId, 'model-groups:bind-session', [request]) as Promise<ModelGroupBindSessionResult>
      : window.electronAPI.modelGroups.bindSession(request);
    const changesSource = next.agentKind !== 'acp'
      && (next.model !== read.effective.model || next.providerId !== read.effective.providerId);
    const changesAcpAccount = result.route.agentKind === 'acp' && !isSameAcpModelRoute({
      agentKind: read.effective.agentKind, providerId: read.effective.providerId,
      agentDeviceId: read.effective.agentDeviceId,
      accountId: read.binding?.currentAccountId
        ?? read.session.modelGroupCurrentBinding?.currentAccountId
        ?? read.session.modelGroupBinding?.currentAccountId,
    }, result.route);
    if (result.supportsDeferredSessionSelection
      && (read.pending || changesSource || !sameWorkerModelLocation(next, read.effective) || changesAcpAccount)) {
      await check();
      const deferSelection: ModelGroupDeferredChoice = normalized.fastMode === false
        && (read.effective.fastMode || read.pending?.fastMode || read.binding?.deferredFastMode)
        ? { ...context, fastMode: false }
        : context;
      const staged = await writeBinding({ sessionId, selection, deferSelection });
      if (!staged?.deferred) throw new Error('[PRECONDITION_FAILED]');
      return { decision: 'deferred', selection: next, stagedGroup: deferSelection };
    }
    decision = await writeSelection(target, read.effective, next, !!read.pending && !sameWorkerRuntime(read.pending, next), features, check);
    try {
      await check();
      const bound = await confirmSessionRoute(sessionId, selection, result, routeTaskEffort
        ? { taskEffort: true, taskEffortLevel: routeTaskEffort }
        : { taskEffort: false }, writeBinding);
      if (!bound) throw new WorkerRuntimePartial();
      if (result.decisionId) {
        await check();
        const committed = deviceId
          ? await window.electronAPI.deviceLink.invoke(deviceId, 'model-groups:commit', [result.decisionId])
          : await window.electronAPI.modelGroups.commit(result.decisionId);
        if (committed !== true) throw new WorkerRuntimePartial();
      }
    } catch (error) {
      if (error instanceof WorkerRuntimePartial) throw error;
      throw new WorkerRuntimePartial(error);
    }
    return { decision, selection: next };
  }

  decision = await writeSelection(target, read.effective, next, !!read.pending, features, check);
  if (bindingChanged) {
    try {
      await check();
      if (!await readBinding(target)) return { decision, selection: next };
      await check();
      const result = deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, 'model-groups:unbind-session', [{ sessionId }]) as { unbound?: boolean }
        : await window.electronAPI.modelGroups.unbindSession({ sessionId });
      if (result?.unbound !== true) throw new WorkerRuntimePartial();
    } catch (error) {
      if (error instanceof WorkerRuntimePartial) throw error;
      throw new WorkerRuntimePartial(error);
    }
  }
  return { decision, selection: next };
}
