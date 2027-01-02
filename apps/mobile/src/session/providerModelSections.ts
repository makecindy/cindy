import {
  actualSourceIdForModel,
  chatEligibleSourcesForModel,
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  modelSupportsFastMode,
  nativeDefaultSourceId,
  type ProviderView,
} from '@cindy/model-providers/registry';
import {
  buildProviderSections,
  isModelVisible,
  type ProviderSection,
  type SectionModel,
} from '@cindy/model-providers/sections';
import {
  resolveEffort,
  resolveProviderSwitchEffort,
} from '@cindy/model-providers/effort-resolution';
import type { AgentKind } from '@cindy/model-providers/types';

import type { MobileModelMemoryAccessors } from './draftModelMemory';
import { modelNeedsReselection } from './modelReselection';
import { isPluginEngineProviderId } from './pluginEngines';

export interface ProviderModelRow {
  provider: ProviderView;
  model: SectionModel;
}

export interface MobileModelSections {
  sections: ProviderSection[];
  connected: ProviderView[];
  activeSourceId: string | null;
}

export function buildMobileModelSections(args: {
  providers: readonly ProviderView[];
  agentKind: AgentKind;
  selectedModelId?: string;
  selectedProviderId?: string | null;
  query?: string;
  visibilityOverrides?: Record<string, boolean> | null;
  existingSessionRoute?: boolean;
}): MobileModelSections {
  const connected = connectedProvidersForAgent([...args.providers], args.agentKind);

  const resolveSourceId = args.existingSessionRoute
    ? actualSourceIdForModel
    : effectiveSourceIdForModel;
  const activeSourceId = args.selectedModelId
    ? resolveSourceId(
        [...args.providers],
        args.selectedProviderId ?? null,
        args.selectedModelId,
        args.agentKind,
      )
    : args.selectedProviderId
      ? connected.some((p) => p.id === args.selectedProviderId) ? args.selectedProviderId : null
      : nativeDefaultSourceId(connected, args.agentKind);

  const suspendedActive =
    args.existingSessionRoute && activeSourceId && !connected.some((p) => p.id === activeSourceId)
      ? args.providers.find(
          (p) =>
            p.id === activeSourceId && p.connected && p.agents.includes(args.agentKind),
        )
      : undefined;
  const sectionProviders = suspendedActive ? [...connected, suspendedActive] : connected;
  const restrictSuspended = (pid: string, mid: string): boolean =>
    !(suspendedActive && pid === suspendedActive.id && mid !== args.selectedModelId);

  const overrides = args.visibilityOverrides;
  const sections = buildProviderSections({
    providers: sectionProviders,
    agent: args.agentKind,
    selectedModelId: args.selectedModelId,
    selectedProviderId: activeSourceId,
    isVisible: overrides
      ? (pid, mid) => {
          if (!restrictSuspended(pid, mid)) return false;
          const p = sectionProviders.find((x) => x.id === pid);
          const cat = p ? getModel(p, mid, args.agentKind) : undefined;
          return isModelVisible(overrides[`${args.agentKind}:${pid}:${mid}`], cat?.defaultEnabled);
        }
      : (pid, mid) => restrictSuspended(pid, mid),
    query: args.query,
  });

  return { sections, connected, activeSourceId };
}

export function providerMonogram(name: string): string {
  const ch = Array.from(name.trim())[0] ?? '?';
  return ch.toUpperCase();
}

export function flattenProviderSections(sections: readonly ProviderSection[]): ProviderModelRow[] {
  return sections.flatMap((section) =>
    section.models.map((model) => ({ provider: section.provider, model })),
  );
}

export function isSelectedSourceDisconnected(args: {
  providers: readonly ProviderView[];
  providerId: string | null | undefined;
  modelId: string;
  agentKind: AgentKind;
  loading: boolean;
  error: string | null;
  ready?: boolean;
}): boolean {
  if (
    !args.providerId
    || isPluginEngineProviderId(args.providerId)
    || args.loading
    || args.error !== null
    || args.ready === false
  ) {
    return false;
  }
  return !chatEligibleSourcesForModel([...args.providers], args.modelId, args.agentKind, {
    includeDisabled: true,
  }).some((provider) => provider.id === args.providerId);
}

