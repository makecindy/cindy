export const UPSTREAM_HTTP_VERSION_VALUES = [
  "auto",
  "http1.1",
  "h1",
  "http2",
  "h2",
] as const;

export type UpstreamHttpVersion = (typeof UPSTREAM_HTTP_VERSION_VALUES)[number];

export const REASONING_SUMMARY_DELIVERY_VALUES = [
  "sequential",
  "sequential_cutoff",
  "concurrent",
  "concurrent_cutoff",
] as const;

export type ReasoningSummaryDelivery = typeof REASONING_SUMMARY_DELIVERY_VALUES[number];

export type CodexAccountMode = "direct" | "pool";

export const OPENAI_PROVIDER_TIER_VERSION = 2 as const;

export const MODEL_ADAPTER_OVERRIDE_ALLOWED: ReadonlySet<string> = new Set([
  "openai-chat",
  "openai-responses",
]);

const ANTHROPIC_WIRE_MODELS: Record<string, ReadonlySet<string>> = {
  "opencode-go": new Set(["minimax-m2.5", "minimax-m2.7", "minimax-m3"]),
};

function anthropicWireModelsForProvider(providerName: string): ReadonlySet<string> | undefined {
  return Object.hasOwn(ANTHROPIC_WIRE_MODELS, providerName)
    ? ANTHROPIC_WIRE_MODELS[providerName]
    : undefined;
}

export function captureWireAdapterHardPins(providerName: string): Readonly<Record<string, string>> {
  const models = anthropicWireModelsForProvider(providerName);
  if (!models) return Object.freeze({});
  return Object.freeze(Object.fromEntries([...models].map(modelId => [modelId, "anthropic"])));
}

export function isWirePinnedModel(providerName: string, modelId: string): boolean {
  return anthropicWireModelsForProvider(providerName)?.has(modelId) ?? false;
}

export function pinnedWireAdapter(providerName: string, modelId: string): string | undefined {
  return isWirePinnedModel(providerName, modelId) ? "anthropic" : undefined;
}
