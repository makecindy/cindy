export { clearManagedRequestDeltaGateway, clearManagedRequestDeltas, discardManagedRequestDeltaBases, managedDeltaRoute, trimTrailingSlashes } from './delta-request.js';
export { createAnthropicCompatProxy } from './server.js';
export { createMissingReasoningItemRecoveryRule } from './missing-reasoning-recovery.js';
export { recoverInlineAttachments, recoverOversizedMessage } from './oversized-attachments.js';
export type { OversizedBody, RecoveredAttachment, AttachmentKeeper, RecoverableBodyDiagnostics } from './oversized-attachments.js';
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
  readRequestSizeControlDiagnostics,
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
  RequestSizeControlDiagnostics,
  RequestSizeControlObserver,
  RequestSizeControlStage,
  RequestSizeResult,
  WireFormat,
} from './request-size-control.js';
export { classifyRequestSizeError } from './request-size-errors.js';
export { sha256HexChunked } from './incremental-hash.js';
export type { RequestSizeError, RequestSizeErrorKind } from './request-size-errors.js';
export {
  CINDY_CLI_PROXY_BRIDGE_ENV_KEY,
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
  OutboundProxyAgent,
  OutboundProxyResolver,
  OutboundProxyTarget,
} from './outbound-proxy.js';
export { socks5Connect, Socks5HttpAgent, Socks5HttpsAgent } from './socks5.js';
export {
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
  inputHasDeveloperInstructions,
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
  stripUnparsedToolInput,
  stripUnparsedToolInputFromBody,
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
  ManagedDeltaContext,
  OutboundDeltaContext,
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
