import type { PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';

const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

// Persist the picker inputs only. Internal recovery, authorization and execution state
// must go through the same live checks after restart as an ordinary pending switch.
export function sanitizePendingRemoteModelChoice(raw: unknown): PendingAgentSwitchIntent | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  const { targetAgentKind, targetAgentDeviceId, model, providerId, effort, fastMode, thinking, confirmedContextWindow } = value;
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' &&
      targetAgentKind !== 'pi' && targetAgentKind !== 'acp') return;
  if (typeof targetAgentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(targetAgentDeviceId) ||
      !id(model) || (providerId !== null && providerId !== undefined && !id(providerId))) return;
  return {
    targetAgentKind, targetAgentDeviceId, model,
    providerId,
    ...(value.sameAgentSelection === true ? { sameAgentSelection: true } : {}),
    ...(id(effort) ? { effort } : {}),
    ...(typeof fastMode === 'boolean' || fastMode === 'ultrafast' ? { fastMode } : {}),
    ...(typeof thinking === 'boolean' ? { thinking } : {}),
    ...(typeof confirmedContextWindow === 'number' && Number.isSafeInteger(confirmedContextWindow) &&
      confirmedContextWindow > 0 ? { confirmedContextWindow } : {}),
  };
}
