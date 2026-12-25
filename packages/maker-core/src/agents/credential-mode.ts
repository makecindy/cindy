import type { AgentKind } from '../types/common.js';
import type { AgentCredentialMode } from '../interfaces/auth-adapter.js';
import { isCodexGatewayWireModel } from '@cindy/model-providers/classification';

export interface ResolveAgentCredentialModeOptions {
  agentKind: AgentKind;
  providerId?: string | null;
  model?: string | null;
}

export function isCindyProviderCodexRemoteCompactionRoute(input: {
  providerId: string | null | undefined;
  model: string | null | undefined;
}): boolean {
  const providerId = input.providerId?.trim() || null;
  return (
    (providerId === null || providerId === 'xd') &&
    isCodexGatewayWireModel(input.model)
  );
}

export function resolveAgentCredentialMode(
  options: ResolveAgentCredentialModeOptions,
): AgentCredentialMode | undefined {
  const providerId = options.providerId?.trim() || null;
  if (providerId === 'xd') return 'gateway-key';
  if (options.agentKind === 'claude-code' && providerId === 'anthropic') return 'oauth-bearer';
  if (options.agentKind === 'codex' && providerId === 'openai') return 'oauth-bearer';
  if (providerId) return 'provider-oauth';

  const model = options.model?.trim() ?? '';
  if (isCodexGatewayWireModel(model)) return 'gateway-key';
  if (model.startsWith('chatgpt/') || model.startsWith('xai/')) return 'provider-oauth';
  return undefined;
}

export function resolveEffectiveCredentialModeFromAuthSource(
  requested: AgentCredentialMode | undefined,
  authSource: 'oauth' | 'api-key' | undefined,
): AgentCredentialMode | undefined {
  if (requested) return requested;
  if (authSource === 'oauth') return 'oauth-bearer';
  if (authSource === 'api-key') return 'gateway-key';
  return undefined;
}

export function canReuseHostForCredentialMode(
  currentMode: AgentCredentialMode | undefined,
  requestedMode: AgentCredentialMode | undefined,
): boolean {
  if (requestedMode === 'provider-oauth' && currentMode !== undefined) return true;
  return currentMode === requestedMode;
}

export function canReuseCodexHostForCredentialMode(
  currentMode: AgentCredentialMode | undefined,
  requestedMode: AgentCredentialMode | undefined,
): boolean {
  if (requestedMode === 'gateway-key' && currentMode === 'oauth-bearer') return true;
  return canReuseHostForCredentialMode(currentMode, requestedMode);
}
