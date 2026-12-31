import { normalizeProviderRequest } from '@cindy/model-compat';
import {
  isModelVisible, isOpenAiSubscriptionProvider, providerCatalogId,
  type AgentKind, type Catalog, type CatalogModel, type ModelDisableOverrides, type Provider,
} from '@cindy/model-providers';
import { decodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import type { VoiceInputSettings } from '../../shared/voiceInputData.js';
import {
  isVoiceReplyEffort, parseVoiceReplySelection, validReplyBotId,
  type VoiceReplyOption, type VoiceReplyPreference,
} from '../../shared/voiceReplyModel.js';
import { resolveDirectTextRoute, usesDirectTextRoute } from '../utility-model/directTextRoute.js';
import { buildTextOneshotPinOptions, type OneshotCredentialProbe } from '../utility-model/textOneshotPinOptions.js';
import { supportsXaiReasoning, utilityReasoningDeclaration } from '../utility-model/utilityReasoningPlan.js';

type ReplyCatalog = {
  catalog: Catalog;
  overrides?: ModelDisableOverrides;
  hasCredential: OneshotCredentialProbe;
  visibility(agent: AgentKind, providerId: string, model: string): boolean | undefined;
  paymentRequired(model: string, agent: AgentKind): boolean;
  changing(providerId: string): boolean;
  gatewayBase(): string;
};

function replyEfforts(provider: Provider, agent: AgentKind, model: CatalogModel, base: string, wire?: string) {
  const declared = utilityReasoningDeclaration(model);
  if (declared.kind !== 'declared' || model.supportsReasoning === false ||
      model.reasoningOverride === 'omit' || wire === 'anthropic-messages') return [];
  const xai = providerCatalogId(provider) === 'xai';
  if (xai && !supportsXaiReasoning(model.id)) return [];
  const protocol = wire === 'openai-chat' ? 'openai-chat' : 'openai-responses';
  const name = xai ? model.id.replace(/^xai\//, '') : isOpenAiSubscriptionProvider(provider)
    ? model.id.replace(/^chatgpt\//, '').replace(/\[1m\]$/, '') : model.id;
  return declared.efforts.filter(isVoiceReplyEffort).filter(effort => {
    const body = normalizeProviderRequest(
      protocol === 'openai-chat' ? { reasoning_effort: effort } : { reasoning: { effort } },
      { harness: agent, protocol, upstreamBase: base, model: name },
    );
    return !!body && typeof body === 'object' &&
      ('reasoning_effort' in body || 'reasoning' in body || 'thinking_budget' in body || 'thinking' in body);
  });
}

export function voiceReplyOptions(deps: ReplyCatalog, pin?: string) {
  const target = pin ? decodeCatalogModelPin(pin) : undefined;
  const catalog = target ? {
    ...deps.catalog,
    providers: deps.catalog.providers.filter(p => p.id === target.providerId),
  } : deps.catalog;
  const options = buildTextOneshotPinOptions(catalog, deps.overrides, undefined, deps.hasCredential, 'auxiliary');
  return options.flatMap(({ id, label, providerId, agentKind, modelId, defaultEnabled }) => {
    if ((pin && pin !== id) || deps.changing(providerId) ||
        !isModelVisible(deps.visibility(agentKind, providerId, modelId), defaultEnabled) ||
        (providerId === 'xd' && deps.paymentRequired(modelId, agentKind))) return [];
    const provider = catalog.providers.find(p => p.id === providerId);
    const model = provider?.models[agentKind]?.find(m => m.id === modelId);
    if (!provider || !model || providerCatalogId(provider) === 'anthropic') return [];
    const routing = usesDirectTextRoute(provider)
      ? resolveDirectTextRoute(provider, agentKind, model) : provider.routing[agentKind];
    if (!routing || routing.wireProtocol === 'google-generative-ai') return [];
    const base = providerId === 'xd' ? deps.gatewayBase() : routing.upstream;
    const nativeWire = model.nativeApi === 'anthropic-messages' || model.nativeApi === 'openai-responses'
      ? model.nativeApi : 'openai-chat';
    const wire = providerId === 'xd' ? nativeWire
      : usesDirectTextRoute(provider) ? routing.wireProtocol : 'openai-responses';
    const efforts = replyEfforts(provider, agentKind, model, base, wire);
    return [{ option: { pin: id, label, efforts }, endpoint: JSON.stringify([base, wire, routing.requestPath]) }];
  });
}

function companionSelection(settings: VoiceInputSettings, botId: string) {
  const selections = settings.companionReplyModels;
  return selections && Object.hasOwn(selections, botId) ? selections[botId] : undefined;
}

export function voiceReplyPreference(
  settings: VoiceInputSettings,
  options: VoiceReplyOption[] | null,
  botId?: string,
): VoiceReplyPreference {
  const global = settings.voiceReplyModel ?? undefined;
  return botId ? { selection: companionSelection(settings, botId), global, options } : { selection: global, options };
}

function requireReplyModel(raw: unknown, catalog: () => ReplyCatalog) {
  const selection = parseVoiceReplySelection(raw);
  const route = selection && decodeCatalogModelPin(selection.pin);
  if (!selection || !route) throw new Error('call_model_unavailable');
  const match = voiceReplyOptions(catalog(), selection.pin)[0];
  if (!match || (selection.reasoningEffort && !match.option.efforts.includes(selection.reasoningEffort)))
    throw new Error('call_model_unavailable');
  return { selection, route, endpoint: match.endpoint };
}

export function voiceReplyPatch(
  settings: VoiceInputSettings, raw: unknown, catalog: () => ReplyCatalog, botId?: string,
): Partial<VoiceInputSettings> {
  if (raw === undefined) return {};
  const stored = raw === null ? null : requireReplyModel(raw, catalog).selection;
  if (botId === undefined) return { voiceReplyModel: stored };
  if (!validReplyBotId(botId)) throw new Error('invalid_companion');
  const companionReplyModels = { ...settings.companionReplyModels };
  if (stored) companionReplyModels[botId] = stored;
  else delete companionReplyModels[botId];
  return { companionReplyModels };
}

export function resolveVoiceReply(
  settings: VoiceInputSettings, botId: string, catalog: () => ReplyCatalog,
  capture: (pins: readonly string[]) => () => boolean,
) {
  const own = companionSelection(settings, botId);
  const selection = own ?? settings.voiceReplyModel;
  if (!selection) return null;
  const { selection: model, route, endpoint } = requireReplyModel(selection, catalog);
  const current = capture([model.pin]);
  if (!current()) throw new Error('call_model_unavailable');
  return { ...model, route, endpoint, layer: own ? 'companion' : 'global', current };
}

export type ResolvedVoiceReply = ReturnType<typeof resolveVoiceReply>;
