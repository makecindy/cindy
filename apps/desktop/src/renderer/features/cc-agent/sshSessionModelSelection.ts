import {
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  isOpenAiSubscriptionProvider,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { dbToMakerAgentKind } from '../../../shared/agentKindConversion';
import { isSelectableVendor } from '@/lib/agentVendors';
import { deriveModelsFromProviders, filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { extractIpcError } from '@/utils/ipcError';
import { classifySshCodexReadinessError, sshCodexReadinessErrorKeys } from '@/lib/sshCodexCatalog';
import type { Effort } from '@/lib/userPreferences.types';
import { isSubscriptionDirectModel } from '../../../shared/subscriptionModels';
import { resolveNewMakerDraftEffort } from './newMakerDraftModelPrefs';
import type { WorkdirModelChoice } from '@/state/workdirModelMemory';

export const sshModelSelectionErrorKeys = {
  'catalog-loading': 'settings.remote.startSession.modelCatalogLoading',
  'catalog-error': 'settings.remote.startSession.modelCatalogFailed',
  ...sshCodexReadinessErrorKeys,
  'no-route': 'settings.remote.startSession.noCompatibleModel',
  'unsupported-codex-source': 'settings.remote.startSession.unsupportedCodexSource',
} as const;

export class SshModelSelectionError extends Error {
  constructor(readonly reason: keyof typeof sshModelSelectionErrorKeys) {
    super(reason);
    this.name = 'SshModelSelectionError';
  }
}

export function workdirBuiltinSshModelPreference(
  choice: WorkdirModelChoice | null,
  fallback: {
    agentKind: AgentKind;
    preferred: { model: string; providerId?: string | null; effort?: Effort; fastMode: boolean | 'ultrafast' };
  },
  allowStoredChoice = true,
): typeof fallback {
  if (!allowStoredChoice || choice?.kind !== 'builtin' || !isSelectableVendor(choice.vendor)) return fallback;
  return {
    agentKind: dbToMakerAgentKind(choice.vendor),
    preferred: {
      model: choice.model,
      providerId: choice.providerId,
      ...(choice.effort ? { effort: choice.effort } : {}),
      fastMode: choice.fastMode ?? false,
    },
  };
}

export async function loadSshCodexProviders(hostId: string): Promise<
  | { ok: true; providers: ProviderView[] }
  | { ok: false; reason: keyof typeof sshModelSelectionErrorKeys }
> {
  try {
    return { ok: true, providers: await window.electronAPI.remoteSsh.listCodexModels(hostId) };
  } catch (error) {
    const readinessError = classifySshCodexReadinessError(error);
    if (readinessError) return { ok: false, reason: readinessError };
    return { ok: false, reason: extractIpcError(error)?.code === 'PRECONDITION_FAILED' ? 'catalog-loading' : 'catalog-error' };
  }
}

export async function loadSshSessionModelSelection(
  hostId: string,
  args: Parameters<typeof resolveSshSessionModelSelection>[0] & {
    honorCodexPreferred?: boolean;
    codexProviders?: ProviderView[];
  } = {
    agentKind: 'codex', providers: [], loading: false, loadFailed: false,
  },
): Promise<ReturnType<typeof resolveSshSessionModelSelection>> {
  const { honorCodexPreferred = false, codexProviders, ...resolveArgs } = args;
  if (resolveArgs.agentKind !== 'codex') return resolveSshSessionModelSelection(resolveArgs);
  const loaded = codexProviders
    ? { ok: true as const, providers: codexProviders }
    : await loadSshCodexProviders(hostId);
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  return resolveSshSessionModelSelection({
    ...resolveArgs, providers: loaded.providers, loading: false, loadFailed: false,
    preferred: honorCodexPreferred ? resolveArgs.preferred : undefined,
    getPresetEffort: undefined, getPresetFast: undefined,
  });
}

export function resolveSshSessionModelSelection(args: {
  providers: ProviderView[];
  loading: boolean;
  loadFailed: boolean;
  agentKind: AgentKind;
  preferred?: { model: string; providerId?: string | null; effort?: Effort; fastMode: boolean | 'ultrafast' };
  getPresetEffort?: (agent: AgentKind, providerId: string, model: string) => Effort | undefined;
  getPresetFast?: (agent: AgentKind, providerId: string, model: string) => boolean | undefined;
}):
  | { ok: false; reason: keyof typeof sshModelSelectionErrorKeys }
  | { ok: true; model: string; providerId: string; effort: Effort | null; fastMode: boolean | 'ultrafast' } {
  if (args.loadFailed) return { ok: false, reason: 'catalog-error' };
  if (args.loading) return { ok: false, reason: 'catalog-loading' };
  const { agentKind, preferred } = args;
  if (agentKind === 'codex' && preferred?.providerId && preferred.providerId !== 'openai') {
    return { ok: false, reason: 'unsupported-codex-source' };
  }
  const routeProviders =
    agentKind === 'codex'
      ? args.providers.filter(
          (provider) => provider.id === 'openai' && isOpenAiSubscriptionProvider(provider),
        )
      : args.providers;
  if (agentKind === 'codex' && routeProviders.length === 0) {
    return { ok: false, reason: 'unsupported-codex-source' };
  }
  const providers = filterChatBridgedCodexProviders(
    connectedProvidersForAgent(routeProviders, agentKind),
    agentKind,
    true,
  ).filter((provider) => !provider.modelDiscoveryFailure);
  const models = deriveModelsFromProviders(providers, agentKind, {
    admissionFiltered: true,
  }).filter((model) => !isSubscriptionDirectModel(model.id));
  const model = preferred && models.some((candidate) => candidate.id === preferred.model)
    ? preferred.model
    : models[0]?.id;
  if (!model) return { ok: false, reason: 'no-route' };

  const providerId =
    effectiveSourceIdForModel(providers, preferred?.providerId, model, agentKind) ??
    effectiveSourceIdForModel(providers, null, model, agentKind);
  const provider = providers.find((candidate) => candidate.id === providerId);
  const descriptor = provider && getModel(provider, model, agentKind);
  if (!providerId || !descriptor) return { ok: false, reason: 'no-route' };
  return {
    ok: true,
    model,
    providerId,
    effort: resolveNewMakerDraftEffort({
      currentEffort: preferred?.effort ?? descriptor.defaultEffort ?? descriptor.efforts[0] ?? 'medium',
      presetEffort: args.getPresetEffort?.(agentKind, providerId, model),
      efforts: descriptor.efforts,
      defaultEffort: descriptor.defaultEffort,
      effortsUnknown: descriptor.effortsUnknown === true,
    }),
    fastMode:
      descriptor.supportsFastMode === true &&
      (args.getPresetFast?.(agentKind, providerId, model) ?? preferred?.fastMode ?? false),
  };
}
