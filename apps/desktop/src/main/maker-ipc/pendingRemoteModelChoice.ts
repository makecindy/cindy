import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';

const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

export function sanitizePendingManualModelChoice(raw: unknown): PendingAgentSwitchIntent | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  const { targetAgentKind, targetAgentDeviceId, model, providerId, effort, fastMode, thinking, confirmedContextWindow } = value;
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' &&
      targetAgentKind !== 'pi' && targetAgentKind !== 'acp') return;
  if (!id(model) || (providerId !== null && providerId !== undefined && !id(providerId))) return;
  if (targetAgentDeviceId !== null &&
    (typeof targetAgentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(targetAgentDeviceId))) return;
  if (targetAgentDeviceId === null && !id(providerId)) return;
  const axes = value.credentialSelectionAxes;
  const attribution = value.routeChangeAttribution;
  const explicitAgent = value.runtimeSource === 'agent' && !!attribution && typeof attribution === 'object'
    && 'by' in attribution && attribution.by === 'agent' && 'reason' in attribution && attribution.reason === 'explicit';
  const ownerRemotePiSelection = value.deviceLinkModelSelectionOrigin === 'owner' &&
    value.sameAgentSelection === true && value.runtimeSource === undefined && targetAgentKind === 'pi' &&
    targetAgentDeviceId !== null && !isProviderShareAgentDeviceId(targetAgentDeviceId);
  return {
    targetAgentKind, targetAgentDeviceId, model,
    providerId,
    ...(ownerRemotePiSelection ? { deviceLinkModelSelectionOrigin: 'owner' as const } : {}),
    ...(explicitAgent
      ? { runtimeSource: 'agent' as const, routeChangeAttribution: { by: 'agent' as const, reason: 'explicit' as const } } : {}),
    ...(value.sameAgentSelection === true ? { sameAgentSelection: true } : {}),
    ...(targetAgentDeviceId === null && targetAgentKind === 'codex' && providerId === 'openai'
      && value.sameAgentSelection === true && value.reselectBuiltinCodexSource === true
      ? { reselectBuiltinCodexSource: true } : {}),
    ...(targetAgentDeviceId === null && id(value.blockedLocalInputClientId)
      ? { blockedLocalInputClientId: value.blockedLocalInputClientId } : {}),
    ...(id(effort) ? { effort } : {}),
    ...(typeof fastMode === 'boolean' || fastMode === 'ultrafast' ? { fastMode } : {}),
    ...(typeof thinking === 'boolean' ? { thinking } : {}),
    ...(targetAgentDeviceId === null && axes && typeof axes === 'object'
      && 'effort' in axes && typeof axes.effort === 'boolean'
      && 'fastMode' in axes && typeof axes.fastMode === 'boolean'
      ? { credentialSelectionAxes: { effort: axes.effort, fastMode: axes.fastMode } }
      : {}),
    ...(typeof confirmedContextWindow === 'number' && Number.isSafeInteger(confirmedContextWindow) &&
      confirmedContextWindow > 0 ? { confirmedContextWindow } : {}),
  };
}
