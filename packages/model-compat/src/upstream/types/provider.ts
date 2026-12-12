import type { UpstreamHttpVersion, ReasoningSummaryDelivery, CodexAccountMode } from "./wire";

export type RefreshPolicy = "proactive" | "lazy-only" | "disabled";

export interface ProviderApiKeySelection {
  entryId?: string;
  reference?: string;
  revision?: string;
}

export interface OpenRouterProviderRouting {
  order?: string[];
  only?: string[];
  allowFallbacks?: boolean;
}

export interface VercelGatewayRouting {
  order?: string[];
  only?: string[];
  sort?: "cost" | "ttft" | "tps";
}

export interface ResponsesItemIdRepairConfig {
  message?: string[];
  reasoning?: string[];
  repairMissingTerminalIds?: boolean;
  repairInvalidIds?: boolean;
}

export interface TransientRetryPolicy {
  enabled?: boolean;
  attempts?: number;
}

export interface RateLimitRetryPolicy {
  enabled?: boolean;
  attempts?: number;
  intervalMs?: number;
  maxIntervalMs?: number;
  respectRetryAfter?: boolean;
}

export const PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS = [
  "ollama",
  "openai",
  "anthropic",
  "xai",
  "gemini",
  "exa",
] as const;

export type ProviderWebSearchBridgeBackend = typeof PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS[number];

export interface ProviderWebSearchBridgeConfig {
  enabled?: boolean;
  backend?: ProviderWebSearchBridgeBackend;
  maxSearches?: number;
  timeoutMs?: number;
  endpoint?: string;
}

