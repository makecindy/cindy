import {
  isOpenAiSubscriptionProvider,
  resolvePiModelRoute,
  type AgentKind,
  type CatalogModel,
  type Provider,
  type RoutingDescriptor,
} from '@cindy/model-providers';
import { isGeminiChatEndpoint } from '../../shared/geminiApiConnection.js';

export function usesDirectTextRoute(provider: Provider): boolean {
  return provider.source !== 'builtin'
    && !isOpenAiSubscriptionProvider(provider)
    && provider.auth.native !== 'claude'
    && provider.auth.native !== 'xai';
}

export function resolveDirectTextRoute(
  provider: Provider,
  agent: AgentKind,
  model: CatalogModel | undefined,
): RoutingDescriptor | null {
  const routing = provider.routing[agent];
  if (!provider.agents.includes(agent) || !routing || routing.disabled) return null;
  if (!['api-key-header', 'oauth-token', 'none'].includes(routing.authStrategy)) return null;
  const defaultWire = routing.wireProtocol
    ?? (agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses');
  const api = model?.api ?? model?.piApi ?? model?.route?.wireProtocol;
  const googleChat = defaultWire === 'openai-chat' && isGeminiChatEndpoint(routing.upstream)
    && api === 'google-generative-ai'
    && !model?.route?.requestPath && !routing.requestPath
    && (!model?.route?.baseUrl || isGeminiChatEndpoint(model.route.baseUrl)
      || model.route.baseUrl.replace(/\/+$/, '') === 'https://generativelanguage.googleapis.com/v1beta');
  const target = googleChat
    ? { baseUrl: routing.upstream, wireProtocol: 'openai-chat' as const }
    : resolvePiModelRoute(model, { baseUrl: routing.upstream, wireProtocol: defaultWire });
  if (!target?.baseUrl.trim()) return null;
  const requestPath = target.requestPath
    ?? (target.baseUrl === routing.upstream && target.wireProtocol === defaultWire ? routing.requestPath : undefined);
  return { ...routing, upstream: target.baseUrl, wireProtocol: target.wireProtocol, requestPath };
}
