import { providerOffersModel, type AgentKind, type ProviderView } from '@cindy/model-providers';

export function shouldFallbackVendorModel(
  providers: ProviderView[],
  sessionModel: string,
  agent: AgentKind,
  context: {
    providerId?: string | null;
    hasSwitchIntent?: boolean;
    isRemote?: boolean;
  } = {},
): boolean {
  if (context.providerId || context.hasSwitchIntent || context.isRemote) return false;
  if (providers.some((p) => providerOffersModel(p, sessionModel, agent))) return false;
  const others: AgentKind[] = (['claude-code', 'codex', 'pi'] as const).filter(
    (candidate) => candidate !== agent,
  );
  return providers.some((p) =>
    others.some((other) => providerOffersModel(p, sessionModel, other)),
  );
}
