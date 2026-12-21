export type UtilityModelTransport =
  | 'codex-responses'
  | 'litellm-chat-completions';

export type UtilityModelAuthKind = 'codex' | 'api-key';

export type UtilityModelSettingsTab = 'api-keys' | 'connections' | 'providers';

export type UtilityModelPricing = {
  inputUsdPerMillionTokens: number;
  cachedInputUsdPerMillionTokens?: number;
  outputUsdPerMillionTokens: number;
};

export type UtilityModelProfile = {
  supportsImageInput?: boolean;
  id: string;
  model: string;
  transport: UtilityModelTransport;
  auth: UtilityModelAuthKind;
  settingsTab: UtilityModelSettingsTab;
  pricing?: UtilityModelPricing;
  missingCredentialMessage: string;
};

export const DEFAULT_UTILITY_MODEL_PROVIDER_KIND = 'codex-gpt-5.4-mini';
export const DEFAULT_UTILITY_MODEL = 'gpt-5.4-mini';

export const DEFAULT_UTILITY_MODEL_PROVIDER_CHAIN = [
  'codex-gpt-5.4-mini',
  'litellm-gpt-5.4-mini',
  'litellm-kimi-k2.6',
  'litellm-deepseek-v4-flash',
] as const;

export const UTILITY_MODEL_PROFILES = {
  'codex-gpt-5.4-mini': {
    id: 'codex-gpt-5.4-mini',
    model: 'gpt-5.4-mini',
    supportsImageInput: true,
    transport: 'codex-responses',
    auth: 'codex',
    settingsTab: 'providers',
    pricing: {
      inputUsdPerMillionTokens: 0.6,
      cachedInputUsdPerMillionTokens: 0.06,
      outputUsdPerMillionTokens: 2.4,
    },
    missingCredentialMessage: 'Codex ChatGPT login is required for lightweight model tasks.',
  },
  'codex-gpt-5.4-nano': {
    id: 'codex-gpt-5.4-nano',
    model: 'gpt-5.4-nano',
    transport: 'codex-responses',
    auth: 'codex',
    settingsTab: 'providers',
    missingCredentialMessage: 'Codex ChatGPT login is required for lightweight model tasks.',
  },
  'litellm-gpt-5.4-mini': {
    id: 'litellm-gpt-5.4-mini',
    model: 'gpt-5.4-mini',
    supportsImageInput: true,
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    pricing: {
      inputUsdPerMillionTokens: 0.6,
      cachedInputUsdPerMillionTokens: 0.06,
      outputUsdPerMillionTokens: 2.4,
    },
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-gpt-5.4-nano': {
    id: 'litellm-gpt-5.4-nano',
    model: 'gpt-5.4-nano',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-deepseek-v4-flash': {
    id: 'litellm-deepseek-v4-flash',
    model: 'deepseek/deepseek-v4-flash',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-qwen3.6-plus': {
    id: 'litellm-qwen3.6-plus',
    model: 'qwen/qwen3.6-plus',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-qwen3.7-max': {
    id: 'litellm-qwen3.7-max',
    model: 'qwen/qwen3.7-max',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-glm-5.1': {
    id: 'litellm-glm-5.1',
    model: 'z-ai/glm-5.1',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
  'litellm-kimi-k2.6': {
    id: 'litellm-kimi-k2.6',
    model: 'moonshotai/kimi-k2.6',
    transport: 'litellm-chat-completions',
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for LiteLLM lightweight model tasks.',
  },
} as const satisfies Record<string, UtilityModelProfile>;

export type UtilityModelProviderKind = keyof typeof UTILITY_MODEL_PROFILES;

export function getUtilityModelProfile(provider: UtilityModelProviderKind): UtilityModelProfile {
  return UTILITY_MODEL_PROFILES[provider];
}

export function getUtilityModelProfiles(): UtilityModelProfile[] {
  return Object.values(UTILITY_MODEL_PROFILES);
}

export function isUtilityModelProviderKind(value: string): value is UtilityModelProviderKind {
  return Object.prototype.hasOwnProperty.call(UTILITY_MODEL_PROFILES, value);
}

const UTILITY_MODEL_PROVIDER_ALIASES: Record<string, UtilityModelProviderKind> = {
  '': DEFAULT_UTILITY_MODEL_PROVIDER_KIND,
  codex: DEFAULT_UTILITY_MODEL_PROVIDER_KIND,
  'codex-gpt-5.4-mini': 'codex-gpt-5.4-mini',
  'codex-gpt-5.4-nano': 'codex-gpt-5.4-nano',
  litellm: 'litellm-gpt-5.4-mini',
  'xd-litellm': 'litellm-gpt-5.4-mini',
  'litellm-gpt-5.4-mini': 'litellm-gpt-5.4-mini',
  'litellm-gpt-5.4-nano': 'litellm-gpt-5.4-nano',
  'deepseek-v4-flash': 'litellm-deepseek-v4-flash',
  'litellm-deepseek-v4-flash': 'litellm-deepseek-v4-flash',
  'qwen3.6-plus': 'litellm-qwen3.6-plus',
  'qwen/qwen3.6-plus': 'litellm-qwen3.6-plus',
  'litellm-qwen3.6-plus': 'litellm-qwen3.6-plus',
  'qwen3.7-max': 'litellm-qwen3.7-max',
  'qwen/qwen3.7-max': 'litellm-qwen3.7-max',
  'litellm-qwen3.7-max': 'litellm-qwen3.7-max',
  'glm-5.1': 'litellm-glm-5.1',
  'z-ai/glm-5.1': 'litellm-glm-5.1',
  'litellm-glm-5.1': 'litellm-glm-5.1',
  'kimi-k2.6': 'litellm-kimi-k2.6',
  'moonshotai/kimi-k2.6': 'litellm-kimi-k2.6',
  'litellm-kimi-k2.6': 'litellm-kimi-k2.6',
};

export function resolveUtilityModelProviderKindAlias(value: string): UtilityModelProviderKind | null {
  const normalized = value.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(UTILITY_MODEL_PROVIDER_ALIASES, normalized)) {
    return UTILITY_MODEL_PROVIDER_ALIASES[normalized];
  }
  return isUtilityModelProviderKind(normalized) ? normalized : null;
}

