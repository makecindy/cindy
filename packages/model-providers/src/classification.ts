import type { ProviderAccess } from './types.js';
import type { ModelSourceMeta } from './modelList.js';

export const CHATGPT_MODEL_PREFIX = 'chatgpt/';
export const XAI_MODEL_PREFIX = 'xai/';
export const SUBSCRIPTION_DIRECT_MODEL_PREFIXES = [
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
] as const;

export const CODEX_GATEWAY_WIRE_PREFIXES = ['openai-codex/', 'codex/'] as const;

export function isCodexGatewayWireModel(model: string | null | undefined): boolean {
  const id = model?.trim().toLowerCase() ?? '';
  return CODEX_GATEWAY_WIRE_PREFIXES.some(
    (prefix) => id.startsWith(prefix) && id.length > prefix.length,
  );
}

export function stripCodexGatewayWirePrefix(model: string): string {
  const id = model.trim();
  const lower = id.toLowerCase();
  const prefix = CODEX_GATEWAY_WIRE_PREFIXES.find(
    (candidate) => lower.startsWith(candidate) && lower.length > candidate.length,
  );
  return prefix ? id.slice(prefix.length) : model;
}

export function isSubscriptionDirectModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return SUBSCRIPTION_DIRECT_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix));
}

export function isExclusiveXaiModelId(model: string | null | undefined): boolean {
  if (!model) return false;
  const id = model.trim().replace(/\[1m\]$/i, '');
  if (!id) return false;
  if (id.startsWith(XAI_MODEL_PREFIX)) {
    return id.slice(XAI_MODEL_PREFIX.length).startsWith('grok');
  }
  if (id.includes('/')) return false;
  return id.startsWith('grok');
}

export function isSubscriptionDirectRoute(model: string | null | undefined): boolean {
  return isSubscriptionDirectModel(model) || isExclusiveXaiModelId(model);
}

export function exclusiveXaiCatalogModelId(model: string | null | undefined): string | null {
  if (!isExclusiveXaiModelId(model) || !model) return null;
  const id = model.trim().replace(/\[1m\]$/i, '');
  return id.startsWith(XAI_MODEL_PREFIX) ? id : `${XAI_MODEL_PREFIX}${id}`;
}

export type ModelCategory =
  | 'anthropic'
  | 'gpt'
  | 'gpt-budget'
  | 'grok'
  | 'google'
  | 'china'
  | 'ungrouped'
  | 'image'
  | 'video'
  | 'audio'
  | 'tts'
  | 'stt'
  | 'realtime'
  | 'embedding'
  | 'decision'
  | 'rerank'
  | 'compression'
  | 'other';

export const CATEGORY_ORDER: ModelCategory[] = [
  'anthropic',
  'gpt-budget',
  'gpt',
  'grok',
  'google',
  'china',
  'ungrouped',
  'image',
  'video',
  'audio',
  'tts',
  'stt',
  'realtime',
  'embedding',
  'decision',
  'rerank',
  'compression',
  'other',
];

const CHAT_VENDOR_CATEGORIES = new Set<ModelCategory>([
  'anthropic',
  'gpt',
  'gpt-budget',
  'grok',
  'google',
  'china',
  'ungrouped',
]);

export const CHAT_VENDOR_CATEGORY_ORDER: readonly ModelCategory[] = CATEGORY_ORDER.filter((c) =>
  CHAT_VENDOR_CATEGORIES.has(c),
);

const MODE_TO_CATEGORY: Record<string, ModelCategory> = {
  embedding: 'embedding',
  evaluation: 'decision',
  rerank: 'rerank',
  image_generation: 'image',
  image_edit: 'image',
  video_generation: 'video',
  audio_speech: 'tts',
  audio_generation: 'audio',
  audio_transcription: 'stt',
  realtime: 'realtime',
};

const CHAT_CAPABLE_MODES = new Set(['chat', 'responses']);

function stripNamespace(id: string): string {
  const idx = id.lastIndexOf('/');
  return idx === -1 ? id : id.slice(idx + 1);
}

function hasEmbeddingId(id: string): boolean {
  const name = stripNamespace(id);
  return (
    name === 'bge-m3' ||
    name.startsWith('embed-') ||
    /^(?:textembedding-gecko(?:-multilingual)?|multimodalembedding)(?:@\d+)?$/.test(name) ||
    /(?:^|[-_.:])embedding(?:s|gemma)?(?:$|[-_.:])/.test(name) ||
    id.startsWith('voyage/voyage-')
  );
}

