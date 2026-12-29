import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { flushColdStartCache, getColdStartValue, putColdStartValue } from './mobileColdStartCache';
import { hostDraftModelGroupFromDefaults, type NewSessionAgentKind, type NewSessionRuntime } from './newSession';

export interface NewSessionHostDefaults {
  deviceId: string;
  byAgent: Partial<Record<NewSessionAgentKind, NewSessionRuntime | null>>;
  permissionModeByAgent?: Partial<Record<NewSessionAgentKind, string>>;
  selectedAgentKind?: NewSessionAgentKind;
  selectedModelGroup?: { type: 'route'; id: string } | null;
}

const cache = new Map<string, NewSessionHostDefaults>();
type ModelGroupPushListener = (deviceId: string, selection: NonNullable<NewSessionHostDefaults['selectedModelGroup']> | null) => void;
const modelGroupPushListeners = new Set<ModelGroupPushListener>();

export function subscribeNewSessionHostModelGroupPush(listener: ModelGroupPushListener): () => void {
  modelGroupPushListeners.add(listener);
  return () => { modelGroupPushListeners.delete(listener); };
}

export function applyNewSessionHostModelGroupPush(deviceId: string, payload: unknown): void {
  if (!modelGroupPushListeners.size || !payload || typeof payload !== 'object') return;
  const defaultsByVendor = payload as Record<string, unknown>;
  for (const vendor of ['claudeCode', 'codex', 'pi']) {
    const selection = hostDraftModelGroupFromDefaults(defaultsByVendor[vendor]);
    if (selection !== undefined) {
      for (const listener of modelGroupPushListeners) listener(deviceId, selection);
      return;
    }
  }
}

export const clearNewSessionHostDefaults = () => cache.clear();
subscribeMobileAuthOwner(clearNewSessionHostDefaults);
subscribeSelfHostedRelayRoute(clearNewSessionHostDefaults);

export function getNewSessionHostDefaults(deviceId: string): NewSessionHostDefaults | null {
  const cached = cache.get(deviceId);
  const saved = getColdStartValue('defaults', deviceId, { allowRetainedDisplay: true });
  if (!saved) return cached ?? null;
  const { selectedModelGroup, selectedAgentKind, permissionModeByAgent, ...byAgent } = saved;
  if (cached && (selectedModelGroup === undefined || cached.selectedModelGroup !== undefined)
    && (selectedAgentKind === undefined || cached.selectedAgentKind !== undefined)
    && (permissionModeByAgent === undefined || cached.permissionModeByAgent !== undefined)
    && Object.keys(byAgent).every(agent => Object.hasOwn(cached.byAgent, agent))) return cached;
  const mergedPermissions = {
    ...(permissionModeByAgent as Partial<Record<NewSessionAgentKind, string>> | undefined),
    ...cached?.permissionModeByAgent,
  };
  const merged: NewSessionHostDefaults = {
    deviceId,
    byAgent: { ...byAgent, ...cached?.byAgent },
    ...(Object.keys(mergedPermissions).length > 0 ? { permissionModeByAgent: mergedPermissions } : {}),
    ...(selectedAgentKind !== undefined
      ? { selectedAgentKind }
      : cached?.selectedAgentKind !== undefined
        ? { selectedAgentKind: cached.selectedAgentKind }
        : {}),
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
    ...(cached?.selectedModelGroup !== undefined ? { selectedModelGroup: cached.selectedModelGroup } : {}),
  };
  return merged;
}

export function cacheNewSessionHostDefaults(
  next: NewSessionHostDefaults,
  expected: NewSessionHostDefaults | null,
): NewSessionHostDefaults {
  const current = cache.get(next.deviceId);
  const saved = getNewSessionHostDefaults(next.deviceId);
  const byAgent = { ...saved?.byAgent, ...next.byAgent };
  if (current && current !== expected) {
    for (const agent of Object.keys(current.byAgent) as NewSessionAgentKind[]) {
      if (current.byAgent[agent] !== expected?.byAgent[agent]) {
        byAgent[agent] = current.byAgent[agent];
      }
    }
  }
  const permissionModeByAgent = {
    ...saved?.permissionModeByAgent,
    ...next.permissionModeByAgent,
  };
  if (current && current !== expected && current.permissionModeByAgent) {
    for (const agent of Object.keys(current.permissionModeByAgent) as NewSessionAgentKind[]) {
      if (current.permissionModeByAgent[agent] !== expected?.permissionModeByAgent?.[agent]) {
        permissionModeByAgent[agent] = current.permissionModeByAgent[agent];
      }
    }
  }
  const modelGroupChangedDuringRead = current && current !== expected
    && current.selectedModelGroup !== undefined
    && current.selectedModelGroup !== expected?.selectedModelGroup;
  const selectedAgentKind = next.selectedAgentKind !== undefined
    ? next.selectedAgentKind
    : saved?.selectedAgentKind;
  const selectedModelGroup = modelGroupChangedDuringRead
    ? current.selectedModelGroup
    : next.selectedModelGroup !== undefined
      ? next.selectedModelGroup
      : saved?.selectedModelGroup;
  const hasPermissions = Object.keys(permissionModeByAgent).length > 0;
  const merged: NewSessionHostDefaults = {
    ...next,
    byAgent,
    ...(hasPermissions ? { permissionModeByAgent } : {}),
    ...(selectedAgentKind !== undefined ? { selectedAgentKind } : {}),
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
  };
  putColdStartValue('defaults', next.deviceId, {
    ...byAgent,
    ...(hasPermissions ? { permissionModeByAgent } : {}),
    ...(selectedAgentKind !== undefined ? { selectedAgentKind } : {}),
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
  });
  cache.set(next.deviceId, merged);
  return merged;
}

export function rememberNewSessionHostRuntime(
  deviceId: string,
  runtime: NewSessionRuntime,
  options?: { selectedModelGroup?: { type: 'route'; id: string } | null },
): void {
  const current = getNewSessionHostDefaults(deviceId);
  const selectedModelGroup = options && 'selectedModelGroup' in options
    ? options.selectedModelGroup
    : current?.selectedModelGroup;
  cacheNewSessionHostDefaults({
    deviceId,
    byAgent: { ...current?.byAgent, [runtime.agentKind]: runtime },
    ...(current?.permissionModeByAgent ? { permissionModeByAgent: current.permissionModeByAgent } : {}),
    ...(current?.selectedAgentKind ? { selectedAgentKind: current.selectedAgentKind } : {}),
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
  }, current);
  void flushColdStartCache();
}

export function rememberNewSessionHostModelGroup(
  deviceId: string,
  selection: { type: 'route'; id: string } | null,
): void {
  const current = getNewSessionHostDefaults(deviceId);
  const byAgent = current?.byAgent ?? {};
  const permissionModeByAgent = current?.permissionModeByAgent;
  const selectedAgentKind = current?.selectedAgentKind;
  putColdStartValue('defaults', deviceId, {
    ...byAgent,
    ...(permissionModeByAgent ? { permissionModeByAgent } : {}),
    ...(selectedAgentKind ? { selectedAgentKind } : {}),
    selectedModelGroup: selection,
  });
  void flushColdStartCache();
  cache.set(deviceId, {
    deviceId,
    byAgent,
    ...(permissionModeByAgent ? { permissionModeByAgent } : {}),
    ...(selectedAgentKind ? { selectedAgentKind } : {}),
    selectedModelGroup: selection,
  });
}
