import { isOpenAiSubscriptionProvider } from '@cindy/model-providers/provider-identity';
import { isCodexGatewayWireModel } from '@cindy/model-providers/classification';
import type { Provider } from '@cindy/model-providers/types';
import { isMobileSourceRouteProviderId } from './pluginEngineIdentity';

export type OpenAiAccountProvider = Pick<Provider, 'id' | 'auth' | 'subscriptionPool'>;
export function isSessionOpenAiAccount(providerId: string | null | undefined, provider?: OpenAiAccountProvider): boolean {
  if (isMobileSourceRouteProviderId(providerId)) return false;
  return (
    providerId === 'openai' ||
    (!!provider &&
      provider.id === providerId &&
      !provider.subscriptionPool &&
      isOpenAiSubscriptionProvider(provider))
  );
}
import type { RemoteSession } from '@/session/types';
import { isPreconditionFailedRemoteError } from '@cindy/maker-shared/device-link-contract';
export {
  summarizeAccountRateLimits,
  summarizeCodexRateLimitReset,
  summarizeContextUsage,
  summarizeSessionSpend,
} from '@cindy/maker-shared/session-controls';

export function canUseLocalCodexRateLimitControl(
  session: Pick<RemoteSession, 'agentKind' | 'model' | 'providerId' | 'remoteHostId'> | null,
  provider?: OpenAiAccountProvider,
): boolean {
  if (session?.agentKind !== 'codex' || session.remoteHostId?.trim()) return false;
  const providerId = session.providerId?.trim() ?? '';
  const model = session.model.trim();
  return (providerId === '' || isSessionOpenAiAccount(providerId, provider))
    && !isCodexGatewayWireModel(model)
    && !model.startsWith('chatgpt/')
    && !model.startsWith('xai/');
}

export function shouldFallbackToLegacyCodexUsage(error: unknown): boolean {
  return !isPreconditionFailedRemoteError(error);
}

export function sessionMenuUsageScope(session: RemoteSession): string {
  return [
    session.deviceLinkDeviceId,
    session.id,
    session.model,
    session.providerId,
    session.agentKind,
    session.remoteHostId,
    session.agentDeviceId,
    session.clearedAt,
    session.runtimeGeneration,
  ].join("\0");
}

export function buildContextUsageCreateOpts(session: RemoteSession): Record<string, unknown> {
  return {
    agentKind: session.agentKind === 'codex' || session.agentKind === 'pi'
      ? session.agentKind
      : 'claude-code',
    workingDir: session.workingDir ?? '',
    model: session.model,
    effort: session.effort,
    permissionMode: session.permissionMode,
    fastMode: session.fastMode,
  };
}
