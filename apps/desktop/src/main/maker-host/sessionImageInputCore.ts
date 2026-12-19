import { classifyVisionCapability, findCatalogModel, type AgentKind, type Catalog } from '@cindy/model-providers';
import type { EngineKind, UserMessage } from '@cindy/maker-core';
import { createModelImageInputUnsupportedError } from '../../shared/inputError.js';
import { sessionModelInterface } from './session-model-interface.js';

export type ContextProviderIdResolver = (
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
) => string | null;

export interface SessionImageInputSubject {
  id: string;
  agentKind: EngineKind;
  model: string | null | undefined;
  agentDeviceId?: string | null;
}

export interface SessionImageInputDeps {
  getCatalog(): Pick<Catalog, 'providers' | 'modelRegistry'>;
  getSessionProvider(sessionId: string): string | null;
  resolveContextProviderId: ContextProviderIdResolver;
}

export function userMessageContainsImage(message: UserMessage): boolean {
  return Array.isArray(message.content) && message.content.some((block) => block.type === 'image');
}

export function resolveSessionSupportsImageInput(input: {
  sessionId: string;
  agentKind: EngineKind;
  model: string | null | undefined;
  providerId: string | null | undefined;
  catalog: Pick<Catalog, 'providers' | 'modelRegistry'>;
  resolveContextProviderId: ContextProviderIdResolver;
}): boolean | null {
  const { sessionId, agentKind, model, providerId, catalog, resolveContextProviderId } = input;
  if (agentKind !== 'claude-code' && agentKind !== 'codex') return null;
  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  if (!trimmedModel) return null;

  const resolvedProviderId =
    providerId ?? resolveContextProviderId(catalog, agentKind, providerId, trimmedModel);
  const provider = resolvedProviderId
    ? catalog.providers.find((entry) => entry.id === resolvedProviderId)
    : undefined;
  const catalogModel = provider ? findCatalogModel(provider, trimmedModel, agentKind) : undefined;

  if (provider && catalogModel) {
    try {
      const selected = sessionModelInterface(
        sessionId,
        provider.id,
        agentKind,
        catalogModel,
        catalog.modelRegistry,
        undefined,
        { readOnly: true },
      );
      if (selected?.defaults.supportsImageInput !== undefined) {
        return selected.defaults.supportsImageInput;
      }
      if (selected?.defaults.modalities) {
        return selected.defaults.modalities.input.includes('image');
      }
    } catch {
    }
    if (catalogModel.supportsImageInput !== undefined) return catalogModel.supportsImageInput;
    if (catalogModel.modalities) return catalogModel.modalities.input.includes('image');
    const capability = classifyVisionCapability(catalogModel.id);
    return capability === 'unknown' ? null : capability === 'vision';
  }

  return classifyVisionCapability(trimmedModel) === 'no-vision' ? false : null;
}

export function assertSessionImageInputSupported(
  session: SessionImageInputSubject,
  message: UserMessage,
  deps: SessionImageInputDeps,
): void {
  if (session.agentDeviceId) return;
  if (session.agentKind !== 'claude-code' && session.agentKind !== 'codex') return;
  if (!userMessageContainsImage(message)) return;
  const supported = resolveSessionSupportsImageInput({
    sessionId: session.id,
    agentKind: session.agentKind,
    model: session.model,
    providerId: deps.getSessionProvider(session.id),
    catalog: deps.getCatalog(),
    resolveContextProviderId: deps.resolveContextProviderId,
  });
  if (supported === false) {
    throw createModelImageInputUnsupportedError();
  }
}
