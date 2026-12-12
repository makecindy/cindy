import type {
  AgentKind,
  CatalogModel,
  CodexCompatibilityWireProtocol,
  Provider,
  ProviderWireProtocol,
} from './types.js';

function isCodexCompatibilityWireProtocol(
  protocol: ProviderWireProtocol | undefined,
): protocol is CodexCompatibilityWireProtocol {
  return protocol === 'openai-chat' || protocol === 'anthropic-messages';
}

export function resolveCodexCompatibilityWireProtocol(
  provider: Pick<Provider, 'routing'>,
  agent: AgentKind | null | undefined,
  model: Pick<CatalogModel, 'codexCompatibilityWireProtocol'> | null | undefined,
): CodexCompatibilityWireProtocol | null {
  if (agent !== 'codex') return null;
  if (model?.codexCompatibilityWireProtocol) {
    return model.codexCompatibilityWireProtocol;
  }
  const providerProtocol = provider.routing.codex?.wireProtocol;
  return isCodexCompatibilityWireProtocol(providerProtocol) ? providerProtocol : null;
}
