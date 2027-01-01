import { piSupportedEfforts } from "../../packages/model-providers/src/piThinkingLevels.mjs";

function correctCopilotAstraApi(row) {
  return row.provider === 'github-copilot' && row.id === 'gpt-6-astra' &&
    row.baseUrl === 'https://api.individual.githubcopilot.com' && row.api === 'openai-completions'
    ? {
        ...row, api: 'openai-responses',
        thinkingLevelMap: {
          off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
        },
        compat: { supportsOpenAIGrammarTools: true },
      }
    : row;
}

function withCopilotCarbon(models) {
  if (models.some(row => row?.id === 'gemini-4-carbon')) return models;
  const shared = models.find(row => row?.provider === 'github-copilot' &&
    row.id === 'gemini-4-argon' && row.baseUrl === 'https://api.individual.githubcopilot.com' &&
    row.api === 'openai-completions');
  if (!shared) return models;
  return [...models, {
    id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: shared.provider,
    baseUrl: shared.baseUrl, api: shared.api, headers: shared.headers, compat: shared.compat,
  }];
}

export function toCindyProviderModel(row) {
  row = correctCopilotAstraApi(row);
  if (row.provider === 'github-copilot' && row.baseUrl === 'https://api.individual.githubcopilot.com' &&
      row.api === 'openai-completions' && row.compat?.supportsReasoningEffort === false &&
      ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-carbon', 'kimi-k3'].includes(row.id)) {
    const kimi = row.id === 'kimi-k3';
    row = { ...row, reasoning: true, compat: { ...row.compat, supportsReasoningEffort: true },
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: kimi ? null : 'medium',
        high: 'high', xhigh: null, max: kimi ? 'max' : null } };
  }
  const gemini38Ids = {
    google: "gemini-3.8-flash",
    "google-vertex": "gemini-3.8-flash",
    opencode: "gemini-3.8-flash",
    "github-copilot": "gemini-3.8-flash",
    "vercel-ai-gateway": "google/gemini-3.8-flash",
  };
  if (
    Object.hasOwn(gemini38Ids, row.provider) &&
    gemini38Ids[row.provider] === row.id
  ) {
    row = {
      ...row,
      thinkingLevelMap: { ...row.thinkingLevelMap, minimal: null },
    };
  }
  if (
    row.reasoning === true &&
    ['openrouter', 'vercel-ai-gateway'].includes(row.provider) &&
    ['tencent/hy4', 'tencent/hy4-flash', 'tencent/hy4-preview'].includes(row.id)
  ) {
    row = {
      ...row,
      defaultEffort: 'high',
      thinkingLevelMap: { ...row.thinkingLevelMap, minimal: null, low: null, medium: null,
        high: 'high', xhigh: null, max: null },
    };
  }
  const mimoEndpoints = {
    xiaomi: 'https://api.xiaomimimo.com/v1',
    'xiaomi-token-plan-cn': 'https://token-plan-cn.xiaomimimo.com/v1',
    'xiaomi-token-plan-ams': 'https://token-plan-ams.xiaomimimo.com/v1',
    'xiaomi-token-plan-sgp': 'https://token-plan-sgp.xiaomimimo.com/v1',
  };
  const mimoThinkingRoute = Object.hasOwn(mimoEndpoints, row.provider) &&
    mimoEndpoints[row.provider] === row.baseUrl && row.api === 'openai-completions' &&
    ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'].includes(row.id);
  const thinkingToggle = mimoThinkingRoute && row.reasoning === true;
  const efforts = thinkingToggle ? [] : piSupportedEfforts(row);
  const { id, provider, baseUrl, api } = row;
  if (
    typeof id !== 'string' || !id.trim() || id.length > 256 ||
    typeof provider !== 'string' || !provider.trim() ||
    typeof api !== 'string' || !api.trim()
  ) {
    throw new Error(`Invalid upstream model: ${provider}/${id}`);
  }
  const url = baseUrl ? new URL(baseUrl) : null;
  if (url?.username || url?.password)
    throw new Error(`Credential-bearing catalog URL: ${provider}/${id}`);
  const allowedHeaders = new Set([
    "user-agent",
    "editor-version",
    "editor-plugin-version",
    "copilot-integration-id",
    "nvcf-poll-seconds",
  ]);
  const headers = Object.fromEntries(
    Object.entries(row.headers ?? {}).filter(
      ([key, value]) =>
        allowedHeaders.has(key.toLowerCase()) && typeof value === "string",
    ),
  );
  const cost = Object.fromEntries(
    Object.entries(row.cost ?? {}).filter(
      ([key, value]) =>
        ["input", "output", "cacheRead", "cacheWrite"].includes(key) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0,
    ),
  );
  if (provider === 'cerebras' && id === 'gpt-oss-120b' &&
      baseUrl === 'https://api.cerebras.ai/v1' && api === 'openai-completions' &&
      cost.input === 0.35 && cost.output === 0.75 && cost.cacheRead === 0) {
    cost.cacheRead = cost.input;
  }
  if (Array.isArray(row.cost?.tiers)) cost.tiers = row.cost.tiers;
  return {
    id,
    name: typeof row.name === 'string' && row.name.trim() ? row.name : id,
    upstream: baseUrl ?? "",
    ...(Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {}),
    ...(row.maxTokens > 0 ? { maxOutput: row.maxTokens } : {}),
    ...(Array.isArray(row.input) ? {
      modalities: { input: row.input, output: row.output ?? ["text"] },
      supportsImageInput: row.input.includes("image"),
    } : {}),
    ...(typeof row.reasoning === "boolean" ? { reasoning: row.reasoning, efforts } : {}),
    ...(mimoThinkingRoute && typeof row.reasoning === 'boolean' ? { thinkingToggle } : {}),
    ...Object.fromEntries(["supportsFastMode", "supportsToolCalls", "reasoningRequired"]
      .filter(key => typeof row[key] === "boolean").map(key => [key, row[key]])),
    ...(['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'].includes(row.nativeApi)
      ? { nativeApi: row.nativeApi } : {}),
    ...(typeof row.reasoning === "boolean" ? { defaultEffort: row.defaultEffort === null ? null : efforts.includes(row.defaultEffort)
      ? row.defaultEffort
      : (["high", "medium", "low", "xhigh", "max", "minimal", "ultra"].find(
          (effort) => efforts.includes(effort),
        ) ?? null) } : {}),
    ...(Object.keys(cost).length ? { cost } : {}),
    execution: {
      pi: {
        api,
        ...(row.headers !== undefined ? { headers } : {}),
        ...(row.thinkingLevelMap
          ? { thinkingLevelMap: row.thinkingLevelMap }
          : {}),
        ...(row.compat ? { compat: row.compat } : {}),
        ...(row.samplingParams ? { samplingParams: row.samplingParams } : {}),
      },
    },
  };
}

