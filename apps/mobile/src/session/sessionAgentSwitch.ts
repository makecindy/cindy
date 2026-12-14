import type { MobileAgentCapabilities } from './agentCapabilities';
import { normalizePluginEngineSwitchIntent } from './pluginEngines';
import type { RemoteSession, RemoteSessionAgentSwitchIntent } from './types';

export type MobileSessionAgentKind = 'claude-code' | 'codex' | 'pi';

export function sessionAgentSwitchIntentPatch(
  value: unknown,
): {
  agentSwitchIntent: RemoteSessionAgentSwitchIntent | null;
  pluginEngineSwitchIntent: NonNullable<RemoteSession['pluginEngineSwitchIntent']> | null;
} {
  return {
    agentSwitchIntent: normalizeSessionAgentSwitchIntent(value),
    pluginEngineSwitchIntent: normalizePluginEngineSwitchIntent(value),
  };
}

export function normalizeSessionAgentSwitchIntent(
  value: unknown,
): RemoteSessionAgentSwitchIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    item.targetAgentKind !== 'claude-code'
    && item.targetAgentKind !== 'codex'
    && item.targetAgentKind !== 'pi'
  ) return null;
  if (typeof item.model !== 'string' || item.model.length === 0) return null;
  if (item.providerId != null && typeof item.providerId !== 'string') return null;
  if (item.effort !== undefined && typeof item.effort !== 'string') return null;
  if (item.fastMode !== undefined && (typeof item.fastMode !== 'boolean' && item.fastMode !== 'ultrafast')) return null;
  if (
    item.agentDeviceId !== undefined
    && item.agentDeviceId !== null
    && (typeof item.agentDeviceId !== 'string' || item.agentDeviceId.length === 0)
  ) return null;
  return {
    targetAgentKind: item.targetAgentKind,
    ...(item.preparation === 'preparing' || item.preparation === 'failed' ? { preparation: item.preparation } : {}),
    ...(typeof item.preparationError === 'string' ? { preparationError: item.preparationError.slice(0, 4000) } : {}),
    model: item.model,
    providerId: typeof item.providerId === 'string' ? item.providerId : null,
    ...(typeof item.effort === 'string' && item.effort.length > 0
      ? { effort: item.effort }
      : {}),
    ...((typeof item.fastMode === 'boolean' || item.fastMode === 'ultrafast') ? { fastMode: item.fastMode } : {}),
    ...(item.agentDeviceId !== undefined
      ? { agentDeviceId: item.agentDeviceId as string | null }
      : {}),
  };
}

export function sessionAgentKind(session: Pick<RemoteSession, 'agentKind'>): MobileSessionAgentKind {
  return session.agentKind === 'codex' || session.agentKind === 'pi'
    ? session.agentKind
    : 'claude-code';
}

export function supportsMobileSessionAgentSwitch(
  session: Pick<RemoteSession, 'remoteHostId' | 'orcaRole'>,
  capabilities: MobileAgentCapabilities | null,
): boolean {
  return capabilities?.supportsSessionAgentSwitch === true
    && !session.remoteHostId;
}

