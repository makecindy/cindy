import { classifyVisionCapability, findCatalogModel, type AgentKind, type Catalog, type CatalogModel } from '@cindy/model-providers';
import type { EngineKind, UserMessage } from '@cindy/maker-core';
import { getAgentInputAttachmentBlockType } from '../../shared/agentInputQueue.js';
import { createModelImageInputUnsupportedError } from '../../shared/inputError.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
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

export function queuedFilesContainImage(files: unknown): boolean {
  return Array.isArray(files) && files.some((file) =>
    Boolean(file && typeof file === 'object')
    && (file as { category?: unknown }).category === 'image'
    && typeof (file as { ext?: unknown }).ext === 'string'
    && getAgentInputAttachmentBlockType('image', (file as { ext: string }).ext) === 'image',
  );
}

export interface LocalCodexImageInputSessionRow {
  source?: string | null; status?: string | null; agentKind?: string | null; model?: string | null;
  providerId?: string | null; remoteHostId?: string | null; agentDeviceId?: string | null;
  orcaRole?: string | null; orcaRemoteLead?: string | null; scheduledModelBaseline?: string | null;
}

export interface PreSendLocalCodexImageInputDeps {
  readSessionRow(sessionId: string): Promise<LocalCodexImageInputSessionRow | null | undefined>;
  isSharedTaskActive(sessionId: string): boolean;
  getRuntimeControlSnapshot(sessionId: string): {
    pending: unknown; generation: number;
    effectiveOverride?: { agentKind: string; model: string | null; providerId: string | null; agentDeviceId?: string | null } | null;
  };
  hasPendingAgentSwitch(sessionId: string): boolean;
  restorePendingAgentSwitch?(sessionId: string): Promise<unknown> | unknown;
  getLiveSession(sessionId: string): { agentKind?: string | null; model?: string | null } | null | undefined;
  hasSessionProvider(sessionId: string): boolean;
  getSessionProvider(sessionId: string): string | null;
  getCatalog(): Pick<Catalog, 'providers' | 'modelRegistry'>;
  hasActiveModelGroupBinding(sessionId: string, row: LocalCodexImageInputSessionRow): Promise<boolean>;
  onRejected(): never;
}

export async function assertPreSendLocalCodexImageInput(
  sessionId: string,
  requestedRoute: unknown,
  deps: PreSendLocalCodexImageInputDeps,
): Promise<void> {
  const row = await deps.readSessionRow(sessionId);
  if (row?.source !== 'desktop' || row.status !== 'active' || row.agentKind !== 'codex' || row.remoteHostId ||
      row.agentDeviceId || row.orcaRole || row.orcaRemoteLead || deps.isSharedTaskActive(sessionId) ||
      parseScheduledModelBaseline(row.scheduledModelBaseline)) return;
  const control = deps.getRuntimeControlSnapshot(sessionId);
  if (control.pending || deps.hasPendingAgentSwitch(sessionId)) return;
  const live = deps.getLiveSession(sessionId);
  const route = control.effectiveOverride ?? {
    agentKind: live?.agentKind ?? row.agentKind,
    model: live?.model ?? row.model,
    providerId: deps.hasSessionProvider(sessionId) ? deps.getSessionProvider(sessionId) : row.providerId,
    agentDeviceId: row.agentDeviceId,
  };
  if (route.agentKind !== 'codex' || route.agentDeviceId || !route.model || !route.providerId) return;
  if (requestedRoute && typeof requestedRoute === 'object') {
    const candidate = requestedRoute as Record<string, unknown>;
    if ((candidate.agentKind !== undefined && candidate.agentKind !== route.agentKind) ||
        (candidate.model !== undefined && candidate.model !== route.model) ||
        (candidate.providerId !== undefined && candidate.providerId !== route.providerId) ||
        Boolean(candidate.remoteHostId)) return;
  }
  if (!isTextOnlyCodexRoute({
    sessionId, providerId: route.providerId, model: route.model, catalog: deps.getCatalog(),
  })) return;
  await deps.restorePendingAgentSwitch?.(sessionId);
  if (deps.hasPendingAgentSwitch(sessionId) ||
      await deps.hasActiveModelGroupBinding(sessionId, row) ||
      deps.getRuntimeControlSnapshot(sessionId).generation !== control.generation ||
      deps.hasPendingAgentSwitch(sessionId)) return;
  deps.onRejected();
}

function declaredImageInput(metadata: Partial<Pick<CatalogModel, 'supportsImageInput' | 'modalities'>>): boolean | undefined {
  return metadata.supportsImageInput ?? metadata.modalities?.input.includes('image');
}

export function isTextOnlyCodexRoute(input: {
  sessionId: string;
  providerId: string;
  model: string;
  catalog: Pick<Catalog, 'providers' | 'modelRegistry'>;
}): boolean {
  const provider = input.catalog.providers.find((entry) => entry.id === input.providerId);
  const model = findCatalogModel(provider, input.model, 'codex', { exact: true });
  if (!model) return false;
  try {
    const pinned = sessionModelInterface(
      input.sessionId,
      input.providerId,
      'codex',
      model,
      input.catalog.modelRegistry,
      undefined,
      { pinnedOnly: true },
    );
    if (declaredImageInput(pinned?.defaults ?? model) !== false) return false;
    return pinned !== undefined || !model.availableInterfaces?.some(({ defaults, profileId }) =>
      profileId !== model.selectedInterface?.profileId && declaredImageInput(defaults) !== false);
  } catch {
    return false;
  }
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
      const selectedImageInput = selected ? declaredImageInput(selected.defaults) : undefined;
      if (selectedImageInput !== undefined) return selectedImageInput;
    } catch {
    }
    const catalogImageInput = declaredImageInput(catalogModel);
    if (catalogImageInput !== undefined) return catalogImageInput;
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
