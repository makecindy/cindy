export { createAnthropicCompatProxy } from './server.js';
export { createMissingReasoningItemRecoveryRule } from './missing-reasoning-recovery.js';
export { recoverInlineAttachments, recoverOversizedMessage } from './oversized-attachments.js';
export type { OversizedBody, RecoveredAttachment, AttachmentKeeper } from './oversized-attachments.js';
export type { OversizedRequestRecovery } from './types.js';
export {
  controlRequestSize,
  countInlineRequestImages,
  hasRequestMediaMarkers,
  mergeRequestSizeBudgets,
  readInlineImageBase64Hint,
  requestSizeBudgetAfterRejection,
  requestSizeModelFamily,
  summarizeInlineRequestImages,
  hashImageBytes,
  routeInfoFor,
  DEFAULT_QUICK_PATH_BYTES,
  DEFAULT_REQUEST_SIZE_TARGET,
  DEFAULT_REQUEST_SIZE_TRIGGER,
  NOOP_IMAGE_PREPROCESSOR,
} from './request-size-control.js';
export type {
  ImageRouteInfo,
  InlineImageSourceStats,
  InlineImagePrepareInput,
  InlineImagePreprocessor,
  PreparedImage,
  RequestSizePolicy,
  RequestSizeBudget,
  RequestSizeResult,
  WireFormat,
} from './request-size-control.js';
export { classifyRequestSizeError } from './request-size-errors.js';
export type { RequestSizeError, RequestSizeErrorKind } from './request-size-errors.js';
export {
  CINDY_CLI_PROXY_BRIDGE_ENV_KEY,
  connectHttpProxyTunnel,
  createEnvOutboundProxyResolver,
  hasProxyEnvConfig,
  isLoopbackHostname,
  parseOutboundProxyUrl,
  redactProxyUrlForLog,
  stripInheritedCliProxyBridgeEnv,
  stripIpv6Brackets,
  TunnelingHttpsAgent,
} from './outbound-proxy.js';
export type {
  HttpProxyTunnelOptions,
  OutboundProxyAgent,
  OutboundProxyResolver,
  OutboundProxyTarget,
} from './outbound-proxy.js';
export {
  buildSanitizedH2WorkerEnv,
  COPILOT_BUSINESS_HOST,
  COPILOT_CHAT_COMPLETIONS_PATH,
  H2_KEEPALIVE_WORKER_ENV_KEY,
  isStrictCopilotBusinessChatCompletionsPath,
  isStrictCopilotBusinessTarget,
} from './h2-keepalive-protocol.js';
export type {
  H2KeepaliveErrorCode,
  H2KeepaliveErrorStage,
  H2KeepaliveProxyOptions,
  H2KeepaliveWorkerFactory,
  H2KeepaliveWorkerProcess,
} from './h2-keepalive-protocol.js';
export { socks5Connect, Socks5HttpAgent, Socks5HttpsAgent } from './socks5.js';
export {
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
} from './instructions-injection.js';
export {
  createActiveStripTransform,
  createToolReferenceRecoveryRule,
  createNativeMcpHistoryRecoveryRule,
  lowerToolReferencesFromBody,
  createDuplicateToolUseIdRecoveryRule,
  createEmptyAssistantMessageRecoveryRule,
  createEmptyResponsesAssistantMessageRecoveryRule,
  createEmptyResponsesAssistantOpaque500RecoveryRule,
  createEmptyTextRecoveryRule,
  createEmptyThinkingRecoveryRule,
  createAnthropicContextManagementRecoveryRule,
  createEncryptedContentRecoveryRule,
  createResponsesReasoningContentRecoveryRule,
  createResponsesToolAudioRecoveryRule,
  createResponsesCumulativeAudioRecoveryRule,
  stripResponsesToolAudioFromBody,
  createImageGenerationIdRecoveryRule,
  createResponsesItemIdPrefixRecoveryRule,
  createResponsesItemIdLengthRecoveryRule,
  createToolExchangeAdjacencyRecoveryRule,
  compactOversizedImageHistory,
  createToolUseProviderSpecificFieldsRecoveryRule,
  dedupeDuplicateToolUseIds,
  dedupeDuplicateToolUseIdsFromBody,
  repairToolExchangeAdjacency,
  repairToolExchangeAdjacencyFromBody,
  repairToolExchangeStructureFromBody,
  replaceToolResultImagesWithNotice,
  stripEmptyAssistantMessagesFromBody,
  stripEmptyResponsesAssistantMessagesFromBody,
  stripEmptyTextFromBody,
  stripEmptyThinkingFromBody,
  stripEncryptedContentFromBody,
  stripResponsesReasoningContentFromBody,
  stripImageGenerationItemsWithoutIdFromBody,
  stripNonAnthropicFields,
  stripNonCanonicalResponsesItemIdsFromBody,
  shortenOversizedResponsesItemIdsFromBody,
  shortenResponsesItemId,
  stripToolUseProviderSpecificFields,
  stripToolUseProviderSpecificFieldsFromBody,
} from './transform.js';
export {
  createXaiModelInputRecoveryRule,
  createXaiModelInputSanitizeTransform,
  looksLikeXaiResponsesModel,
  sanitizeXaiModelInputBody,
  sanitizeXaiModelInputFromBody,
  supportsXaiReasoningModel,
  xaiBareModelId,
} from './xai-model-input.js';
export { createVllmResponsesCompatibilityRule } from './vllm-responses-compatibility.js';
export { createAnthropicEffortCompatibilityRule } from './anthropic-effort-compatibility.js';
export {
  createAnthropicThinkingTypeCompatibilityRule,
  rewriteAdaptiveAnthropicThinking,
  rewriteAdaptiveAnthropicThinkingBody,
} from './anthropic-thinking-compatibility.js';
export { createThreadStripController } from './thread-strip-controller.js';
export type { ThreadStripController } from './thread-strip-controller.js';
export {
  collectToolUseIdsForResponseRewrite,
  ToolUseIdDedupeRewriter,
  ToolUseIdRewriteTransform,
} from './tool-use-id-stream-rewrite.js';
export type {
  InstructionsInjectionTransformOptions,
  InstructionsRegistry,
} from './instructions-injection.js';
export type {
  ForwardLifecycleObserver,
  ForwardLifecycleFailure,
  InboundAdmissionCtx,
  InboundRejection,
  LocalRequestHandler,
  OversizedRequestCompactor,
  RequestSizeController,
  ProxyHandle,
  ProxyLogger,
  ProxyOptions,
  RecoveryRule,
  ResponseObserver,
  ResponseObserverCtx,
  ResponseObserverSink,
  ResponseTransform,
  RequestTransform,
  RequestTransformCtx,
  RoutingDecision,
  RoutingTransform,
} from './types.js';

export { createWebSocketMessageTransform } from './websocket-message-transform.js';
export { reserveAttachmentTransferDisk } from './oversized-attachments.js';
