/**
 * Generic Agent Client Protocol (ACP v1) engine.
 *
 * See docs/plans/acp-plugin-bridge.md. Hosts register AcpAgent under the
 * 'acp' engine kind only while at least one plugin provides an ACP harness;
 * the built-in engines never import this module.
 */

export {
  ACP_ELICITATION_CREATE_METHOD,
  ACP_PROTOCOL_VERSION,
  readAcpCindyRequestUsage,
  type AcpAuthMethod,
  type AcpCindyRequestUsage,
  type AcpConfigOption,
  type AcpElicitationResult,
  type AcpElicitationValue,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpTurnTiming,
} from './protocol.js';
export { AcpGenerationTiming, isAcpSummarizedThinkingModel } from './generation-timing.js';
export {
  encodeAcpElicitationResponse,
  parseAcpElicitationForm,
  type AcpElicitationChoice,
  type AcpElicitationField,
  type AcpElicitationForm,
} from './elicitation.js';
export {
  ACP_DEFAULT_MAX_LINE_CHARS,
  AcpLineDecoder,
  AcpLineTooLongError,
  type AcpLineTransport,
  type AcpTransportClosed,
} from './line-transport.js';
export { AcpConnectionClosedError, AcpRequestTimeoutError, AcpRpcError } from './connection.js';
export {
  normalizeAcpToolCallForAutoReview,
  resolveAcpMcpApprovalTarget,
  type NormalizeAcpToolCallContext,
  type ResolvedAcpMcpApprovalTarget,
} from './auto-review.js';
export { ACP_PERMISSION_MODES, buildAcpCapabilities, describeAcpModels, supportsAcpAutoReview } from './capabilities.js';
export {
  AcpAccountError,
  AcpAuthRequiredError,
  AcpModelCatalogUnavailableError,
  AcpNetworkError,
  AcpProtocolVersionError,
  AcpRequiredMcpUnavailableError,
  AcpResumeUnavailableError,
  AcpSession,
  AcpSessionSetupError,
  openAcpSession,
  type AcpClientInfo,
  type AcpContextWatermarkState,
  type AcpContextWatermarkStore,
  type AcpDurableBriefingRefreshResult,
  type AcpResumeOutcome,
  type AcpReportedModelDetails,
  type OpenAcpSessionOptions,
} from './session.js';
export {
  ACP_PLUGIN_PROVIDER_PREFIX,
  AcpAgent,
  acpHarnessKeyFromProviderId,
  acpHostProviderIdFromProviderId,
  acpMcpServersFromBridge,
  acpProviderIdForHarness,
  acpProviderIdForHostRoutedHarness,
  type AcpAgentDeps,
  type AcpEndpointConnectOptions,
  type AcpEndpointLauncher,
} from './acp-agent.js';
export {
  CINDY_PLUGIN_GATEWAY_MCP_SERVER,
  CINDY_SCHEDULER_MCP_SERVER,
  collectPluginEngineSkillNames,
  defusePluginEngineHandoffPrefix,
  defusePluginEngineSlashMentions,
  defusePluginEngineWireEnvelope,
  formatPluginEngineCompactionBriefing,
  formatPluginEngineDirectoryGrants,
  formatPluginEngineDirectoryGrantsUpdate,
  formatPluginEngineSkillList,
  isLeadingSlashCommand,
  renderPluginEngineCapabilityBriefing,
  type PluginEngineBriefingSkill,
  type PluginEngineDirectoryGrantFormatOptions,
  type PluginEngineWireMessage,
} from './briefing.js';
export {
  ACP_MCP_RECEIPT_MAX_TEXT_CHARS,
  canonicalizeMcpToolInput,
  clipMcpToolResultText,
  createAcpMcpResultBackfiller,
  createMcpToolResultBucket,
  extractHostPresentationTokens,
  hasHostPresentationTokens,
  parseAcpMcpToolName,
  preservesHostPresentationTokens,
  shouldAttachHostMcpProcessMedia,
  shouldUseHostMcpReceipt,
  type CreateMcpToolResultBucketOptions,
  type McpToolResultBucket,
  type ParsedAcpMcpToolName,
  type RecordedMcpToolResult,
} from './mcp-tool-result.js';
