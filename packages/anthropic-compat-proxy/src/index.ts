/**
 * @cindy/anthropic-compat-proxy
 *
 * Loopback HTTP 反向代理: 让 Claude Code SDK 能通过 Anthropic-compatible gateway
 * (litellm / 自建 LLM proxy 等) 调用第三方模型 (gpt-5.4 / kimi-k2 / glm-5.1 ...) 时,
 * 自动剥掉 Anthropic-only 的请求字段 (output_config / thinking / cache_control / betas),
 * 避免后端 Azure/OpenAI 因不认识这些字段返回 400。
 *
 * 关键设计:
 *   - 仅监听 127.0.0.1,不开放任何外部接口
 *   - 响应字节级 pipe,SSE 流式延迟 ≈ 0
 *   - 默认只对 model 不以 "claude-" 开头的请求做 strip,Claude 模型字节透传
 *   - transform 链可注入自定义改写;什么都不传走默认 [stripNonAnthropicFields]
 */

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
  hashImageBytes,
  routeInfoFor,
  RequestTextTooLargeError,
  isRequestTextTooLargeError,
  resolveRequestSizeBytes,
  DEFAULT_QUICK_PATH_BYTES,
  DEFAULT_REQUEST_SIZE_TARGET,
  DEFAULT_REQUEST_SIZE_TRIGGER,
  REQUEST_SIZE_MAX_BYTES_ENV,
  NOOP_IMAGE_PREPROCESSOR,
} from './request-size-control.js';
export type {
  ImageRouteInfo,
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
} from './instructions-injection.js';
export {
  createActiveStripTransform,
  createToolReferenceRecoveryRule,
  createNativeMcpHistoryRecoveryRule,
  lowerToolReferencesFromBody,
  createDuplicateToolUseIdRecoveryRule,
  createEmptyAssistantMessageRecoveryRule,
  createEmptyTextRecoveryRule,
  createEmptyThinkingRecoveryRule,
  createAnthropicContextManagementRecoveryRule,
  createEncryptedContentRecoveryRule,
  createResponsesReasoningContentRecoveryRule,
  createResponsesToolAudioRecoveryRule,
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
