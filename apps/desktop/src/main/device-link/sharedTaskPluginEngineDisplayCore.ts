import {
  parseSessionPluginEngineDisplay,
  parseSessionRemoteModelDisplay,
  type SessionPluginEngineDisplay,
  type SessionRemoteModelDisplay,
} from '@cindy/maker-shared';
import {
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityEngine,
  isAntigravityProviderId,
} from '@cindy/maker-shared/branding';
import {
  findCatalogModel,
  type AgentKind,
  type Provider,
  type ProviderView,
} from '@cindy/model-providers';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  byokMessagesEffortOptions,
  isPluginEngineEffort,
  isPluginEngineKind,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineProviderId,
  type PluginEngineEffort,
  type PluginEngineModel,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';

const SHARED_GUEST_DISPLAY_ICON_MAX_CHARS = 64 * 1024;
const REMOTE_ENGINE_DISPLAY_TIMEOUT_MS = 1_500;
const ROUTE_PATCH_KEYS = ['agentKind', 'providerId', 'model', 'effort', 'agentDeviceId'] as const;
const HOST_MODEL_AGENTS: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

export interface SharedTaskPluginEngineSessionFields {
  agentKind?: unknown;
  providerId?: unknown;
  model?: unknown;
  effort?: unknown;
  agentDeviceId?: unknown;
}

