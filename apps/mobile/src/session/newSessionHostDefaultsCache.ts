import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getColdStartValue, putColdStartValue } from './mobileColdStartCache';
import { hostDraftModelGroupFromDefaults, type NewSessionAgentKind, type NewSessionRuntime } from './newSession';

export interface NewSessionHostDefaults {
  deviceId: string;
  byAgent: Partial<Record<NewSessionAgentKind, NewSessionRuntime | null>>;
  /**
   * 被控电脑当前新建任务默认选中的本机自定义路由：
   * - `{ type: 'route', id }` = 新主机当前选中了该自定义路由；
   * - `null` = 新主机当前明确未选中自定义路由；
   * - `undefined` = 尚未从支持该字段的新主机读到（含旧主机与冷启动缓存）。
   */
  selectedModelGroup?: { type: 'route'; id: string } | null;
}

// Display/default-selection snapshots only. Provider availability and submission
// still use the live catalog. Refresh on each visit without hiding cached values.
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

export function getNewSessionHostDefaults(deviceId: string): NewSessionHostDefaults | null {
  const cached = cache.get(deviceId);
  if (cached) return cached;
  const byAgent = getColdStartValue('defaults', deviceId);
  return byAgent ? { deviceId, byAgent } : null;
}

export function cacheNewSessionHostDefaults(
  next: NewSessionHostDefaults,
  expected: NewSessionHostDefaults | null,
): NewSessionHostDefaults {
  const current = cache.get(next.deviceId);
  // Only the engines changed during this read outrank its response. A manual
  // Codex choice must not discard fresh Pi/Claude defaults from the same read.
  const byAgent = { ...next.byAgent };
  if (current && current !== expected) {
    for (const agent of Object.keys(current.byAgent) as NewSessionAgentKind[]) {
      if (current.byAgent[agent] !== expected?.byAgent[agent]) {
        byAgent[agent] = current.byAgent[agent];
      }
    }
  }
  const modelGroupChangedDuringRead =
    current && current !== expected && current.selectedModelGroup !== expected?.selectedModelGroup;
  const selectedModelGroup = modelGroupChangedDuringRead
    ? current.selectedModelGroup
    : next.selectedModelGroup !== undefined
      ? next.selectedModelGroup
      : current?.selectedModelGroup;
  const merged: NewSessionHostDefaults = {
    ...next,
    byAgent,
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
  };
  putColdStartValue('defaults', next.deviceId, byAgent);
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
    ...(selectedModelGroup !== undefined ? { selectedModelGroup } : {}),
  }, current);
}

export function rememberNewSessionHostModelGroup(
  deviceId: string,
  selection: { type: 'route'; id: string } | null,
): void {
  const current = getNewSessionHostDefaults(deviceId);
  cache.set(deviceId, {
    deviceId,
    byAgent: current?.byAgent ?? {},
    selectedModelGroup: selection,
  });
}
