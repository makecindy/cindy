export const XAI_THINKING_CORRECTIONS = {
  "grok-4.6": {
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    defaultEffort: "high",
    supportsReasoningEffort: true,
  },
};

export function applyKnownXaiCorrections(models) {
  return models.map((model) => {
    const correction = XAI_THINKING_CORRECTIONS[model.id];
    if (!correction) return model;
    return {
      ...model,
      thinkingLevelMap: { ...correction.thinkingLevelMap },
      compat: {
        ...(model.compat ?? {}),
        supportsReasoningEffort: correction.supportsReasoningEffort,
      },
    };
  });
}

export function preferredDefaultEffort(
  modelId,
  efforts,
  fallbackDefaultEffort,
) {
  const requested = XAI_THINKING_CORRECTIONS[modelId]?.defaultEffort;
  if (requested && efforts.includes(requested)) return requested;
  return fallbackDefaultEffort(efforts);
}

export function applyGrok47CatalogAddition(providers) {
  const existing = providers.xai?.find((row) => row.id === "grok-4.7");
  if (existing) {
    if (existing.defaultEffort == null) {
      providers.xai = providers.xai.map((row) =>
        row === existing ? { ...row, defaultEffort: "high" } : row,
      );
    }
    return providers;
  }
  providers.xai = [
    ...(providers.xai ?? []),
    {
      id: "grok-4.7",
      name: "Grok 4.7",
      provider: "xai",
      api: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 500_000,
      maxTokens: 500_000,
      defaultEffort: "high",
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: null,
      },
      cost: {
        input: 2,
        output: 6,
        cacheRead: 0.5,
        cacheWrite: 0,
        tiers: [
          {
            inputTokensAbove: 199_999,
            input: 4,
            output: 12,
            cacheRead: 1,
            cacheWrite: 0,
          },
        ],
      },
    },
  ];
  return providers;
}

export function applyPinnedXaiAdditions(providers, version) {
  if (
    version !== "0.85.1" ||
    providers.xai?.some((row) => row.id === "grok-build-0.1")
  )
    return;
  providers.xai = [
    ...(providers.xai ?? []),
    {
      id: "grok-build-0.1",
      name: "Grok Build 0.1",
      api: "openai-responses",
      provider: "xai",
      baseUrl: "https://api.x.ai/v1",
      compat: {
        supportsLongCacheRetention: false,
      },
      reasoning: true,
      input: ["text", "image"],
      cost: {
        input: 1,
        output: 2,
        cacheRead: 0.2,
        cacheWrite: 0,
      },
      contextWindow: 256000,
      maxTokens: 256000,
      thinkingLevelMap: {
        off: null,
        minimal: null,
      },
    },
  ];
}
