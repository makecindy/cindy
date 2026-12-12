import type { Effort } from '@/lib/userPreferences.types';
import type { ProviderModelChoice } from '@/state/providerModelMemory';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import {
  CATEGORY_ORDER,
  CHAT_VENDOR_CATEGORY_ORDER,
  categorize,
  chatEligibleSourcesForModel,
  classifyModel,
  getModel,
  groupModelsForDisplay,
  groupOf,
  isModelSelectableForNewRoute,
  isChatEligible,
  type AgentKind,
  type DisplayModel,
  type ModelCategory,
  type ProviderView,
} from '@cindy/model-providers';

export {
  CATEGORY_ORDER,
  categorize,
  classifyModel,
  groupModelsForDisplay,
  groupOf,
  isChatEligible,
  type DisplayModel,
  type ModelCategory,
};

export const CATEGORY_LABEL_KEY: Record<ModelCategory, string> = {
  anthropic: 'newChat.modelSelector.category.anthropic',
  gpt: 'newChat.modelSelector.category.gpt',
  'gpt-budget': 'newChat.modelSelector.category.budget',
  grok: 'newChat.modelSelector.category.grok',
  google: 'newChat.modelSelector.category.google',
  china: 'newChat.modelSelector.category.china',
  ungrouped: 'newChat.modelSelector.category.ungrouped',
  image: 'newChat.modelSelector.category.image',
  video: 'newChat.modelSelector.category.video',
  audio: 'newChat.modelSelector.category.audio',
  tts: 'newChat.modelSelector.category.tts',
  stt: 'newChat.modelSelector.category.stt',
  realtime: 'newChat.modelSelector.category.realtime',
  embedding: 'newChat.modelSelector.category.embedding',
  decision: 'newChat.modelSelector.category.decision',
  rerank: 'newChat.modelSelector.category.rerank',
  compression: 'newChat.modelSelector.category.compression',
  other: 'newChat.modelSelector.category.other',
};

export interface SwitchModel {
  id: string;
  efforts: readonly Effort[];
  group?: string;
  mode?: string;
}

function isModelChatEligibleOnProvider(
  provider: ProviderView,
  modelId: string,
  agent: AgentKind,
): boolean {
  const model = getModel(provider, modelId, agent);
  return (
    model !== undefined &&
    isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
  );
}

export function resolveSourceSwitch(args: {
  provider: ProviderView;
  agent: AgentKind;
  currentModelId: string | undefined;
  visibleModels: readonly SwitchModel[];
  remembered: ProviderModelChoice | undefined;
  isVisible?: (modelId: string) => boolean;
}): { reconciledModelId?: string; reconciledEffort?: Effort } {
  const { provider, agent, currentModelId, visibleModels, remembered } = args;
  const isVisible = args.isVisible ?? (() => true);
  let targetModel: string | undefined;
  let targetEffort: Effort | undefined;

  const memUsable =
    !!remembered &&
    isModelChatEligibleOnProvider(provider, remembered.model, agent) &&
    visibleModels.some((m) => m.id === remembered.model) &&
    isVisible(remembered.model);

  if (memUsable && remembered) {
    targetModel = remembered.model;
    const tm = visibleModels.find((m) => m.id === remembered.model);
    if (tm && tm.efforts.includes(remembered.effort)) targetEffort = remembered.effort;
  } else if (
    currentModelId &&
    !isModelChatEligibleOnProvider(provider, currentModelId, agent)
  ) {
    const ordered = CHAT_VENDOR_CATEGORY_ORDER.flatMap((c) =>
      visibleModels.filter((m) => classifyModel(m) === c),
    );
    targetModel = ordered.find(
      (m) => isModelChatEligibleOnProvider(provider, m.id, agent) && isVisible(m.id),
    )?.id;
  }

  const reconciledModelId =
    targetModel && targetModel !== currentModelId ? targetModel : undefined;
  return { reconciledModelId, reconciledEffort: targetEffort };
}

export {
  resolveEffort,
  resolveRequestedEffort,
  resolveRemoteSwitchEffort,
  composeAtomicModelSelection,
  resolveIntentReselectEffort,
  resolveProviderSwitchEffort,
} from '@cindy/model-providers';

export function isSelectedSourceDisconnected(args: {
  providers: ProviderView[];
  agent: AgentKind | null;
  modelId: string;
  selectedProviderId: string | null | undefined;
  providersLoading: boolean;
}): boolean {
  const { providers, agent, modelId, selectedProviderId, providersLoading } = args;
  if (
    providersLoading ||
    !agent ||
    !selectedProviderId ||
    pluginEngineKeyFromProviderId(selectedProviderId) !== null
  ) {
    return false;
  }
  const sources = chatEligibleSourcesForModel(providers, modelId, agent, {
    includeDisabled: true,
  });
  return !sources.some((p) => p.id === selectedProviderId);
}

export interface FollowedTaskAccount {
  state: string;
  account?: { paused: boolean; status: string; ownerProviderId?: string };
}

export function followedAccountSourceProvider(args: {
  providers: readonly ProviderView[];
  providerId: string | null | undefined;
  account: FollowedTaskAccount | null | undefined;
  agent: AgentKind | null | undefined;
  modelId: string | null | undefined;
}): ProviderView | null {
  const { providers, providerId, account, agent, modelId } = args;
  if (!providerId || !agent || !modelId || account?.state !== 'bound' || !account.account) return null;
  const { paused, status, ownerProviderId } = account.account;
  if (!ownerProviderId || ownerProviderId === providerId || paused) return null;
  if (status !== 'ready' && status !== 'limited') return null;
  const source = providers.find((p) => p.id === providerId);
  if (!source || source.connected || source.suspended || source.removed) return null;
  const owner = providers.find((p) => p.id === ownerProviderId);
  if (!owner || !owner.connected || owner.suspended || owner.removed) return null;
  const model = getModel(source, modelId, agent) ?? getModel(owner, modelId, agent);
  if (!model) return null;
  return { ...source, connected: true, models: { [agent]: [model] } };
}

export function withFollowedAccountSource<T extends ProviderView>(
  providers: T[],
  view: ProviderView | null,
): T[] {
  if (!view || !providers.some((p) => p.id === view.id)) return providers;
  return providers.map((p) => (p.id === view.id ? ({ ...p, ...view } as T) : p));
}

export { buildProviderSections } from '@cindy/model-providers';
export type { SectionModel, ProviderSection } from '@cindy/model-providers';