export function categorize(rawId: string): ModelCategory {
  const id = rawId.toLowerCase();
  if (id.startsWith('claude-') || stripNamespace(id).startsWith('claude-')) return 'anthropic';
  if (hasEmbeddingId(id) || /embedding/.test(id) || id.startsWith('voyage/') || id.startsWith('embed-'))
    return 'embedding';
  if (/image/.test(id) || id.startsWith('dall-e') || stripNamespace(id).startsWith('dall-e'))
    return 'image';
  if (
    /seedance|happyhorse|-t2v|-i2v|-r2v/.test(id) ||
    /^sora|^veo-/.test(id) ||
    /^sora|^veo-/.test(stripNamespace(id))
  )
    return 'video';
  if (id === 'ai-gateway-doc') return 'compression';
  if (/moderation/.test(id)) return 'other';
  if (/rerank/.test(id)) return 'rerank';
  const LEGACY_COMPLETION_RE =
    /^(babbage-002|davinci-002|gpt-3\.5-turbo-instruct|text-davinci-\d{3}|text-curie-001|text-babbage-001|text-ada-001|code-davinci-002)$/;
  if (LEGACY_COMPLETION_RE.test(id) || LEGACY_COMPLETION_RE.test(stripNamespace(id)))
    return 'other';
  if (id.startsWith('elevenlabs/scribe') || /transcribe|whisper|asr/.test(id)) return 'stt';
  if (id.startsWith('elevenlabs/eleven') || /speech|tts/.test(id)) return 'tts';
  if (
    /^gpt-realtime|^gpt-4o-realtime|^gemini-[a-z0-9.-]*(?:-live(?:$|-)|-native-audio(?:$|-))/.test(id) ||
    /^gpt-realtime|^gpt-4o-realtime|^gemini-[a-z0-9.-]*(?:-live(?:$|-)|-native-audio(?:$|-))/.test(stripNamespace(id)) ||
    /gemini-omni/.test(id)
  )
    return 'realtime';
  if (isCodexGatewayWireModel(id)) return 'gpt-budget';
  if (
    id.startsWith('gpt-') ||
    id.startsWith(CHATGPT_MODEL_PREFIX) ||
    stripNamespace(id).startsWith('gpt-')
  )
    return 'gpt';
  if (
    id.startsWith(XAI_MODEL_PREFIX) ||
    id.startsWith('x-ai/') ||
    id.startsWith('grok') ||
    stripNamespace(id).startsWith('grok')
  )
    return 'grok';
  if (id.startsWith('gemini-') || stripNamespace(id).startsWith('gemini-')) return 'google';
  return 'ungrouped';
}

const KNOWN_CATEGORIES = new Set<string>(CATEGORY_ORDER);

function isCapabilityGroup(group: string | undefined): boolean {
  return !!group && KNOWN_CATEGORIES.has(group) && !CHAT_VENDOR_CATEGORIES.has(group as ModelCategory);
}

export function isImplicitEmbeddingModel(model: { id: string; group?: string; mode?: string }): boolean {
  if (model.mode !== undefined) return false;
  if (isCapabilityGroup(model.group)) return model.group === 'embedding';
  return hasEmbeddingId(model.id.toLowerCase());
}

export function groupOf(model: { id: string; group?: string }): ModelCategory {
  if (model.group) {
    if (KNOWN_CATEGORIES.has(model.group)) return model.group as ModelCategory;
  }
  return categorize(model.id);
}

type ClassifiedModel = { id: string; group?: string; mode?: string; supportsChatOutput?: boolean };

function hasChatMode(model: ClassifiedModel): boolean {
  return CHAT_CAPABLE_MODES.has(model.mode ?? '') || (model.mode === 'image_generation' && model.supportsChatOutput === true);
}

export function classifyModel(model: ClassifiedModel): ModelCategory {
  if (model.mode !== undefined && !hasChatMode(model)) {
    return MODE_TO_CATEGORY[model.mode] ?? 'other';
  }
  return groupOf(model);
}

export function isChatEligible(model: ClassifiedModel): boolean {
  if (model.mode !== undefined) return hasChatMode(model);
  if (isCapabilityGroup(model.group)) return false;
  return CHAT_VENDOR_CATEGORIES.has(categorize(model.id));
}

export function isAgentSelectableModel(
  model: ClassifiedModel,
  opts?: { userProvider?: boolean },
): boolean {
  if (model.mode !== undefined) return isChatEligible(model);
  if (opts?.userProvider === true && model.group && !KNOWN_CATEGORIES.has(model.group)) {
    return !isImplicitEmbeddingModel(model);
  }
  return isChatEligible(model);
}

export function isModelSelectableForNewRoute(
  model: ClassifiedModel & {
    disabled?: boolean;
    status?: string;
    availability?: 'available' | 'requires_payment';
  },
  opts?: { userProvider?: boolean },
): boolean {
  return (
    model.disabled !== true &&
    model.status !== 'retired' &&
    model.availability !== 'requires_payment' &&
    isAgentSelectableModel(model, opts)
  );
}

export interface DisplayModel {
  id: string;
  group?: string;
  mode?: string;
  sortOrder?: number;
}

export function groupModelsForDisplay<T extends DisplayModel>(
  models: readonly T[],
): Array<{ category: ModelCategory; models: T[] }> {
  const sorted = [...models].sort(
    (a, b) =>
      (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY),
  );
  const map = new Map<ModelCategory, T[]>();
  for (const m of sorted) {
    const cat = classifyModel(m);
    const list = map.get(cat) ?? [];
    list.push(m);
    map.set(cat, list);
  }
  return [...map.entries()].map(([category, list]) => ({ category, models: list }));
}

export function isBudgetModel(model: { id: string; group?: string }): boolean {
  if (model.group && KNOWN_CATEGORIES.has(model.group)) return model.group === 'gpt-budget';
  return isCodexGatewayWireModel(model.id);
}

export interface ModelBadges {
  subscription: boolean;
  budget: boolean;
}

export function modelBadges(
  model: { id: string; group?: string } & Partial<Pick<ModelSourceMeta, 'sourceAccess'>>,
  provider?: { access?: ProviderAccess } | null,
): ModelBadges {
  const access = provider != null ? provider.access : model.sourceAccess;
  return {
    subscription: access?.kind === 'subscription',
    budget: isBudgetModel(model),
  };
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}
