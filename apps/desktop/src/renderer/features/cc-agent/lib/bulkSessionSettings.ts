import { matchSupportedPermissionMode, requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import type { AgentKind, Session } from '@/lib/ccAgent.types';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { get as readSession } from '@/lib/sessionService';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { readBindingActionState } from './sessionBindingAction';
import type { BatchPermissionExpectation } from '../../../../shared/batchPermission';

export interface ModelTarget {
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort?: string;
}

export interface BulkSettings {
  permission?: string;
  target?: ModelTarget;
}

export type ModeCatalog = Record<AgentKind, readonly string[]>;

export function runtimeAgent(agent: AgentKind) {
  return agent === 'cc' ? 'claude-code' : agent;
}

function blocked(session: Session, running: ReadonlySet<string>) {
  if (running.has(session.id) || (session.activeTurnStartedAt ?? 0) > (session.lastTurnEndedAt ?? 0) ||
    session.autoContinuePending) return 'running';
  if (session.status !== 'active' || session.deviceLinkDeviceId || session.remoteHostId ||
    session.agentDeviceId || session.localAppToolPolicy || session.pluginSession || session.taskMove ||
    session.orcaRole === 'worker' || session.source === 'bot' || session.imAttached || session.runtimePending ||
    !['cc', 'codex', 'pi'].includes(session.agentKind)) return 'unavailable';
  return undefined;
}

const permissionRank: Readonly<Record<string, number>> = {
  plan: 0, ask: 1, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4,
};

export function planSettings(session: Session, settings: BulkSettings, modes: ModeCatalog, running: ReadonlySet<string>) {
  const { target, permission } = settings;
  const agent = target?.agentKind ?? session.agentKind;
  const supported = modes[agent] ?? [];
  const next = matchSupportedPermissionMode(permission ?? session.permissionMode, supported);
  const changeModel = target && !matchesModel(session, target) ? target : undefined;
  const changeMode = permission && next && !matchSupportedPermissionMode(session.permissionMode, [next]) ? next : undefined;
  const reason = blocked(session, running) ??
    (changeModel && (session.modelGroupBinding || session.modelGroupCurrentBinding) ? 'unavailable' :
      !next ? 'incompatible' : !changeMode && !changeModel ? 'unchanged' : undefined);
  const fullAccess = requiresFullAccessConfirmation(session.permissionMode, changeMode);
  const elevated = fullAccess || (!!changeMode &&
    (permissionRank[changeMode] ?? 0) > (permissionRank[session.permissionMode] ?? 0));
  return { session, changeModel, changeMode, reason, fullAccess, elevated };
}

export type SettingsPlan = ReturnType<typeof planSettings>;
export type SettingsOutcome = 'success' | 'changed' | 'unavailable' | 'partial' | 'pending' | 'failed' | 'running';

export async function refreshFailedSessions(plans: readonly SettingsPlan[], owner: DataOwnerGeneration) {
  const fresh: Session[] = [];
  for (const { session } of plans) {
    if (!isDataOwnerGenerationCurrent(owner)) return null;
    try {
      const current = await readSession(session.id, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
      if (current.id !== session.id || current.userId !== session.userId) return null;
      fresh.push(current);
    } catch (error) {
      recordFailureDiagnostic('refreshFailedSessions', 'reload', error);
      return null;
    }
  }
  return isDataOwnerGenerationCurrent(owner) ? fresh : null;
}

function sameModelSource(session: Session, target: ModelTarget | Session) {
  return session.agentKind === target.agentKind && session.model === target.model &&
    (session.providerId ?? null) === (target.providerId ?? null);
}

function matchesModel(session: Session, target: ModelTarget | Session) {
  return sameModelSource(session, target) &&
    (target.effort === undefined || session.effort === target.effort);
}

type BatchPermissionProfile = Pick<BatchPermissionExpectation, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode'>;

function persistedBatchProfile(session: Session): BatchPermissionProfile {
  const baseline = session.runtimeBaseline;
  if (!baseline) {
    return {
      agentKind: session.agentKind,
      model: session.model,
      providerId: session.providerId ?? null,
      effort: session.effort,
      fastMode: session.fastMode,
    };
  }
  const agentKind: BatchPermissionProfile['agentKind'] = baseline.agentKind === 'claude-code' ? 'cc' : baseline.agentKind;
  return {
    agentKind,
    model: baseline.model,
    providerId: baseline.providerId,
    effort: baseline.effort ?? session.effort,
    fastMode: baseline.fastMode,
  };
}

function recordFailureDiagnostic(operation: string, stage: 'commit' | 'verification' | 'reload', error: unknown) {
  const target = window as typeof window & {
    __cindyRpcFailures?: Array<{ path: string; error: unknown }>;
  };
  const failures = target.__cindyRpcFailures ??= [];
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]*$/.test(rawCode) ? rawCode : 'REQUEST_FAILED';
  failures.push({
    path: `bulkSessionSettings.${operation}`,
    error: { operation, stage, code },
  });
  if (failures.length > 200) failures.shift();
}

function recordPermissionFailure(stage: 'commit' | 'verification', error: unknown) {
  recordFailureDiagnostic('setPermissionMode', stage, error);
}

export async function applySettings(
  plan: SettingsPlan,
  running: () => ReadonlySet<string>,
  owner = getDataOwnerGeneration(),
): Promise<SettingsOutcome> {
  const { session, changeModel, changeMode } = plan;
  const { id } = session;
  if (plan.reason) return 'unavailable';
  let modelApplied = false;
  try {
    if (!isDataOwnerGenerationCurrent(owner) || getSessionDeviceId(id)) return 'unavailable';
    const maker = window.electronAPI.maker;
    if (await readBindingActionState(id, session) !== 'unbound') return 'unavailable';
    if (await maker.getSessionAgentSwitchIntent(id)) return 'pending';
    const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
    const current = await readSession(id, stamp);
    const reason = blocked(current, running());
    if (reason) return reason;
    if (!isDataOwnerGenerationCurrent(owner) || current.id !== id || current.userId !== session.userId || !matchesModel(current, session) ||
      current.permissionMode !== session.permissionMode || (changeModel &&
        (current.modelGroupBinding || current.modelGroupCurrentBinding))) return 'changed';
    let beforePermission = current;
    if (changeModel) {
      const fastMode = sameModelSource(current, changeModel) ? current.fastMode : undefined;
      const batchExpected: BatchPermissionExpectation = {
        ...stamp,
        ...persistedBatchProfile(current),
        permissionMode: current.permissionMode,
        activeTurnStartedAt: current.activeTurnStartedAt ?? null,
        runtimeGeneration: current.runtimeGeneration ?? 0,
      };
      const result = await maker.switchSessionAgent(id, runtimeAgent(changeModel.agentKind),
        changeModel.model, changeModel.providerId, changeModel.effort, fastMode, { batchExpected });
      if (result.deferred) return 'pending';
      if (result.sameEngineSuperseded) return 'changed';
      const updated = await readSession(id, stamp);
      if (updated.id !== id || updated.userId !== session.userId || !matchesModel(updated, changeModel)) return 'failed';
      if (fastMode !== undefined && updated.fastMode !== fastMode) return 'failed';
      modelApplied = true;
      beforePermission = updated;
      if (updated.permissionMode !== session.permissionMode || blocked(updated, running()) || getSessionDeviceId(id)) return 'partial';
    }
    if (changeMode) {
      if (!isDataOwnerGenerationCurrent(owner)) return modelApplied ? 'partial' : 'changed';
      const persisted = persistedBatchProfile(beforePermission);
      try {
        await maker.setPermissionMode(id, changeMode, {
          ...stamp,
          agentKind: persisted.agentKind,
          model: persisted.model,
          providerId: persisted.providerId,
          effort: persisted.effort,
          fastMode: persisted.fastMode,
          permissionMode: beforePermission.permissionMode,
          activeTurnStartedAt: beforePermission.activeTurnStartedAt ?? null,
          runtimeGeneration: beforePermission.runtimeGeneration ?? 0,
        });
      } catch (error) {
        recordPermissionFailure('commit', error);
        throw error;
      }
      let updated: Session;
      try {
        updated = await readSession(id, stamp);
      } catch (error) {
        recordPermissionFailure('verification', error);
        throw error;
      }
      if (updated.id !== id || updated.userId !== session.userId || !matchesModel(updated, changeModel ?? session) ||
        !matchSupportedPermissionMode(updated.permissionMode, [changeMode])) return modelApplied ? 'partial' : 'failed';
    }
    return 'success';
  } catch {
    return modelApplied ? 'partial' : 'failed';
  }
}