export function mobileAgentLabel(agentKind: MobileSessionAgentKind): string {
  return agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

export function mobileAgentLabelFromUnknown(
  agentKind: unknown,
  engineName?: unknown,
  pluginEngineFallback = 'Plugin engine',
): string {
  if (agentKind === 'acp') {
    return typeof engineName === 'string' && engineName.trim() ? engineName.trim() : pluginEngineFallback;
  }
  return agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

export function mobileAgentVendor(agentKind: MobileSessionAgentKind): 'cc' | 'codex' | 'pi' {
  return agentKind === 'claude-code' ? 'cc' : agentKind;
}

export function sessionAgentRunsOnOtherComputer(
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined,
): boolean {
  return typeof session?.agentDeviceId === 'string' && session.agentDeviceId.length > 0;
}

export function intentChangesAgentLocation(
  intent: RemoteSessionAgentSwitchIntent | null | undefined,
): boolean {
  return !!intent && intent.agentDeviceId !== undefined;
}

export function effectiveAgentDeviceId(
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined,
  intent: RemoteSessionAgentSwitchIntent | null | undefined,
): string | null {
  if (intent && intent.agentDeviceId !== undefined) return intent.agentDeviceId;
  return sessionAgentRunsOnOtherComputer(session) ? session!.agentDeviceId! : null;
}

export function resolveAgentLocationPick(input: {
  movable: boolean;
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined;
  catalogDeviceId: string | null;
}): { agentDeviceId?: string | null } | null {
  const current = effectiveAgentDeviceId(input.session, null);
  if (input.catalogDeviceId === current) return {};
  return input.movable ? { agentDeviceId: input.catalogDeviceId } : null;
}

export type AgentSwitchLocationTarget =
  | { kind: 'named'; name: string }
  | { kind: 'thisComputer' }
  | { kind: 'otherComputer' };

export function readAgentSwitchLocationTarget(
  data: Record<string, unknown> | undefined,
): AgentSwitchLocationTarget | null {
  if (!data || !Object.prototype.hasOwnProperty.call(data, 'toAgentDeviceId')) return null;
  const name = typeof data.toAgentDeviceName === 'string' ? data.toAgentDeviceName.trim() : '';
  if (name) return { kind: 'named', name };
  return data.toAgentDeviceId === null ? { kind: 'thisComputer' } : { kind: 'otherComputer' };
}

export interface ComposerModelPillCopyInput {
  preparation?: 'preparing' | 'failed';
  pluginEngine?: {
    engineName: string;
    sourceName: string;
    modelSummary: string;
    isDefaultModel: boolean;
    pending: boolean;
  } | null;
  builtinModelSummary: string;
  builtinSwitch?: {
    targetAgentKind: MobileSessionAgentKind;
    switchesAgent: boolean;
  } | null;
  nextAgentDeviceName?: string | null;
  labels: {
    preparation(state: 'preparing' | 'failed'): string;
    nextAgentSwitch(agent: string, model: string): string;
    nextModelSelection(model: string): string;
  };
}

export interface ComposerModelPillCopy {
  label: string;
  accessibilityDetails: string;
}

export function resolveComposerModelPillCopy(input: ComposerModelPillCopyInput): ComposerModelPillCopy {
  const preparationLabel = input.preparation === 'preparing' || input.preparation === 'failed'
    ? input.labels.preparation(input.preparation)
    : '';
  let targetLabel: string;
  let accessibilitySummary: string;
  if (input.pluginEngine) {
    const { engineName, sourceName, modelSummary, isDefaultModel, pending } = input.pluginEngine;
    targetLabel = isDefaultModel
      ? [engineName, modelSummary].filter(Boolean).join(' · ')
      : modelSummary;
    accessibilitySummary = pending
      ? input.labels.nextAgentSwitch(sourceName, modelSummary)
      : [engineName, modelSummary].filter(Boolean).join(' · ');
  } else {
    targetLabel = input.builtinModelSummary;
    accessibilitySummary = input.builtinModelSummary && input.builtinSwitch
      ? (input.builtinSwitch.switchesAgent
          ? input.labels.nextAgentSwitch(mobileAgentLabel(input.builtinSwitch.targetAgentKind), input.builtinModelSummary)
          : input.labels.nextModelSelection(input.builtinModelSummary))
      : input.builtinModelSummary;
  }
  const accessibilityTarget = input.nextAgentDeviceName
    ? [accessibilitySummary, input.nextAgentDeviceName].filter(Boolean).join(', ')
    : accessibilitySummary;
  return {
    label: [preparationLabel, targetLabel].filter(Boolean).join(' · '),
    accessibilityDetails: [preparationLabel, accessibilityTarget].filter(Boolean).join(' · '),
  };
}