export interface ProviderCostOverlay {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RequestPacingRule {
  requestsPerMinute?: number;
  minIntervalMs?: number;
}

export interface ProviderRequestPacingConfig extends RequestPacingRule {
  enabled: boolean;
  models?: Record<string, RequestPacingRule>;
}

export interface FastWire {
  kind: "service-tier" | "anthropic-speed" | "cursor-variant";
  canonicalToWire: Readonly<Record<string, string>>;
  foreignCallerTiers: "verbatim" | "drop";
  betas?: readonly string[];
}

export interface AttemptTierOutcome {
  canonical?: "priority";
  wireKind?: FastWire["kind"] | null;
  wireValue?: string | null;
  fastOutcome: "not-requested" | "applied" | "downgraded" | "unknown";
  fastDowngradeReason?: "route-unsupported" | "wire-unavailable" | "response-declined";
  callerTierDropped?: boolean;
  callerFastSuppressedByConfig?: boolean;
  confirmation: "confirmed" | "assumed" | "downgraded" | "unknown";
  responseServiceTier?: string;
}

export interface TierObservationContext {
  capability: boolean | undefined;
  eligibility:
    | "eligible"
    | "capability-unsupported"
    | "unclassified"
    | "wire-unavailable"
    | "pin-unavailable";
  fastWire: FastWire | null;
  demandDecision: "force-fast" | "force-default" | "inherit";
  callerTier?: string;
  responseTierAuthoritative?: boolean;
}

export type TierDecision =
  | { readonly kind: "forward-caller" }
  | { readonly kind: "drop" }
  | { readonly kind: "set"; readonly value: string };

export interface OcxProviderConfig {
  alias?: string;
  modelAliases?: Record<string, string>;
  modelDisplayNames?: Record<string, string>;
  defaultAliases?: boolean;
  adapter: string;
  codexToolMode?: "code_mode_only" | "shell";
  requestPacing?: ProviderRequestPacingConfig;
  mcpMaxTools?: number;
  mcpMaxSchemaBytes?: number;
  mcpMaxResultBytes?: number;
  modelAdapters?: Record<string, string>;
  fastWire?: FastWire | null;
  baseUrl: string;
  responsesPath?: string;
  commandCodeVersion?: string;
  statelessResponses?: boolean;
  requiresAdjacentResponsesToolResults?: boolean;
  annotateEmptyToolOutputs?: boolean;
  supportsServiceTier?: boolean;
  modelSupportsServiceTier?: Record<string, boolean>;
  preserveResponsesReasoningContent?: boolean;
  decodesNativeCompactionBlobs?: boolean;
  allowEncryptedV2AgentTasks?: boolean;
  allowPrivateNetwork?: boolean;
  upstreamHttpVersion?: UpstreamHttpVersion;
  upstreamWebsocket?: boolean;
  directGeminiWireRenames?: boolean;
  disabled?: boolean;
  codexAccountMode?: CodexAccountMode;
  apiKey?: string;
  apiKeyTransport?: "x-api-key" | "bearer";
  apiKeyPool?: Array<{ id: string; key: string; label?: string; addedAt?: number }>;
  apiKeySelectionRevision?: string;
  _apiKeyAttempt?: ProviderApiKeySelection;
  defaultModel?: string;
  models?: string[];
  liveModels?: boolean;
  selectedModels?: string[];
  initialModelSelection?: {
    version: 1;
    registrationId: string;
    status: "pending" | "ready" | "all-off";
    modelCount?: number;
  };
  retainModels?: string[];
  newModelPolicy?: "on" | "off" | "inherit";
  modelPreset?: {
    mode: "preset" | "all" | "custom";
    appliedVersion?: number;
    appliedAt?: string;
    fallback?: "preset-empty";
  };
  contextWindow?: number;
  modelContextWindows?: Record<string, number>;
  modelInputModalities?: Record<string, string[]>;
  modelMaxInputTokens?: Record<string, number>;
  modelAutoCompactTokenLimits?: Record<string, number>;
  defaultMaxOutputTokens?: number;
  modelMaxOutputTokens?: Record<string, number>;
  modelCosts?: Record<string, ProviderCostOverlay>;
  headers?: Record<string, string>;
  openRouterRouting?: OpenRouterProviderRouting;
  modelOpenRouterRouting?: Record<string, OpenRouterProviderRouting>;
  vercelGatewayRouting?: VercelGatewayRouting;
  modelVercelGatewayRouting?: Record<string, VercelGatewayRouting>;
  authMode?: "key" | "forward" | "oauth" | "local";
  oauthAccountFailover?: {
    enabled?: boolean;
    strategy?: "quota" | "round-robin" | "fill-first";
    autoSwitchThreshold?: number;
  };
  keyOptional?: boolean;
  freeTier?: boolean;
  note?: string;
  modelSuffixBracketStrip?: boolean;
  refreshPolicy?: RefreshPolicy;
  reasoningEfforts?: string[];
  modelReasoningEfforts?: Record<string, string[]>;
  modelDefaultReasoningEfforts?: Record<string, string>;
  pinnedReasoningEffort?: string;
  modelPinnedReasoningEfforts?: Record<string, string>;
  modelSupportsReasoningSummaries?: Record<string, boolean>;
  modelSupportsVerbosity?: Record<string, boolean>;
  supportsVerbosity?: boolean;
  modelReasoningSummaryDelivery?: Record<string, ReasoningSummaryDelivery>;
  modelPreferHostedTools?: Record<string, string[]>;
  supportsOpenAiWebSearchToolFields?: boolean;
  xaiResponsesXSearch?: boolean;
  xaiResponsesDefaultVersion?: number;
  supportsResponsesCustomTools?: boolean;
  responsesSnapshotRepair?: boolean;
  webSearchBridge?: ProviderWebSearchBridgeConfig;
  reasoningEffortMap?: Record<string, string>;
  modelReasoningEffortMap?: Record<string, Record<string, string>>;
  reasoningWireFormat?: "gateway-object";
  noReasoningModels?: string[];
  noTemperatureModels?: string[];
  noTopPModels?: string[];
  noPenaltyModels?: string[];
  noStructuredOutputModels?: string[];
  omitReasoningEffortWithToolsModels?: string[];
  parallelToolCalls?: boolean;
  pinParallelToolCallsFalse?: boolean;
  terminalContinuationGuard?: boolean;
  openaiChatEofTolerance?: boolean;
  promptCacheKey?: boolean;
  chatServiceTier?: boolean;
  responsesItemIdRepair?: ResponsesItemIdRepairConfig;
  autoToolChoiceOnlyModels?: string[];
  preserveReasoningContentModels?: string[];
  requiresReasoningPlaceholderModels?: string[];
  retryOn429?: RateLimitRetryPolicy;
  transientRetryOn5xx?: TransientRetryPolicy;
  reasoningSplitModels?: string[];
  reasoningDetailsModels?: string[];
  thinkingToggleModels?: string[];
  thinkingBudgetModels?: string[];
  escapeBuiltinToolNames?: boolean;
  anthropicEofTolerance?: boolean;
  noVisionModels?: string[];
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  project?: string;
  location?: string;
  mcpServers?: Record<string, import("../adapters/cursor/mcp-config").CursorMcpServerConfig>;
  desktopExecutor?: import("../adapters/cursor/desktop-executor-contract").DesktopExecutorConfig;
  unsafeAllowNativeLocalExec?: boolean;
  nativeLocalExec?: "off" | "codex-sandbox" | "on";
}
