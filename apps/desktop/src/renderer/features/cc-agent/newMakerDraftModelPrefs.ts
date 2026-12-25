import {
  EFFORT_VALUES,
  effectiveSourceIdForModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

import type { Effort } from '@/lib/userPreferences.types';
import type { NewTaskPluginEngineSelection } from '../../../shared/pluginEngines';

function effortRank(effort: string): number {
  return (EFFORT_VALUES as readonly string[]).indexOf(effort);
}

function nearestSupportedEffort(efforts: readonly Effort[], target: Effort): Effort | null {
  const targetRank = effortRank(target);
  if (targetRank < 0) return null;
  const ranked = efforts
    .map((effort) => ({ effort, rank: effortRank(effort) }))
    .filter((entry) => entry.rank >= 0);
  if (ranked.length === 0) return null;
  ranked.sort((a, b) => {
    const byDistance = Math.abs(a.rank - targetRank) - Math.abs(b.rank - targetRank);
    return byDistance !== 0 ? byDistance : a.rank - b.rank;
  });
  return ranked[0]?.effort ?? null;
}

export function resolveNewMakerDraftEffort(args: {
  currentEffort: Effort;
  presetEffort?: Effort;
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  effortsUnknown?: boolean;
  preferModelDefault?: boolean;
}): Effort | null {
  const { currentEffort, presetEffort, efforts, defaultEffort, effortsUnknown = false, preferModelDefault = false } = args;
  if (efforts.length === 0) return effortsUnknown ? currentEffort : null;
  const catalogEffort = defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : null;
  const preferred = presetEffort ?? (preferModelDefault ? catalogEffort : null) ?? currentEffort;
  if (efforts.includes(preferred)) return preferred;
  if (catalogEffort) return catalogEffort;
  return nearestSupportedEffort(efforts, preferred) ?? efforts[0] ?? currentEffort;
}

export function savedDraftModelIssue({
  agent,
  engineAvailable,
  enginesLoaded,
  enginesLoading,
  model,
  providerId,
  providers,
  providersLoading,
  providersLoadFailed,
  selectionPending,
}: {
  agent: AgentKind;
  engineAvailable: boolean;
  enginesLoaded: boolean;
  enginesLoading: boolean;
  model: string;
  providerId: string | null;
  providers: ProviderView[];
  providersLoading: boolean;
  providersLoadFailed: boolean;
  selectionPending?: boolean;
}): 'loading' | 'checkFailed' | 'engine' | 'source' | 'model' | null {
  if (selectionPending) return 'source';
  if (!enginesLoaded && enginesLoading) return 'loading';
  if (!enginesLoaded) return 'checkFailed';
  if (!engineAvailable) return 'engine';
  if (providersLoading) return 'loading';
  if (providersLoadFailed) return 'checkFailed';
  const source = providers.find((provider) => provider.id === providerId);
  const effectiveSource = effectiveSourceIdForModel(providers, providerId, model, agent);
  if (providerId && !effectiveSource &&
      (!source?.connected || source.suspended || source.modelDiscoveryFailure)) return 'source';
  if (!effectiveSource) return 'model';
  const effectiveProvider = providers.find((provider) => provider.id === effectiveSource);
  return effectiveProvider?.modelDiscoveryFailure ? 'source' : null;
}

export function savedPluginEngineIssue(args: {
  selection: NewTaskPluginEngineSelection | null | undefined;
  active: boolean;
  pending: boolean;
}): 'loading' | 'source' | null {
  if (!args.selection || args.active) return null;
  return args.pending ? 'loading' : 'source';
}

export function savedPluginEngineSelection(args: {
  selection: NewTaskPluginEngineSelection | null | undefined;
  active: NewTaskPluginEngineSelection | null | undefined;
}): NewTaskPluginEngineSelection | null {
  return args.active ?? args.selection ?? null;
}