export function unavailableSelectionMessageKey(args: {
  providers: readonly ProviderView[];
  providerId: string | null | undefined;
  modelId: string;
  agentKind: AgentKind;
  visibility: Readonly<Record<string, boolean>> | null | undefined;
}) {
  const turnedOff = !!args.providerId
    && modelNeedsReselection(args.visibility, args.agentKind, args.modelId, args.providerId)
    && connectedProvidersForAgent([...args.providers], args.agentKind, { includeSuspended: true })
      .some((provider) => provider.id === args.providerId);
  return turnedOff ? 'models.unified.draftModelUnavailable' : 'models.unified.draftSourceUnavailable';
}

export interface SessionComposerSourceCatalog {
  providers: readonly ProviderView[];
  loading: boolean;
  error: string | null;
  ready?: boolean;
  unsupported?: boolean;
}

export function isSessionComposerSourceDisconnected(args: {
  session: {
    providerId?: string | null;
    model: string;
    remoteHostId?: string | null;
  } | null | undefined;
  agentKind: AgentKind;
  catalog: SessionComposerSourceCatalog;
  pluginEngineActive: boolean;
  pendingModelGroupSwitch?: boolean;
  agentSwitchPending?: boolean;
}): boolean {
  const {
    session,
    agentKind,
    catalog,
    pluginEngineActive,
    pendingModelGroupSwitch = false,
    agentSwitchPending = false,
  } = args;
  if (!session || pluginEngineActive || pendingModelGroupSwitch || catalog.unsupported) {
    return false;
  }
  const preserveSshCodexRoute = Boolean(
    session.remoteHostId
    && !agentSwitchPending
    && agentKind === 'codex'
    && (!session.providerId || session.providerId === 'openai'),
  );
  if (preserveSshCodexRoute) return false;
  return isSelectedSourceDisconnected({
    providers: catalog.providers,
    providerId: session.providerId,
    modelId: session.model,
    agentKind,
    loading: catalog.loading,
    error: catalog.error,
    ready: catalog.ready,
  });
}

export function reconcileEffortForModel(
  model: { efforts: readonly string[]; defaultEffort: string | null },
  currentEffort: string,
): string {
  const efforts = model.efforts as readonly string[];
  if (efforts.length === 0) return '';
  if (efforts.includes(currentEffort)) return currentEffort;
  if (model.defaultEffort && efforts.includes(model.defaultEffort)) return model.defaultEffort;
  return efforts[0] ?? '';
}

export interface RowSelectionResult {
  model: string;
  providerId: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export function resolveRowSelection(args: {
  row: ProviderModelRow;
  agentKind: AgentKind;
  currentModelId: string;
  currentProviderId: string | null;
  currentEffort: string;
  hasFastModeCap: boolean;
  memory?: MobileModelMemoryAccessors;
}): RowSelectionResult {
  const { row, agentKind, memory } = args;
  const efforts = row.model.efforts;
  const defaultEffort = row.model.defaultEffort;
  const providerEffort = memory?.getEffort(agentKind, row.provider.id, row.model.id);

  const sameModelSourceSwitch =
    row.model.id === args.currentModelId &&
    args.currentProviderId !== null &&
    row.provider.id !== args.currentProviderId;

  const effort = efforts.length === 0
    ? ''
    : sameModelSourceSwitch
    ? resolveProviderSwitchEffort({
        efforts,
        defaultEffort,
        providerEffort,
        fallbackEffort: args.currentEffort,
      })
    : resolveEffort({
        efforts,
        defaultEffort,
        activeEffort: args.currentEffort,
        providerEffort,
      });

  const rememberedFast = memory?.getFast(agentKind, row.provider.id, row.model.id) ?? false;
  const fastMode = isFastRestorable(
    agentKind, row.provider.id, row.model.id, [row], args.hasFastModeCap, rememberedFast,
  ) ? rememberedFast : false;

  return { model: row.model.id, providerId: row.provider.id, effort, fastMode };
}

export function isFastRestorable(
  agentKind: AgentKind,
  providerId: string,
  modelId: string,
  modelRows: readonly ProviderModelRow[],
  hasFastModeCap: boolean,
  fastMode: boolean | 'ultrafast',
): boolean {
  const row = modelRows.find((r) => r.provider.id === providerId && r.model.id === modelId);
  return !!row && hasFastModeCap && modelSupportsFastMode(row.provider, row.model.id, agentKind)
    && (fastMode !== 'ultrafast' || (agentKind === 'codex' && row.model.supportsUltrafastMode === true));
}