export function toCindyCatalog(providers, generatedAt, { previous, onError, incompleteProviders = [] } = {}) {
  const incomplete = new Set(incompleteProviders);
  return {
    schemaVersion: 1,
    generatedAt,
    source: "pi",
    providers: Object.fromEntries(
      Object.entries(providers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, models]) => [
          id,
          (() => {
            const prior = new Map((previous?.providers?.[id] ?? []).map(row => [row.id, row]));
            const converted = new Map();
            let complete = !incomplete.has(id);
            for (const sourceRow of id === 'github-copilot' ? withCopilotCarbon(models) : models) {
              try {
                const row = correctCopilotAstraApi(sourceRow);
                const old = prior.get(row?.id);
                const sameConnection = old?.upstream === (row.baseUrl ?? '') && old?.execution.pi.api === row.api;
                const adapterDefaults = sameConnection ? old.execution.pi : {};
                const next = toCindyProviderModel({ ...adapterDefaults, ...row,
                  ...(sameConnection && row.output === undefined && Array.isArray(old?.modalities?.output)
                    ? { output: old.modalities.output } : {}),
                  ...Object.fromEntries(['headers', 'thinkingLevelMap', 'compat', 'samplingParams']
                    .filter(key => row[key] === undefined && adapterDefaults[key] !== undefined)
                    .map(key => [key, adapterDefaults[key]])),
                });
                const clearStaleImageMode = sameConnection && row.output !== undefined
                  && old?.mode === 'image_generation'
                  && Array.isArray(next.modalities?.output) && !next.modalities.output.includes('image');
                const merged = sameConnection ? { ...old, ...next } : next;
                if (clearStaleImageMode) delete merged.mode;
                converted.set(next.id, merged);
              } catch (error) {
                if (!onError) throw error;
                complete = false;
                onError(error);
              }
            }
            if (!complete) for (const [modelId, old] of prior) {
              if (!converted.has(modelId)) converted.set(modelId, old);
            }
            return [...converted.values()].sort((a, b) => a.id.localeCompare(b.id));
          })(),
        ]),
    ),
  };
}