export interface SharedTaskPluginEngineDisplayDeps {
  listLocalPluginEngines(providerId: string, model: string): Promise<readonly PluginEngineView[]> | readonly PluginEngineView[];
  listRemotePluginEngines?(deviceId: string): Promise<readonly PluginEngineView[]>;
  listRemoteProviders?(deviceId: string): Promise<readonly ProviderView[]>;
  findHostProvider?(providerId: string): Provider | undefined;
  readSessionRoute?(sessionId: string): Promise<SharedTaskPluginEngineSessionFields | null>;
  selfDeviceId?(): string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function builtinAgentKindOf(value: unknown): AgentKind | null {
  if (value === 'cc' || value === 'claude-code') return 'claude-code';
  if (value === 'codex') return 'codex';
  if (value === 'pi') return 'pi';
  return null;
}

function resolveSessionEffort(
  model: PluginEngineModel | undefined,
  requested: unknown,
): PluginEngineEffort | undefined {
  if (!model) return undefined;
  if (isPluginEngineEffort(requested) && model.efforts?.includes(requested)) {
    return requested;
  }
  const fallback = model.declaredDefaultEffort !== undefined
    ? model.declaredDefaultEffort
    : model.defaultEffort;
  return isPluginEngineEffort(fallback) && model.efforts?.includes(fallback)
    ? fallback
    : undefined;
}

function resolveHostRoutedModelDisplay(
  provider: Provider | undefined,
  engine: PluginEngineView | undefined,
  hostProviderId: string,
  modelId: string,
  requestedEffort: unknown,
): { modelName?: string; effort?: PluginEngineEffort } {
  if (!provider) return {};
  if (hostProviderId.startsWith('byok-')) {
    if (provider.source !== 'organization') return {};
    const bound = engine?.boundByokModels !== undefined
      ? provider.byokPluginModels?.find((item) => item.id === modelId)
      : undefined;
    const model = bound ?? findCatalogModel(provider, modelId, 'claude-code', { exact: true });
    if (!model) return {};
    const { efforts, defaultEffort } = byokMessagesEffortOptions(model);
    const effort = efforts.find((item) => item === requestedEffort) ?? defaultEffort ?? undefined;
    return {
      ...(model.name ? { modelName: model.name } : {}),
      ...(effort ? { effort } : {}),
    };
  }
  for (const agent of HOST_MODEL_AGENTS) {
    const exact = findCatalogModel(provider, modelId, agent, { exact: true });
    if (exact) {
      const effort = isPluginEngineEffort(requestedEffort) && exact.efforts?.includes(requestedEffort)
        ? requestedEffort
        : (isPluginEngineEffort(exact.defaultEffort) && exact.efforts?.includes(exact.defaultEffort)
            ? exact.defaultEffort
            : undefined);
      return {
        ...(exact.name ? { modelName: exact.name } : {}),
        ...(effort ? { effort } : {}),
      };
    }
  }
  for (const agent of HOST_MODEL_AGENTS) {
    for (const candidate of provider.models[agent] ?? []) {
      if (candidate.selectedInterface?.wireModelId === modelId) {
        const effort = isPluginEngineEffort(requestedEffort) && candidate.efforts?.includes(requestedEffort)
          ? requestedEffort
          : (isPluginEngineEffort(candidate.defaultEffort) && candidate.efforts?.includes(candidate.defaultEffort)
              ? candidate.defaultEffort
              : undefined);
        return {
          ...(candidate.name ? { modelName: candidate.name } : {}),
          ...(effort ? { effort } : {}),
        };
      }
    }
  }
  return {};
}

async function readWithTimeout<T>(
  read: () => Promise<readonly T[]>,
  timeoutMs: number,
): Promise<readonly T[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read().catch(() => []),
      new Promise<readonly T[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolveSharedTaskPluginEngineDisplay(
  session: SharedTaskPluginEngineSessionFields,
  deps: SharedTaskPluginEngineDisplayDeps,
): Promise<SessionPluginEngineDisplay | null> {
  if (!isPluginEngineKind(session.agentKind)) return null;
  const providerId = trimmedString(session.providerId);
  if (!providerId) return null;
  const modelId = trimmedString(session.model);
  const agentDeviceId = trimmedString(session.agentDeviceId) || null;
  const selfId = deps.selfDeviceId?.() ?? null;
  const isRemoteAgent = Boolean(agentDeviceId && agentDeviceId !== selfId);

  let engines: readonly PluginEngineView[] = [];
  if (isRemoteAgent) {
    if (deps.listRemotePluginEngines) {
      engines = await readWithTimeout(
        () => deps.listRemotePluginEngines!(agentDeviceId!),
        REMOTE_ENGINE_DISPLAY_TIMEOUT_MS,
      );
    }
  } else {
    try {
      engines = await deps.listLocalPluginEngines(providerId, modelId);
    } catch {
      engines = [];
    }
  }

  const parsed = parsePluginEngineProviderId(providerId);
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const lookupProviderId = hostProviderId && parsed
    ? pluginEngineProviderId(parsed.engineKey)
    : providerId;
  const matchedEngine = engines.find((item) => item.providerId === lookupProviderId)
    ?? (parsed?.suffix
      ? engines.find((item) => item.key === parsed.engineKey)
      : undefined);

  let engineName: string | undefined;
  let harnessBrand: 'antigravity' | undefined;
  let iconDataUrl: string | undefined;

  if (matchedEngine) {
    const baseEngine = matchedEngine.accountProviderOf
      ? engines.find((item) => item.key === matchedEngine.accountProviderOf)
      : matchedEngine;
    const rawName = baseEngine?.declaredName?.trim()
      || baseEngine?.name?.trim()
      || matchedEngine.declaredName?.trim()
      || matchedEngine.name?.trim()
      || '';
    const antigravity = isAntigravityEngine({
      ghostId: matchedEngine.ghostId,
      providerId: matchedEngine.providerId,
      name: rawName,
      harnessBrand: matchedEngine.harnessBrand,
    });
    engineName = antigravity ? GOOGLE_GEMINI_PROVIDER_NAME : (rawName || undefined);
    if (antigravity) {
      harnessBrand = 'antigravity';
    } else if (
      typeof matchedEngine.iconDataUrl === 'string'
      && matchedEngine.iconDataUrl.startsWith('data:image/')
      && matchedEngine.iconDataUrl.length <= SHARED_GUEST_DISPLAY_ICON_MAX_CHARS
    ) {
      iconDataUrl = matchedEngine.iconDataUrl;
    }
  } else if (isAntigravityProviderId(providerId)) {
    engineName = GOOGLE_GEMINI_PROVIDER_NAME;
    harnessBrand = 'antigravity';
  }

  let modelName: string | undefined;
  let effort: PluginEngineEffort | undefined;
  if (modelId && modelId !== PLUGIN_ENGINE_DEFAULT_MODEL) {
    if (hostProviderId && !isRemoteAgent) {
      const hostResolved = resolveHostRoutedModelDisplay(
        deps.findHostProvider?.(hostProviderId),
        matchedEngine,
        hostProviderId,
        modelId,
        session.effort,
      );
      modelName = hostResolved.modelName;
      effort = hostResolved.effort;
    } else if (matchedEngine) {
      const matchedModel = matchedEngine.models.find((item) => item.id === modelId)
        ?? matchedEngine.disabledModels?.find((item) => item.id === modelId);
      if (matchedModel) {
        modelName = matchedModel.displayName.trim() || undefined;
        effort = resolveSessionEffort(matchedModel, session.effort);
      }
    }
  }

  return parseSessionPluginEngineDisplay({
    ...(engineName ? { engineName } : {}),
    ...(modelName ? { modelName } : {}),
    ...(effort ? { effort } : {}),
    ...(harnessBrand ? { harnessBrand } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
  });
}

export async function resolveSharedTaskRemoteModelDisplay(
  session: SharedTaskPluginEngineSessionFields,
  deps: SharedTaskPluginEngineDisplayDeps,
): Promise<SessionRemoteModelDisplay | null> {
  const agentKind = builtinAgentKindOf(session.agentKind);
  if (!agentKind) return null;
  const agentDeviceId = trimmedString(session.agentDeviceId) || null;
  const selfId = deps.selfDeviceId?.() ?? null;
  if (!agentDeviceId || agentDeviceId === selfId) return null;
  const modelId = trimmedString(session.model);
  if (!modelId || !deps.listRemoteProviders) return null;
  const providers = await readWithTimeout(
    () => deps.listRemoteProviders!(agentDeviceId),
    REMOTE_ENGINE_DISPLAY_TIMEOUT_MS,
  );
  if (providers.length === 0) return null;
  const providerId = trimmedString(session.providerId) || null;
  const routeProvider = providerId ? providers.find((item) => item.id === providerId) : undefined;
  let matchedProvider: ProviderView | undefined = routeProvider;
  let matchedModel = routeProvider
    ? findCatalogModel(routeProvider, modelId, agentKind, { exact: true })
      ?? findCatalogModel(routeProvider, modelId, agentKind)
    : undefined;
  if (!matchedModel) {
    for (const candidate of providers) {
      const found = findCatalogModel(candidate, modelId, agentKind, { exact: true })
        ?? findCatalogModel(candidate, modelId, agentKind);
      if (found) {
        matchedProvider = candidate;
        matchedModel = found;
        break;
      }
    }
  }
  if (!matchedModel) return null;
  const requestedEffort = trimmedString(session.effort);
  const supportsEffort = Array.isArray(matchedModel.efforts)
    && matchedModel.efforts.length > 0
    && !(agentKind === 'pi' && matchedModel.thinkingToggle === true);
  const effort = supportsEffort && requestedEffort
    ? matchedModel.efforts.find((item) => item === requestedEffort)
    : undefined;
  const effortDisplayName = effort ? matchedModel.effortDisplayNames?.[effort] : undefined;
  return parseSessionRemoteModelDisplay({
    ...(matchedModel.name ? { modelName: matchedModel.name } : {}),
    ...(effort ? { effort } : {}),
    ...(effortDisplayName ? { effortDisplayName } : {}),
    ...(matchedModel.icon ? { modelIcon: matchedModel.icon } : {}),
    ...(typeof matchedProvider?.logoKind === 'string' ? { providerLogoKind: matchedProvider.logoKind } : {}),
  });
}

export function shouldEnrichSharedGuestSessionPush(channel: string, payload: unknown): boolean {
  const record = asRecord(payload);
  if (!record) return false;
  if (channel === 'local-db:sessions:created') {
    const row = asRecord(record.session) ?? record;
    return isPluginEngineKind(row.agentKind) || Boolean(trimmedString(row.agentDeviceId));
  }
  if (channel === 'local-db:sessions:patched') {
    const patch = asRecord(record.patch);
    if (!patch || typeof record.sessionId !== 'string' || !record.sessionId) return false;
    return ROUTE_PATCH_KEYS.some((key) => key in patch);
  }
  return false;
}

export async function enrichSharedGuestSessionRow<T>(
  session: T,
  deps: SharedTaskPluginEngineDisplayDeps,
): Promise<T> {
  const record = asRecord(session);
  if (!record) return session;
  if (isPluginEngineKind(record.agentKind)) {
    const display = await resolveSharedTaskPluginEngineDisplay(record, deps);
    if (!display) return session;
    return { ...record, pluginEngineDisplay: display } as T;
  }
  const remoteDisplay = await resolveSharedTaskRemoteModelDisplay(record, deps);
  if (!remoteDisplay) return session;
  return { ...record, remoteModelDisplay: remoteDisplay } as T;
}

export async function enrichSharedGuestSessionPush(
  channel: string,
  payload: unknown,
  deps: SharedTaskPluginEngineDisplayDeps,
): Promise<unknown> {
  const record = asRecord(payload);
  if (!record) return payload;
  if (channel === 'local-db:sessions:created') {
    if ('session' in record) {
      const enriched = await enrichSharedGuestSessionRow(record.session, deps);
      return enriched === record.session ? payload : { ...record, session: enriched };
    }
    return enrichSharedGuestSessionRow(payload, deps);
  }
  if (channel !== 'local-db:sessions:patched') return payload;
  const patch = asRecord(record.patch);
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
  if (!patch || !sessionId || !ROUTE_PATCH_KEYS.some((key) => key in patch)) return payload;
  const base = deps.readSessionRoute ? await deps.readSessionRoute(sessionId).catch(() => null) : null;
  const merged: SharedTaskPluginEngineSessionFields = {
    agentKind: 'agentKind' in patch ? patch.agentKind : base?.agentKind,
    providerId: 'providerId' in patch ? patch.providerId : base?.providerId,
    model: 'model' in patch ? patch.model : base?.model,
    effort: 'effort' in patch ? patch.effort : base?.effort,
    agentDeviceId: 'agentDeviceId' in patch ? patch.agentDeviceId : base?.agentDeviceId,
  };
  const isPlugin = isPluginEngineKind(merged.agentKind);
  const pluginEngineDisplay = isPlugin
    ? await resolveSharedTaskPluginEngineDisplay(merged, deps)
    : null;
  const remoteModelDisplay = isPlugin
    ? null
    : await resolveSharedTaskRemoteModelDisplay(merged, deps);
  return {
    ...record,
    patch: {
      ...patch,
      pluginEngineDisplay,
      remoteModelDisplay,
    },
  };
}
