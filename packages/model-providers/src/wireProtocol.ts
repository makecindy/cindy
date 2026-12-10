import { compatibilityProtocol } from '@cindy/model-compat/protocol';
import type { AgentKind, ProviderWireProtocol } from './types.js';

export function defaultWireProtocol(agent: AgentKind): ProviderWireProtocol {
  if (agent === 'claude-code') return 'anthropic-messages';
  if (agent === 'pi') return 'openai-chat';
  return 'openai-responses';
}

export function providerWireProtocolForApi(
  api: string | null | undefined,
): ProviderWireProtocol | undefined {
  const protocol = compatibilityProtocol(api);
  return protocol === 'anthropic'
    ? 'anthropic-messages'
    : protocol === 'google'
      ? 'google-generative-ai'
      : protocol ?? undefined;
}
