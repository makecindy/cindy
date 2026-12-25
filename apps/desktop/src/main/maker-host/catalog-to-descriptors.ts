import { isLegacyGptContextProfile } from './legacy-context-profiles.js';
import { findContextWindowModels } from '../../shared/sessionContextWindow.js';

import {
  isAgentSelectableModel,
  isModelSelectableForNewRoute,
  type Catalog,
  type CatalogModel,
  type AgentKind,
  isCustomRoutedProvider,
} from '@cindy/model-providers';
import type { ModelDescriptor } from '@cindy/maker-core';
import type { ModelCatalogOverrides } from './model-plane/localCatalogOverrides.js';

interface ModelCapabilitiesTarget {
  getCapabilities(agent: AgentKind): { availableModels: ModelDescriptor[] };
}

interface SeenModelProjection {
  index: number;
  includesCustomRoutedProvider: boolean;
}

function toDescriptor(m: CatalogModel, isPiGateway = false): ModelDescriptor {
  const d: ModelDescriptor = {
    id: m.id,
    displayName: m.name,
    contextWindow: m.contextWindow,
    efforts: m.efforts,
    defaultEffort: m.defaultEffort,
  };
  if (m.contextWindowMax !== undefined) d.contextWindowMax = m.contextWindowMax;
  if (m.description !== undefined) d.description = m.description;
  d.effortsUnknown = m.effortsUnknown === true;
  if (m.effortDisplayNames !== undefined) d.effortDisplayNames = m.effortDisplayNames;
  if (m.supportsFastMode !== undefined) d.supportsFastMode = m.supportsFastMode;
  if (m.supportsUltrafastMode !== undefined) d.supportsUltrafastMode = m.supportsUltrafastMode;
  if (m.group !== undefined) d.group = m.group;
  if (m.sortOrder !== undefined) d.sortOrder = m.sortOrder;
  if (m.mode !== undefined) d.mode = m.mode;
  if (m.defaultEnabled !== undefined) d.defaultEnabled = m.defaultEnabled;
  if (m.newSessionDefault !== undefined) d.newSessionDefault = m.newSessionDefault;
  if (m.cost !== undefined) d.cost = m.cost;
  if (m.maxOutput !== undefined) d.maxOutputTokens = m.maxOutput;
  const inputModalities = m.modalities?.input;
  const supportsImageInput = m.supportsImageInput ??
    (isPiGateway && inputModalities?.length === 0 ? undefined : inputModalities?.includes('image'));
  if (supportsImageInput !== undefined) d.supportsImageInput = supportsImageInput;
  const supportsAudioInput = m.supportsAudioInput ??
    (isPiGateway && inputModalities?.length === 0 ? undefined : inputModalities?.includes('audio'));
  if (supportsAudioInput !== undefined) d.supportsAudioInput = supportsAudioInput;
  return d;
}

function intersectPiEffortCapabilities(
  first: ModelDescriptor,
  next: ModelDescriptor,
): ModelDescriptor {
  const efforts = first.efforts.filter((effort) => next.efforts.includes(effort));
  let defaultEffort = first.defaultEffort;
  if (defaultEffort === null || !efforts.includes(defaultEffort)) {
    defaultEffort =
      next.defaultEffort !== null && efforts.includes(next.defaultEffort)
        ? next.defaultEffort
        : (efforts[0] ?? null);
  }
  const merged: ModelDescriptor = { ...first, efforts, defaultEffort };
  merged.effortsUnknown = first.effortsUnknown === true && next.effortsUnknown === true;
  return merged;
}

function mergeNewSessionDefaultMarker(
  first: ModelDescriptor,
  next: ModelDescriptor,
  agent: AgentKind,
): ModelDescriptor {
  const hasNewMarker =
    next.newSessionDefault?.includes(agent) === true &&
    first.newSessionDefault?.includes(agent) !== true;
  if (!hasNewMarker) return first;
  return {
    ...first,
    newSessionDefault: [...(first.newSessionDefault ?? []), agent],
  };
}