export function estimateUtilityModelCostUsd(
  profile: UtilityModelProfile,
  usage: { promptTokens?: number; cachedTokens?: number; completionTokens?: number },
): number {
  const pricing = profile.pricing;
  if (!pricing) return 0;
  const promptTokens = normalizeTokenCount(usage.promptTokens);
  const cachedTokens = Math.min(normalizeTokenCount(usage.cachedTokens), promptTokens);
  const uncachedInputTokens = Math.max(0, promptTokens - cachedTokens);
  const completionTokens = normalizeTokenCount(usage.completionTokens);
  return (
    (uncachedInputTokens / 1_000_000) * pricing.inputUsdPerMillionTokens
    + (cachedTokens / 1_000_000) * (pricing.cachedInputUsdPerMillionTokens ?? pricing.inputUsdPerMillionTokens)
    + (completionTokens / 1_000_000) * pricing.outputUsdPerMillionTokens
  );
}

function normalizeTokenCount(value: number | undefined): number {
  return Number.isFinite(value) && value && value > 0 ? value : 0;
}

export function utilityModelPinOptions(): Array<{ id: string; label: string }> {
  return Object.values(UTILITY_MODEL_PROFILES).map((profile) => ({
    id: profile.id,
    label: `${profile.model} · ${utilityTransportLabel(profile.transport)}`,
  }));
}

export function utilityTransportLabel(transport: UtilityModelTransport): string {
  return transport === 'codex-responses' ? 'Codex' : 'Gateway';
}
