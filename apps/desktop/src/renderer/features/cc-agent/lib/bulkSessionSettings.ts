import { matchSupportedPermissionMode, requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import type { AgentKind, Session } from '@/lib/ccAgent.types';
import { get as readSession } from '@/lib/sessionService';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { readBindingActionState } from './sessionBindingAction';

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
  if (running.has(session.id) || session.activeTurnStartedAt || session.autoContinuePending) return 'running';
  if (session.status !== 'active' || session.deviceLinkDeviceId || session.remoteHostId ||
    session.agentDeviceId || session.localAppToolPolicy || session.pluginSession || session.taskMove ||
    session.orcaRole === 'worker' || session.imAttached || session.runtimePending ||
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

function sameModelSource(session: Session, target: ModelTarget | Session) {
  return session.agentKind === target.agentKind && session.model === target.model &&
    (session.providerId ?? null) === (target.providerId ?? null);
}

function matchesModel(session: Session, target: ModelTarget | Session) {
  return sameModelSource(session, target) &&
    (target.effort === undefined || session.effort === target.effort);
}

export async function applySettings(
  plan: SettingsPlan,
  running: () => ReadonlySet<string>,
): Promise<SettingsOutcome> {
  const { session, changeModel, changeMode } = plan;
  const { id } = session;
  if (plan.reason) return 'unavailable';
  let modelApplied = false;
  try {
    if (getSessionDeviceId(id)) return 'unavailable';
    const maker = window.electronAPI.maker;
    if (await readBindingActionState(id, session) !== 'unbound') return 'unavailable';
    if (await maker.getSessionAgentSwitchIntent(id)) return 'pending';
    const current = await readSession(id);
    const reason = blocked(current, running());
    if (reason) return reason;
    if (current.id !== id || current.userId !== session.userId || !matchesModel(current, session) ||
      current.permissionMode !== session.permissionMode || (changeModel &&
        (current.modelGroupBinding || current.modelGroupCurrentBinding))) return 'changed';
    if (changeModel) {
      const fastMode = sameModelSource(current, changeModel) ? current.fastMode : undefined;
      const result = await maker.switchSessionAgent(id, runtimeAgent(changeModel.agentKind),
        changeModel.model, changeModel.providerId, changeModel.effort, fastMode);
      if (result.deferred) return 'pending';
      if (result.sameEngineSuperseded) return 'changed';
      const updated = await readSession(id);
      if (updated.id !== id || updated.userId !== session.userId || !matchesModel(updated, changeModel)) return 'failed';
      if (fastMode !== undefined && updated.fastMode !== fastMode) return 'failed';
      modelApplied = true;
      if (updated.permissionMode !== session.permissionMode || blocked(updated, running()) || getSessionDeviceId(id)) return 'partial';
    }
    if (changeMode) {
      await maker.setPermissionMode(id, changeMode);
      const updated = await readSession(id);
      if (updated.id !== id || updated.userId !== session.userId || !matchesModel(updated, changeModel ?? session) ||
        !matchSupportedPermissionMode(updated.permissionMode, [changeMode])) return modelApplied ? 'partial' : 'failed';
    }
    return 'success';
  } catch {
    return modelApplied ? 'partial' : 'failed';
  }
}