export function deriveAvailableModels(catalog: Catalog, agent: AgentKind): ModelDescriptor[] {
  const seen = new Map<string, SeenModelProjection>();
  const out: ModelDescriptor[] = [];
  for (const provider of catalog.providers) {
    if (provider.routing[agent]?.disabled === true) continue;
    for (const m of provider.models[agent] ?? []) {
      const userProvider = provider.source === 'user';
      const customRoutedProvider = isCustomRoutedProvider(provider);
      if (isLegacyGptContextProfile(provider, m.id)) continue;
      if (!isModelSelectableForNewRoute(m, { userProvider })) continue;
      const descriptor = toDescriptor(m, agent === 'pi' && provider.id === 'xd');
      const previous = seen.get(m.id);
      if (previous) {
        let merged = out[previous.index];
        if (agent === 'pi' && (previous.includesCustomRoutedProvider || customRoutedProvider)) {
          merged = intersectPiEffortCapabilities(merged, descriptor);
          previous.includesCustomRoutedProvider ||= customRoutedProvider;
        }
        if (provider.id === 'xd') {
          merged = mergeNewSessionDefaultMarker(merged, descriptor, agent);
        }
        out[previous.index] = merged;
        continue;
      }
      seen.set(m.id, { index: out.length, includesCustomRoutedProvider: customRoutedProvider });
      out.push(descriptor);
    }
  }
  return out;
}

export function resolvePiRuntimeModelDescriptor(
  catalog: Catalog,
  providerId: string | null | undefined,
  modelId: string,
  _options: { localOverrides?: ModelCatalogOverrides } = {},
): ModelDescriptor | null {
  const providers =
    providerId === 'cindy'
      ? catalog.providers.filter((provider) => !isCustomRoutedProvider(provider))
      : providerId
        ? catalog.providers.filter((provider) => provider.id === providerId)
        : catalog.providers;
  for (const provider of providers) {
    const model = (provider.models.pi ?? []).find((candidate) => candidate.id === modelId);
    if (model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' })) {
      return toDescriptor(model, provider.id === 'xd');
    }
  }

  return null;
}

export function resolvePiGatewayDescriptorProviderId(
  providerId: string | null | undefined,
): string {
  void providerId;
  return 'xd';
}

export { resolveVerifiedContextWindow } from '../../shared/sessionContextWindow';

export function resolveModelContextProviderId(
  catalog: Pick<Catalog, 'providers'>, agent: AgentKind, providerId: string | null | undefined, modelId: string,
  implicitDefaultProviderId?: string | null,
): string | null {
  if (agent === 'pi' && (providerId == null || providerId === 'cindy')) {
    return resolvePiGatewayDescriptorProviderId(providerId);
  }
  if (providerId) return providerId;
  const candidates = catalog.providers.filter((provider) => provider.routing[agent]?.disabled !== true &&
    findContextWindowModels(provider, agent, modelId).length > 0);
  if (candidates.length === 1) return candidates[0]!.id;
  return implicitDefaultProviderId && candidates.some((provider) => provider.id === implicitDefaultProviderId)
    ? implicitDefaultProviderId : null;
}

export function resolveModelDefaultContextWindow(
  catalog: Catalog,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): number | null {
  const source = providerId?.trim();
  if (!source) return null;
  const provider = catalog.providers.find((entry) => entry.id === source);
  if (!provider) return null;
  if (provider.routing[agent]?.disabled === true) return null;
  const model = (provider.models[agent] ?? []).find((entry) => entry.id === modelId);
  return model && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0
    ? model.contextWindow : null;
}

export function resolveModelMaxOutputTokens(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): number | null {
  if (!providerId) return null;
  const provider = catalog.providers.find((entry) => entry.id === providerId);
  if (!provider || provider.routing[agent]?.disabled === true) return null;
  const value = provider.models[agent]?.find((entry) => entry.id === modelId)?.maxOutput;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function resolveModelSupportsAudioInput(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): boolean | null {
  const source = providerId?.trim();
  if (!source) return null;
  const provider = catalog.providers.find((entry) => entry.id === source);
  if (!provider || provider.routing[agent]?.disabled === true) return null;
  const model = (provider.models[agent] ?? []).find((entry) => entry.id === modelId);
  if (!model) return null;
  if (model.supportsAudioInput !== undefined) return model.supportsAudioInput;
  if (model.modalities?.input) return model.modalities.input.includes('audio');
  return null;
}

export function refreshCatalogDerivedModels(
  target: ModelCapabilitiesTarget,
  catalog: Catalog,
): void {
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    let availableModels: ModelDescriptor[];
    try {
      availableModels = target.getCapabilities(agent).availableModels;
    } catch {
      continue;
    }
    availableModels.splice(0, availableModels.length, ...deriveAvailableModels(catalog, agent));
  }
}
