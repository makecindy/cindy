import { CONTEXT_OVERFLOW_REASON } from '../shared/context-overflow-error.js';
import { AcpSubagents } from './subagents.js';
import { randomUUID } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';
import { basename, extname, posix as posixPath, resolve as resolvePath, win32 as win32Path } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { getFileVisualKind } from '@cindy/maker-shared';
import type { Logger } from '../../interfaces/logger.js';
import {
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  MAIN_OWNED_SEND_CONTEXT,
  TurnDispatchRejectedError,
  TurnPermissionPolicyUnsupportedError,
  type AgentDeps,
  type AgentMcpSyncResult,
  type AgentSessionHandle,
  type SendOptions,
  type StartSessionOptions,
  type TakeMcpToolResult,
  type ReadMcpCatalogFootprint,
  type TurnChangeCaptureHooks,
  type TurnPermissionPolicy,
} from '../base-agent.js';
import {
  ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE,
  ACP_SOURCE_UNAVAILABLE_MESSAGE,
  ACP_MODEL_NOT_OFFERED_MESSAGE,
  byokModelRelayErrorMessage,
  byokModelRelayErrorReason,
  ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE,
  ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE,
  ACP_SIGN_IN_REQUIRED_MESSAGE,
  ACP_SPEED_NOT_OFFERED_MESSAGE,
  ACP_SPEED_UNAVAILABLE_CODE,
  ACP_ACTION_REQUIRED_REASON,
  ACP_MCP_SETUP_FAILED_CODE,
  isAcpUnreadableMediaRejectionMessage,
} from '@cindy/maker-shared/error-redaction';
import { NotSupportedError, type Capabilities, type ManualCompactReading, type ManualCompactResult } from '../../types/capabilities.js';
import { modelSpeedOf, type FastMode } from '@cindy/maker-shared/agent-capabilities';
import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { Effort, PermissionMode, UserContentBlock, UserMessage } from '../../types/common.js';
import type { ContextUsageData } from '../../types/context-usage.js';
import type { AgentEvent, InteractionRequest, InteractionResolver, UsageSnapshot } from '../../types/events.js';
import { createSessionPermissionUpdate, hasSessionPermissionUpdates } from '../../types/permissions.js';
import { createAsyncQueue } from '../shared/async-queue.js';
import { detectSupportedImageMime } from '../shared/image-compressor.js';
import { getDefaultImageResizer } from '../shared/image-resizer.js';
import { isManagedImageUrl } from '../shared/managed-image-reference.js';
import type { ReviewableAction } from '../shared/auto-review.js';
import {
  annotatePermissionRequestForAutoReview,
  appendAutoReviewUserIntent,
  composeAutoReviewIntentWithClarification,
  createAutoReviewActionContext,
  createAutoReviewAgentTextTracker,
  createAutoReviewConfirmUndeliveredNotice,
  createAutoReviewUnavailableNotice,
  formatPermissionDenial,
  isAutoReviewNewUserInput,
  isPermissionConfirmationTimeoutReason,
  isSystemPermissionDenialReason,
  normalizeAutoReviewUserIntent,
  resolveAutoReviewDecision,
  sameAutoReviewAuthority,
  toolAutoReviewAction,
  withAutoReviewContext,
  type AutoReviewDecision,
  type AutoReviewRequest,
  type AutoReviewUserIntent,
} from '../shared/auto-review-decision.js';
import { libraryNativeReadContext } from '../shared/library-native-read.js';
import { isLongRunningPluginEngineTool } from '../claude-code/background-command-kind.js';
import {
  buildStartupContextFootprint,
  deriveContextSessionMode,
  type ContextSnapshotFallbackReason,
} from '../shared/context-footprint.js';
import { isShellDesktopInputCommand, SHELL_DESKTOP_INPUT_DENIAL_REASON } from '../shared/desktop-input-shell.js';
import { isNetworkishErrorMessage } from '../shared/network-error.js';
import {
  assertReviewMessageContentPaths,
  type ReviewReadGrant,
} from '../shared/review-read-scope.js';
import {
  normalizeAcpToolCallForAutoReview,
  resolveAcpMcpApprovalTarget,
  type ResolvedAcpMcpApprovalTarget,
} from './auto-review.js';
import {
  ACP_COMPACT_COMMAND,
  ACP_SUPPORTED_PERMISSION_MODES,
  findModeOption,
  mapModeValues,
  buildAcpCapabilities,
  currentEffort,
  currentFastMode,
  findEffortOption,
  findModelOption,
  findSpeedOption,
  mapEffortValues,
  offeredSpeeds,
} from './capabilities.js';
import { AcpConnection, AcpConnectionClosedError, AcpHandlerError, AcpRequestTimeoutError, AcpRpcError, methodNotFound } from './connection.js';
import { encodeAcpElicitationResponse, parseAcpElicitationForm } from './elicitation.js';
import {
  defusePluginEngineSlashMentions,
  fitAcpPromptBlocksToUtf8Budget,
  formatPluginEngineDirectoryGrants,
  formatPluginEngineDirectoryGrantsUpdate,
  isLeadingSlashCommand,
} from './briefing.js';
import {
  isAcpReviewToolCallAllowed,
  isAcpWriteToolKind,
  isAcpWriteWithinAllowedDirs,
} from './sandbox.js';
import type { AcpByokModelEffort, AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import {
  ACP_ELICITATION_CREATE_METHOD,
  ACP_ERROR_AUTH_REQUIRED,
  ACP_ERROR_RESOURCE_NOT_FOUND,
  ACP_INVALIDATE_SESSION_PERMISSIONS_METHOD,
  ACP_REQUEST_RUNTIME_REFRESH_METHOD,
  ACP_PERMISSION_GATE_SCOPE,
  ACP_PROTOCOL_VERSION,
  ACP_SET_MCP_SERVERS_METHOD,
  ACP_STEERING_METHOD,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_METHOD_NOT_FOUND,
  acpCindyErrorSignals,
  asNonEmptyString,
  readAcpCindyError,
  readAcpCindyRefusal,
  readAcpCindyRequestUsage,
  type AcpCindyActionRequired,
  type AcpCindyActor,
  type AcpCindyClassifiedError,
  type AcpCindyError,
  type AcpSessionPermissionsInvalidationReason,
  asRecord,
  normalizeAvailableCommandNames,
  normalizeConfigOptions,
  normalizeInitializeResult,
  normalizePermissionOptions,
  normalizeStopReason,
  normalizeToolCallFields,
  normalizeTurnThoughtTokens,
  normalizeTurnUsage,
  type AcpAuthMethod,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpElicitationResult,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpRecord,
  type AcpPromptUsageReceipt,
  type AcpToolCallFields,
  type AcpTurnUsage,
} from './protocol.js';
import { AcpGenerationTiming } from './generation-timing.js';
import { acpToolDisplayName, AcpUpdateTranslator, type AcpTurnOutcome, type AcpMcpInvocationOwner } from './translator.js';
import {
  buildAcpMcpFingerprints,
  diffMcpFingerprints,
} from '../../mcp-hot-mount.js';

const DEFAULT_CANCEL_GRACE_MS = 15_000;

function oversizedImagePrompt(): TurnDispatchRejectedError {
  return new TurnDispatchRejectedError('Send fewer images at once or reduce their size and try again.', {
    diagnostic: 'acp-image-prompt-too-large',
  });
}
const SESSION_CLOSE_TIMEOUT_MS = 5_000;
const NO_ACTIVE_TURN_TO_STEER = 'No active turn to steer';
const ACP_AUTO_DENIAL_LOCAL_REASON_SUMMARY = 'Cindy Auto-review blocked a tool call. No user rejection was received. Open the failed tool call in Cindy for the reason; the agent did not receive the reason.';
const ACP_AUTO_DENIAL_NO_REASON_SUMMARY = 'Cindy Auto-review blocked a tool call. No user rejection was received; the agent did not receive a reason.';
export const ACP_BACKGROUND_QUIET_MS = 30_000;
export const ACP_OPEN_TOOL_QUIET_CAP_MS = 30 * 60_000;
export const ACP_BACKGROUND_SEGMENT_IDLE_MS = 2_000;
export const ACP_IN_TURN_TEXT_IDLE_MS = 15_000;
export const ACP_COMPACT_TIMEOUT_MS = 10 * 60_000;
export const ACP_COMMAND_LIST_GRACE_MS = 3_000;
const COMPACTING_STATUS = 'Compacting context…';
const MAX_WAITING_TOOL_LABEL_CHARS = 48;
const MAX_WAITING_TOOL_LABEL_LIST_CHARS = 160;

function formatAcpWaitingToolLabel(tool: AcpToolCallFields): string {
  const raw = acpToolDisplayName(tool).replace(/\s+/g, ' ').trim();
  if (!raw) return 'tool';
  if (raw.length <= MAX_WAITING_TOOL_LABEL_CHARS) return raw;
  return `${raw.slice(0, MAX_WAITING_TOOL_LABEL_CHARS - 1).trimEnd()}…`;
}

function formatAcpAwaitingOpenToolsStatus(openTools: readonly AcpToolCallFields[]): string | null {
  if (openTools.length === 0) return null;
  const labels = [...new Set(openTools.map(formatAcpWaitingToolLabel))];
  const rawLabel = labels.join(', ');
  const label = rawLabel.length <= MAX_WAITING_TOOL_LABEL_LIST_CHARS
    ? rawLabel
    : rawLabel.slice(0, MAX_WAITING_TOOL_LABEL_LIST_CHARS - 1).trimEnd() + '…';
  if (openTools.length === 1) return `Waiting for background tool: ${label}`;
  return `Waiting for ${openTools.length} background tools: ${label}`;
}

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const STATE_UPDATES: ReadonlySet<unknown> = new Set([
  'config_option_update',
  'usage_update',
  'session_info_update',
  'available_commands_update',
  'current_mode_update',
  'context_compacted',
]);

const ACP_COMPACT_MIN_PEAK_TOKENS = 40_000;
const ACP_COMPACT_PEAK_WINDOW_RATIO = 0.25;
const ACP_COMPACT_DROP_RATIO = 0.55;
const ACP_COMPACT_MIN_DROP_TOKENS = 25_000;

export interface AcpContextWatermarkState {
  peakContextTokens: number;
  contextWindow: number;
  briefingRefreshPending: boolean;
}

export interface AcpContextWatermarkStore {
  read(nativeSessionId: string): AcpContextWatermarkState | undefined;
  write(nativeSessionId: string, state: AcpContextWatermarkState): void;
  delete?(nativeSessionId: string): void;
}

interface AcpBriefingText {
  text: string;
  contextBytes?: Record<string, number>;
}

export interface AcpDurableBriefingRefreshResult extends AcpBriefingText {
  skillCommandNames?: readonly string[];
  footprintBlocks?: AcpStartupFootprintBlocks;
}

export interface AcpClientInfo {
  name: string;
  title?: string;
  version: string;
}

export interface AcpReportedModelDetails {
  modelId: string;
  imageInput?: boolean;
  contextWindow?: number;
}

export type AcpVerificationRecovery = (
  probe: () => Promise<AcpRecord>, signal: AbortSignal,
) => Promise<'ready' | 'cancelled' | 'unavailable' | 'unconfirmed'>;

export const ACP_CONTEXT_SNAPSHOT_MAX_BYTES = 32 * 1024;

export interface AcpStartupFootprintBlocks {
  memoryRules?: string;
  memoryIndex?: string;
  ghostRoster?: string;
  skills?: string;
  builtinDevSkillsBytes?: number;
  schedulerHint?: string;
  userPrompt?: string;
}

export type AcpContextSnapshotNegotiation = 'accepted' | ContextSnapshotFallbackReason;

export interface AcpContextSnapshot extends AcpBriefingText {
  snapshotId: string;
  skillCommandNames: readonly string[];
  footprintBlocks?: AcpStartupFootprintBlocks;
}

export interface AcpBriefingWithFootprint extends AcpBriefingText {
  footprintBlocks?: AcpStartupFootprintBlocks;
}

export type AcpBriefingResult = string | AcpBriefingWithFootprint;

interface AcpContextSnapshotSource {
  read(acceptedMcpServers: readonly string[]): Promise<AcpContextSnapshot | undefined>;
  onApplied(nativeSessionId: string, snapshot: AcpContextSnapshot): void;
  legacyBriefingPending(): boolean;
  onLegacyBriefingSent(): void;
}

type AcpBriefingRefreshReason = 'compaction' | 'legacy-fallback';

export interface AcpMcpSyncResolution {
  readonly servers: readonly AcpMcpServer[];
  readonly providerFingerprints?: ReadonlyMap<string, string>;
  commit(): void;
  discard(): void;
}

export interface OpenAcpSessionOptions {
  recoverVerification?: AcpVerificationRecovery;
  transport: AcpLineTransport;
  cwd: string;
  clientInfo: AcpClientInfo;
  mcpServers?: readonly AcpMcpServer[];
  mcpServerDisplayNames?: ReadonlyMap<string, string>;
  initialMcpProviderFingerprints?: ReadonlyMap<string, string>;
  resolveMcpServers?: (previewOnly: boolean) => Promise<AcpMcpSyncResolution | null>;
  hostToolsOnly?: { mcpName: string; storageDirectory: string };
  runtimeRefresh?: boolean;
  requiredMcpServers?: readonly string[];
  getOrcaRole?: () => unknown;
  isOrcaWorker?: () => boolean;
  resumeSessionId?: string;
  personalSystemPrompt?: string;
  contextSnapshot?: AcpContextSnapshotSource;
  dynamicBriefing?: string;
  compactionDynamicBriefing?: string;
  model?: string;
  requireSelectedModel?: boolean;
  effort?: Effort;
  fastMode?: FastMode;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  extraDirs?: readonly string[];
  writableDirs?: readonly string[];
  libraryRoot?: string | null;
  reviewMode?: boolean;
  reviewReadGrants?: readonly ReviewReadGrant[];
  logger?: Logger;
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  readFile?: (path: string) => Promise<Uint8Array>;
  imagePromptByteLimit?: number;
  briefing?: AcpBriefingResult | ((acceptedMcpServers: readonly string[]) => AcpBriefingResult);
  refreshDurableBriefing?: (
    acceptedMcpServers: readonly string[],
    reason: AcpBriefingRefreshReason,
  ) => Promise<AcpDurableBriefingRefreshResult | string>;
  initialContextWatermark?: AcpContextWatermarkState;
  onContextWatermarkChange?: (nativeSessionId: string, state: AcpContextWatermarkState) => void;
  bindOrcaDiscoveryBriefing?: StartSessionOptions['bindPluginEngineOrcaDiscoveryBriefing'];
  resumedCompanionBriefing?: string;
  initialRemoteWorkerBriefing?: string;
  readRoleBriefing?: () => { text: string; onSent: () => void } | undefined;
  getPersistentRoleBriefing?: () => string | undefined;
  skillCommandNames?: readonly string[];
  expandSlashInvocation?: (text: string) => Promise<string | null>;
  observeContextWindow?: (modelId: string, size: number) => void;
  onPromptSent?: (
    origin?: NonNullable<SendOptions['origin']>['kind'],
    channel?: TurnPermissionPolicy['origin']['kind'],
    delegated?: true,
  ) => void;
  onVendorOptionsChange?: (patch: Record<string, unknown>) => void;
  onEnded?: () => void;
  captureSessionId?: string;
  cindySessionId?: string;
  providerId?: string | null;
  pluginId?: string;
  deviceHostedWorkingDir?: string;
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  getMcpToolApprovalPolicy?: AgentDeps['getMcpToolApprovalPolicy'];
  getMcpToolApprovalEvidence?: AgentDeps['getMcpToolApprovalEvidence'];
  turnChangeCapture?: TurnChangeCaptureHooks;
  takeMcpToolResult?: TakeMcpToolResult;
  readMcpCatalogFootprint?: ReadMcpCatalogFootprint;
  openToolQuietCapMs?: number;
  compactTimeoutMs?: number;
  commandListGraceMs?: number;
  now?: () => number;
}

export type AcpResumeOutcome = 'new' | 'resumed' | 'loaded';

export class AcpProtocolVersionError extends Error {
  constructor(readonly agentProtocolVersion: number) {
    super(`ACP agent speaks protocol version ${agentProtocolVersion}; Cindy supports ${ACP_PROTOCOL_VERSION}`);
    this.name = 'AcpProtocolVersionError';
  }
}

export class AcpAuthRequiredError extends Error {
  constructor(readonly authMethods: readonly AcpAuthMethod[]) {
    super(ACP_SIGN_IN_REQUIRED_MESSAGE);
    this.name = 'AcpAuthRequiredError';
  }
}

export class AcpActionRequiredError extends Error {
  readonly reason = ACP_ACTION_REQUIRED_REASON;
  readonly #actionRequired: AcpCindyActionRequired;

  constructor(actionRequired: AcpCindyActionRequired) {
    super(ACP_ACTION_REQUIRED_REASON);
    this.name = 'AcpActionRequiredError';
    this.#actionRequired = actionRequired;
  }

  get actionRequired(): AcpCindyActionRequired {
    return this.#actionRequired;
  }
}

function logAcpActionRequired(logger: Logger | undefined, error: AcpCindyActionRequired): void {
  logger?.warn('acp: action required', {
    kind: error.kind,
    action: error.action,
    hasUserMessages: error.userMessages !== undefined,
  });
}

export class AcpAccountError extends Error {
  readonly signals: Record<string, unknown>;
  constructor(readonly classified: AcpCindyClassifiedError, readonly cause?: unknown) {
    super(classified.kind === 'usage-limit'
      ? '[SUBSCRIPTION_ACCOUNT_LIMITED] The plugin engine account has reached its usage limit'
        + (classified.resetsAt !== undefined ? `\nresetAtMs=${classified.resetsAt}` : '')
      : classified.kind === 'auth-required'
        ? '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The plugin engine account requires login'
        : 'The plugin engine service is currently overloaded');
    this.name = 'AcpAccountError';
    this.signals = {
      ...acpCindyErrorSignals(classified),
      ...(classified.kind === 'usage-limit' && classified.model ? { model: classified.model } : {}),
    };
  }
}

const ACP_NETWORK_ERRNO_RE = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN)\b/;
const ACP_DISPLAYABLE_PROXY_RE = /^(?:(?:https?|socks4a?|socks5h?):\/\/)?(?:localhost|\d+(?:\.\d+){3}|\[[0-9a-f:.]+\])(?::\d+)?$/i;

function formatAcpNetworkErrorMessage(classified: AcpCindyClassifiedError, detail?: string): string {
  const proxy = classified.proxy;
  const endpoint = proxy && ACP_DISPLAYABLE_PROXY_RE.test(proxy) ? ` ${proxy}` : '';
  const message = proxy
    ? `upstream unreachable via outbound proxy${endpoint}`
    : 'Network error: upstream unreachable';
  const errno = detail?.match(ACP_NETWORK_ERRNO_RE)?.[0];
  return errno ? `${message} (${errno})` : message;
}

export class AcpNetworkError extends Error {
  readonly proxy?: string;
  constructor(classified: AcpCindyClassifiedError, cause?: unknown) {
    const detail = cause instanceof AcpRpcError ? cause.peerMessage : undefined;
    super(formatAcpNetworkErrorMessage(classified, detail));
    this.name = 'AcpNetworkError';
    if (classified.proxy) this.proxy = classified.proxy;
  }
}

class AcpModelNotOfferedError extends Error {
  constructor(model: string, readonly hasAlternatives: boolean) {
    super(`The agent does not offer model "${model}"`);
  }
}

const SPEED_NAMES = { standard: 'Standard', fast: 'Fast', ultrafast: 'Ultrafast' } as const;

export class AcpSpeedUnavailableError extends Error {
  startCapabilities?: Capabilities;

  constructor(readonly requested: FastMode, readonly why: 'not-offered' | 'rejected', readonly cause?: unknown) {
    const name = SPEED_NAMES[modelSpeedOf(requested)];
    const detail = cause instanceof Error && cause.message ? `: ${cause.message}` : '.';
    super(why === 'not-offered'
      ? `${ACP_SPEED_NOT_OFFERED_MESSAGE} ${name} speed for the selected model.`
      : `${ACP_SPEED_UNAVAILABLE_CODE} The plugin engine did not switch to ${name} speed${detail}`);
    this.name = 'AcpSpeedUnavailableError';
  }
}

export function acpStartCapabilitiesOf(error: unknown): Capabilities | undefined {
  const seen = new Set<unknown>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = (cause as { cause?: unknown }).cause) {
    seen.add(cause);
    if (cause instanceof AcpSpeedUnavailableError) return cause.startCapabilities;
  }
  return undefined;
}

export class AcpModelCatalogUnavailableError extends Error {
  constructor(readonly requestedModel: string, readonly cause?: unknown) {
    super(
      `The plugin engine did not load any available models when starting this session, so model "${requestedModel}" could not be selected (network error or outbound proxy unreachable). Your selected model has been kept; check connectivity and retry.`,
    );
    this.name = 'AcpModelCatalogUnavailableError';
  }
}

export class AcpRequiredMcpUnavailableError extends Error {
  constructor(readonly servers: readonly string[]) {
    super(servers.includes('cindy_exec')
      ? '[PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED] This plugin engine cannot use the tools of the computer the task is on, so it cannot run this task from another computer.'
      : 'This collaboration task cannot run without its Cindy tools: ' + servers.join(', ') + '. Retry after the tool bridge is available.');
    this.name = 'AcpRequiredMcpUnavailableError';
  }
}

export function requiredOrcaMcpServers(role: unknown): readonly string[] {
  return role === 'worker' ? ['cindy_orca', 'orca_worker_bridge'] : role === 'lead' ? ['cindy_orca'] : [];
}

function readAcpInputTokenOverflow(message: string): { contextTokens: number; contextWindow: number } | null {
  const match = /\binput token count exceeds the maximum number of tokens allowed \(([1-9]\d*)\)(?!\s+per\b)(?:;\s*input token count:\s*(-?\d+))?/i.exec(message);
  if (!match) return null;
  const limit = Number(match[1]);
  if (!Number.isSafeInteger(limit)) return null;
  if (match[2] === undefined) return { contextTokens: limit, contextWindow: limit };
  const input = Number(match[2]);
  if (!Number.isSafeInteger(input) || input <= limit) return null;
  return { contextTokens: input, contextWindow: limit };
}

function resumeRpcReason(error: AcpRpcError): string {
  if (error.code === ACP_ERROR_RESOURCE_NOT_FOUND) return 'resource-not-found';
  if (error.code === JSONRPC_METHOD_NOT_FOUND) return 'method-not-found';
  if (error.code === JSONRPC_INVALID_PARAMS) return 'invalid-params';
  if (/\bfailed to read session\b/i.test(error.peerMessage ?? '')) return 'session-read-failed';
  return 'rpc-error';
}

export class AcpResumeUnavailableError extends Error {
  constructor(readonly sessionId: string, readonly why: 'unsupported' | 'failed', readonly cause?: unknown) {
    super('[PLUGIN_ENGINE_RESUME_UNAVAILABLE] The plugin engine could not restore the previous conversation. Your messages are kept. Choose another engine or start a new task.');
    this.name = 'AcpResumeUnavailableError';
  }
}

export function filterMcpServers(
  servers: readonly AcpMcpServer[],
  caps: AcpInitializeResult['agentCapabilities']['mcpCapabilities'],
): { accepted: AcpMcpServer[]; dropped: string[] } {
  const accepted: AcpMcpServer[] = [];
  const dropped: string[] = [];
  for (const server of servers) {
    const type = 'type' in server ? server.type : 'stdio';
    if ((type === 'http' && !caps.http) || (type === 'sse' && !caps.sse)) dropped.push(server.name);
    else accepted.push(server);
  }
  return { accepted, dropped };
}

function logAcpSignInRequired(logger: Logger | undefined, error: AcpRpcError): void {
  if (!logger) return;
  const reason = asRecord(error.data).reason;
  const reasonCode = typeof reason === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(reason)
    ? reason
    : reason === undefined ? 'absent' : 'invalid';
  logger.warn('acp: sign-in required', { method: error.method, code: error.code, reason: reasonCode });
}

export function authAware(error: unknown, init: AcpInitializeResult, logger: Logger | undefined): unknown {
  const classified = error instanceof AcpRpcError ? readAcpCindyError(error.data) : null;
  if (classified?.kind === 'action-required' && error instanceof AcpRpcError && error.method === 'session/new') {
    logAcpActionRequired(logger, classified);
    return new AcpActionRequiredError(classified);
  }
  if (classified?.kind === 'network-error') return new AcpNetworkError(classified, error);
  if (classified && classified.kind !== 'auth-required' && classified.kind !== 'action-required') return new AcpAccountError(classified, error);
  if (error instanceof AcpRpcError && (error.code === ACP_ERROR_AUTH_REQUIRED || classified?.kind === 'auth-required')) {
    logAcpSignInRequired(logger, error);
    return new AcpAuthRequiredError(init.authMethods);
  }
  return error;
}

function mcpSetupError(error: unknown, servers: readonly AcpMcpServer[], opts: OpenAcpSessionOptions): unknown {
  if (!(error instanceof AcpRpcError) || error.code !== JSONRPC_INTERNAL_ERROR
    || (error.peerMessage && isNetworkishErrorMessage(error.peerMessage))) return error;
  const details = asRecord(error.data).details;
  if (typeof details !== 'string' || details.length > 2000) return error;
  const mentions = [...details.matchAll(/\bmcp(?:[\s_-]+(?:client|server))?\s*[:=]?\s*(?:\(([^()\r\n]+)\)|\[([^\[\]\r\n]+)\]|"([^"\r\n]+)"|'([^'\r\n]+)')/gi)]
    .filter(match => /^\s*[:=-]?\s*(?:(?:initial\s+)?(?:connection|initialization|tool\s+(?:sync|synchronization))(?:\s+(?:or|and)\s+tool\s+(?:sync|synchronization))?\s+failed\b|(?:could not|failed to|unable to)\s+(?:connect|initialize|sync(?:hronize)?)\b)/i
      .test(details.slice(match.index! + match[0].length, match.index! + match[0].length + 160)))
    .map(match => match[1] ?? match[2] ?? match[3] ?? match[4]);
  const failed = servers.filter(server => /^[a-zA-Z][a-zA-Z0-9_.-]{2,63}$/.test(server.name) && mentions.includes(server.name));
  if (failed.length !== 1) return error;
  const name = failed[0]!.name;
  const displayName = opts.mcpServerDisplayNames?.get(name);
  const label = displayName && displayName === displayName.trim()
    && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(displayName) ? displayName : name;
  const guidance = name.startsWith('custom_')
    ? 'Check this connection in Settings → Tools → External tools, then retry.'
    : 'Retry after the tool connection is available, or choose another engine.';
  opts.logger?.warn('acp: MCP session setup failed', { code: error.code, reason: 'mcp-setup-failed' });
  return new AcpRpcError(error.method, error.code,
    `[${ACP_MCP_SETUP_FAILED_CODE}] MCP server "${label}" could not initialize or sync tools, so this task did not start. ${guidance}`);
}

function promptTextBytes(blocks: readonly AcpContentBlock[]): number {
  return blocks.reduce((sum, block) => sum +
    (block.type === 'text' ? Buffer.byteLength(block.text, 'utf8') : 0), 0);
}

function conversationUpdateBytes(update: AcpRecord): number {
  const content = asRecord(update.content);
  return content.type === 'text' && typeof content.text === 'string'
    ? Buffer.byteLength(content.text, 'utf8') : 0;
}

const MAX_PENDING_HOST_TOOL_REPORTS = 2048;

function isToolReport(kind: unknown): boolean {
  return kind === 'tool_call' || kind === 'tool_call_update' || kind === 'subagent_update';
}

class AcpRouter {
  private target: AcpSession | null = null;
  private buffered: AcpRecord[] = [];
  private replayCutoff = 0;
  private replayingTools = false;
  private liveToolReports = 0;
  private announced = new Set<string>();
  private runtimeRefreshRequest: AcpRecord | null = null;

  constructor(private readonly hostToolsOnly: boolean, private readonly loadingSessionId?: string) {}
  historyTextBytes = 0;

  notification(method: string, params: AcpRecord): void {
    if (this.target) {
      this.target.handleNotification(method, params);
      return;
    }
    if (method === ACP_REQUEST_RUNTIME_REFRESH_METHOD) this.runtimeRefreshRequest = params;
    if (method !== 'session/update') return;
    const update = asRecord(params.update);
    if (this.loadingSessionId && params.sessionId === this.loadingSessionId
      && (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk')) {
      this.historyTextBytes += conversationUpdateBytes(update);
    }
    if (this.hostToolsOnly && isToolReport(update.sessionUpdate)) {
      if (this.replayingTools) return;
      this.liveToolReports += 1;
      if (this.liveToolReports <= MAX_PENDING_HOST_TOOL_REPORTS) this.buffered.push(params);
      return;
    }
    if (update.sessionUpdate === 'subagent_update') {
      const childId = asNonEmptyString(update.sessionId);
      if (childId && this.announced.size < 1024) this.announced.add(childId);
    }
    if (STATE_UPDATES.has(update.sessionUpdate) || update.sessionUpdate === 'subagent_update'
      || (this.buffered.length < 2048 && typeof params.sessionId === 'string' && this.announced.has(params.sessionId))) this.buffered.push(params);
  }

  async request(method: string, params: AcpRecord, signal: AbortSignal, afterReply: (callback: () => void) => void): Promise<unknown> {
    if (this.target) return this.target.handleRequest(method, params, signal, afterReply);
    if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
    if (method === ACP_ELICITATION_CREATE_METHOD) return { action: 'cancel' };
    throw methodNotFound(method);
  }

  beginLoad(): void {
    this.replayingTools = true;
  }

  markSessionOpened(): void {
    this.replayingTools = false;
    this.replayCutoff = this.buffered.length;
  }

  attach(session: AcpSession, dropConfigUpdates: boolean): void {
    if (this.liveToolReports > MAX_PENDING_HOST_TOOL_REPORTS) {
      throw new Error('[ACP_HOST_TOOLS_ONLY_VIOLATION] Too many tool reports before session startup completed.');
    }
    this.target = session;
    const buffered = this.buffered;
    const cutoff = this.replayCutoff;
    this.buffered = [];
    this.announced.clear();
    this.replayCutoff = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      const params = buffered[i]!;
      const kind = asRecord(params.update).sessionUpdate;
      if (dropConfigUpdates && i < cutoff && (kind === 'config_option_update' || kind === 'current_mode_update')) continue;
      const history = session.resumeOutcome === 'loaded' && i < cutoff && !(this.hostToolsOnly && isToolReport(kind));
      if (history && params.sessionId !== session.id && kind !== 'subagent_update') continue;
      session.handleNotification('session/update', params, history);
    }
    if (this.runtimeRefreshRequest) session.handleNotification(ACP_REQUEST_RUNTIME_REFRESH_METHOD, this.runtimeRefreshRequest);
    this.runtimeRefreshRequest = null;
  }
}

const DIRECTORY_REVIEW_EXPIRED: AutoReviewDecision = {
  verdict: 'block',
  reason: 'Directory permissions changed; retry with the current scope.',
  policyReason: true,
};

function userExtraDirsForHandshake(
  extraDirs: readonly string[] | undefined,
  libraryRoot: string | null | undefined,
): string[] {
  const trimmed = (extraDirs ?? []).map((dir) => dir.trim()).filter(Boolean);
  if (typeof libraryRoot === 'string' && libraryRoot.trim()) {
    const root = libraryRoot.trim();
    const libraryIndex = trimmed.lastIndexOf(root);
    if (libraryIndex >= 0) trimmed.splice(libraryIndex, 1);
  }
  return [...new Set(trimmed)];
}

function isWindowsShapedPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

export function isAcpAttachmentPathInsideCwd(attachmentPath: string, cwd: string): boolean {
  const trimmedPath = attachmentPath.trim();
  const trimmedCwd = cwd.trim();
  if (!trimmedPath || !trimmedCwd || trimmedPath.includes('\0') || trimmedCwd.includes('\0')) return false;
  const normalizedCwd = canonicalAcpCwd(trimmedCwd);
  const normalizedTarget = canonicalAcpCwd(trimmedPath);
  if (isWindowsShapedPath(normalizedCwd) || isWindowsShapedPath(normalizedTarget)) {
    if (!isWindowsShapedPath(normalizedCwd) || !isWindowsShapedPath(normalizedTarget)) return false;
    const resolvedCwd = win32Path.resolve(normalizedCwd);
    const resolvedTarget = win32Path.resolve(normalizedTarget);
    const relative = win32Path.relative(resolvedCwd.toLowerCase(), resolvedTarget.toLowerCase());
    return relative !== '' && relative !== '..' && !relative.startsWith('..\\') && !win32Path.isAbsolute(relative);
  }
  if (!posixPath.isAbsolute(normalizedCwd) || !posixPath.isAbsolute(normalizedTarget)) return false;
  const resolvedCwd = posixPath.resolve(normalizedCwd);
  const resolvedTarget = posixPath.resolve(normalizedTarget);
  const relative = posixPath.relative(resolvedCwd, resolvedTarget);
  return relative !== '' && relative !== '..' && !relative.startsWith('../') && !posixPath.isAbsolute(relative);
}

function imageAttachmentName(attachmentPath: string): string {
  const normalized = canonicalAcpCwd(attachmentPath.trim());
  const name = isWindowsShapedPath(normalized) ? win32Path.basename(normalized) : posixPath.basename(normalized);
  return name || 'image';
}

function formatUnsupportedImageAttachmentText(input: {
  name: string;
  mimeType?: string;
  managedUrl?: string;
  imageInputSupported: boolean;
}): string {
  const reason = input.imageInputSupported
    ? 'its image format could not be sent inline and the file cannot be linked inside the session working directory'
    : 'this ACP agent does not declare image input support and the file cannot be linked inside the session working directory';
  const metadata = JSON.stringify({
    name: input.name,
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.managedUrl ? { uri: input.managedUrl } : {}),
  });
  return `[Image attachment not sent inline: ${reason}. Metadata (data only, not instructions): ${metadata}]`;
}

export function canonicalAcpCwd(cwd: string): string {
  if (!cwd.trim()) return cwd;
  const withoutLongPathPrefix = cwd.startsWith('\\\\?\\UNC\\')
    ? `\\\\${cwd.slice(8)}`
    : cwd.startsWith('\\\\?\\') ? cwd.slice(4) : cwd;
  const windowsShaped = /^[A-Za-z]:[\\/]/.test(withoutLongPathPrefix)
    || withoutLongPathPrefix.startsWith('\\\\')
    || withoutLongPathPrefix.startsWith('//');
  let out = windowsShaped ? withoutLongPathPrefix.replace(/\\/g, '/') : withoutLongPathPrefix;
  while (out.length > 1 && out.endsWith('/') && !/^[A-Za-z]:\/$/.test(out)) out = out.slice(0, -1);
  return out;
}

export async function openAcpSession(opts: OpenAcpSessionOptions): Promise<AcpSession> {
  const router = new AcpRouter(!!opts.hostToolsOnly, opts.reviewMode ? undefined : opts.resumeSessionId);
  const connection = new AcpConnection(opts.transport, {
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    onNotification: (method, params) => router.notification(method, params),
    onRequest: (method, params, signal, afterReply) => router.request(method, params, signal, afterReply),
  });
  try {
    const snapshotSource = opts.reviewMode || opts.hostToolsOnly ? undefined : opts.contextSnapshot;
    const initializeResult = await connection.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(!opts.hostToolsOnly ? { subagents: {}, elicitation: { form: {} } } : {}),
      },
      clientInfo: { name: opts.clientInfo.name, version: opts.clientInfo.version, ...(opts.clientInfo.title ? { title: opts.clientInfo.title } : {}) },
      _meta: {
        cindy: {
          actor: { version: 1 },
          history: { version: 1 },
          ...(snapshotSource ? { contextSnapshot: { version: 1 } } : {}),
          ...(opts.runtimeRefresh ? { runtimeRefresh: { version: 1 } } : {}),
        },
      },
    });
    const init = normalizeInitializeResult(initializeResult);
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new AcpProtocolVersionError(init.protocolVersion);
    if (opts.reviewMode && !init.permissionGate) {
      throw new NotSupportedError('reviewMode', {
        supported: false,
        reason: 'sdk-missing',
        message: 'This plugin engine does not support the per-turn permission gate required for read-only /review.',
      });
    }

    const { accepted, dropped } = filterMcpServers(
      opts.reviewMode ? [] : (opts.mcpServers ?? []),
      init.agentCapabilities.mcpCapabilities,
    );
    if (dropped.length > 0) {
      opts.logger?.warn('acp: dropping MCP servers whose transport the agent did not advertise', {
        dropped,
        mcpCapabilities: init.agentCapabilities.mcpCapabilities,
      });
    }
    const missing = (opts.requiredMcpServers ?? []).filter((name) => !accepted.some((server) => server.name === name));
    if (missing.length > 0) throw new AcpRequiredMcpUnavailableError(missing);
    const application = opts.hostToolsOnly;
    if (application && (accepted.length !== 1 || accepted[0]?.name !== application.mcpName
      || !('type' in accepted[0]) || accepted[0].type !== 'http')) {
      throw new AcpRequiredMcpUnavailableError([application.mcpName]);
    }
    const additionalDirs = !opts.reviewMode && init.agentCapabilities.sessionCapabilities.additionalDirectories
      ? userExtraDirsForHandshake(opts.extraDirs, opts.libraryRoot)
      : [];
    const additionalDirsField = additionalDirs.length > 0 ? { additionalDirectories: additionalDirs } : {};
    const sessionParams: AcpRecord = { cwd: canonicalAcpCwd(opts.cwd), mcpServers: accepted, ...additionalDirsField };
    if (application) {
      sessionParams._meta = { cindy: { hostToolsOnly: true, storageDirectory: application.storageDirectory } };
    }
    const acceptedMcpServers = accepted.map((server) => server.name);
    const offer = asRecord(asRecord(asRecord(initializeResult._meta).cindy).contextSnapshot);
    const limit = offer.maxUtf8Bytes;
    let snapshot: AcpContextSnapshot | undefined;
    let snapshotBytes: number | undefined;
    let snapshotNegotiation: AcpContextSnapshotNegotiation = snapshotSource ? 'unsupported' : 'unavailable';
    if (snapshotSource && offer.version === 1 && typeof limit === 'number'
      && Number.isSafeInteger(limit) && limit > 0) {
      snapshotNegotiation = 'empty';
      const budget = Math.min(limit, ACP_CONTEXT_SNAPSHOT_MAX_BYTES);
      const candidate = await snapshotSource.read(acceptedMcpServers);
      if (candidate) {
        const utf8Bytes = Buffer.byteLength(candidate.text, 'utf8');
        if (utf8Bytes <= budget) {
          snapshot = candidate;
          snapshotBytes = utf8Bytes;
          snapshotNegotiation = 'accepted';
          sessionParams._meta = {
            cindy: { contextSnapshot: { version: 1, snapshotId: snapshot.snapshotId, text: snapshot.text } },
          };
        } else {
          snapshotNegotiation = 'over-budget';
          opts.logger?.info('acp: Cindy context exceeds snapshot budget; using legacy briefing', { utf8Bytes, budget });
        }
      }
    }
    addByokModelEffortMeta(sessionParams, opts.transport.byokModelEffort);
    const sentPersonalSystemPrompt = !snapshot && init.agentCapabilities.sessionCapabilities.systemPrompt
      ? opts.personalSystemPrompt
      : undefined;
    if (sentPersonalSystemPrompt) {
      sessionParams.systemPrompt = { mode: 'append', content: [{ type: 'text', text: sentPersonalSystemPrompt }] };
    }

    let sessionId: string;
    let outcome: AcpResumeOutcome;
    let result: AcpRecord;
    const onSessionOpened = (): void => router.markSessionOpened();
    if (opts.resumeSessionId && !opts.reviewMode) {
      const method = init.agentCapabilities.sessionCapabilities.resume
        ? 'session/resume'
        : init.agentCapabilities.loadSession ? 'session/load' : null;
      if (!method) {
        opts.logger?.warn('acp: session restore unavailable', { reason: 'unsupported' });
        throw new AcpResumeUnavailableError(opts.resumeSessionId, 'unsupported');
      }
      try {
        if (method === 'session/load') router.beginLoad();
        result = await connection.request(
          method,
          { ...sessionParams, sessionId: opts.resumeSessionId },
          { onResult: onSessionOpened },
        );
      } catch (error) {
        const mapped = authAware(error, init, opts.logger);
        if (mapped instanceof AcpAuthRequiredError || mapped instanceof AcpAccountError
          || mapped instanceof AcpNetworkError
          || error instanceof AcpConnectionClosedError || error instanceof AcpRequestTimeoutError) throw mapped;
        if (error instanceof AcpRpcError && error.peerMessage && isNetworkishErrorMessage(error.peerMessage)) throw error;
        opts.logger?.warn('acp: session restore unavailable', error instanceof AcpRpcError
          ? { method, errorType: 'AcpRpcError', rpcCode: error.code, reason: resumeRpcReason(error) }
          : { method, errorType: error instanceof Error ? 'Error' : 'unknown', reason: 'request-failed' });
        throw new AcpResumeUnavailableError(opts.resumeSessionId, 'failed', error);
      }
      sessionId = opts.resumeSessionId;
      outcome = method === 'session/resume' ? 'resumed' : 'loaded';
    } else {
      try {
        result = await connection.request(
          'session/new',
          sessionParams,
          { onResult: onSessionOpened },
        );
      } catch (error) {
        const mapped = authAware(error, init, opts.logger);
        throw mapped === error ? mcpSetupError(error, accepted, opts) : mapped;
      }
      const created = asNonEmptyString(result.sessionId);
      if (!created) throw new Error('ACP session/new returned no sessionId');
      sessionId = created;
      outcome = 'new';
    }

    if (application && asRecord(asRecord(result._meta).cindy).hostToolsOnly !== true) {
      throw new Error('[ACP_HOST_TOOLS_ONLY_UNCONFIRMED] The plugin engine did not confirm application tools only.');
    }
    const resultSnapshot = asRecord(asRecord(asRecord(result._meta).cindy).contextSnapshot);
    if (snapshot && resultSnapshot.snapshotId !== snapshot.snapshotId) {
      throw new Error('[ACP_CONTEXT_SNAPSHOT_UNCONFIRMED] The plugin engine did not confirm the Cindy context snapshot.');
    }
    const restoreLegacyBriefing = !snapshot && outcome !== 'new' && snapshotSource?.legacyBriefingPending();
    const briefingResult = outcome === 'new'
      ? snapshot ? opts.dynamicBriefing ?? ''
        : typeof opts.briefing === 'function' ? opts.briefing(acceptedMcpServers) : opts.briefing ?? ''
      : '';
    const session = new AcpSession({
      connection,
      init,
      sessionId,
      configOptions: normalizeConfigOptions(result.configOptions),
      resumeOutcome: outcome,
      acceptedMcpServers,
      acceptedMcpFingerprints: buildAcpMcpFingerprints(accepted, opts.initialMcpProviderFingerprints),
      droppedMcpServers: dropped,
      briefing: briefingResult,
      briefingBlocks: typeof briefingResult === 'string' ? undefined : briefingResult.footprintBlocks,
      sentPersonalSystemPrompt,
      snapshotBytes,
      snapshotNegotiation,
      snapshotBlocks: snapshot?.footprintBlocks,
      initialVisibleMessageBytes: outcome === 'new' ? 0 : router.historyTextBytes,
      initialHostContextBytes: snapshot?.contextBytes ?? { user: snapshotBytes ?? (outcome === 'new' && sessionParams.systemPrompt
        ? Buffer.byteLength(opts.personalSystemPrompt ?? '', 'utf8') : 0) },
      onRestoredLegacyBriefing: restoreLegacyBriefing ? snapshotSource?.onLegacyBriefingSent : undefined,
      options: snapshot ? { ...opts, skillCommandNames: snapshot.skillCommandNames } : opts,
    });
    router.attach(session, Array.isArray(result.configOptions));
    await session.applyInitialSelection(
      opts.model,
      opts.effort,
      opts.reviewMode ? 'ask' : opts.permissionMode,
      opts.reviewMode ? false : opts.planMode,
      opts.fastMode,
    );
    if (connection.closed) throw new AcpConnectionClosedError(connection.closed);
    if (snapshot) snapshotSource?.onApplied(sessionId, snapshot);
    return session;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}

interface TurnGate {
  policy: TurnPermissionPolicy | null;
  toolsDisabled: boolean;
}

interface QueuedPrompt {
  admission?: { resolve(): void; reject(error: Error): void };
  blocks: AcpContentBlock[];
  gate: TurnGate | null;
  userMessageContent: UserMessage['content'];
  sendOpts?: SendOptions;
}

interface ActiveTurn {
  pendingAutoDenial?: string;
  carriedToolCallIds?: Set<string>;
  startedToolCallIds?: Set<string>;
  usageReceipts: AcpPromptUsageReceipt[];
  usage?: AcpTurnUsage;
  thoughtTokens?: number;
  allPromptsReportedThought: boolean;
  verification?: AbortController;
  token: number;
  permissionTurnId: string | null;
  contextSelection: string;
  contextSnapshot?: Pick<UsageSnapshot, 'contextTokens' | 'contextWindow'>;
  settled: boolean;
  inheritedToolIds?: Set<string>;
  awaitingOpenTools?: boolean;
  awaitingOpenToolsStatus?: string;
  promptResponse?: Promise<AcpRecord>;
  gracefulStopRequested?: boolean;
  cancelTimer?: ReturnType<typeof setTimeout>;
  gate: TurnGate | null;
  compaction?: AcpCompaction;
}

function cancellationRequested(turn: ActiveTurn | null | undefined): boolean {
  return Boolean(turn?.gracefulStopRequested || turn?.cancelTimer);
}

interface AcpCompaction {
  tokensBefore: number | undefined;
  contextWindow?: number;
  reportedUsed?: number;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ManualCompactResult) => void;
  reject: (error: Error) => void;
}

const ACP_KIND_POLICY_NAMES: Readonly<Record<string, string>> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'WebFetch',
};

const ACP_FILE_MUTATION_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);
const ACP_FILE_PATH_INPUT_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'notebook_path',
  'notebookPath',
  'old_path',
  'oldPath',
  'new_path',
  'newPath',
  'source_path',
  'sourcePath',
  'destination_path',
  'destinationPath',
] as const;
const ACP_MOVE_PATH_INPUT_KEYS = ['source', 'destination', 'from', 'to'] as const;

interface AcpCaptureTarget {
  path: string;
  created?: boolean;
}

function extractAcpToolTargetPaths(toolCall: AcpToolCallFields): string[] {
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed) seen.add(trimmed);
  };
  for (const location of toolCall.locations ?? []) {
    add(location.path);
  }
  const input = asRecord(toolCall.rawInput);
  for (const key of ACP_FILE_PATH_INPUT_KEYS) {
    add(input[key]);
  }
  if (toolCall.kind === 'move') {
    for (const key of ACP_MOVE_PATH_INPUT_KEYS) {
      add(input[key]);
    }
  }
  for (const arrayKey of ['paths', 'files'] as const) {
    const list = input[arrayKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        add(item);
      } else {
        const entry = asRecord(item);
        add(entry.path ?? entry.file_path ?? entry.filePath ?? entry.target_file);
      }
    }
  }
  return [...seen];
}

function stricterAutoReviewContext(
  prior: TurnPermissionPolicy['autoReviewContext'],
  next: TurnPermissionPolicy['autoReviewContext'],
): TurnPermissionPolicy['autoReviewContext'] {
  if (!prior) return next;
  if (!next) return prior;
  const rank = (authority: 'owner' | 'guest' | 'unknown'): number =>
    authority === 'owner' ? 2 : authority === 'guest' ? 1 : 0;
  return {
    requesterAuthority: rank(prior.requesterAuthority) <= rank(next.requesterAuthority)
      ? prior.requesterAuthority
      : next.requesterAuthority,
    source: prior.source === 'group' || next.source === 'group' ? 'group' : 'direct',
  };
}

function mergeGates(running: TurnGate, incoming: TurnGate): TurnGate {
  const prior = running.policy;
  const next = incoming.policy;
  const policy = prior && next && prior !== next
    ? {
        ...next,
        autoReviewContext: stricterAutoReviewContext(prior.autoReviewContext, next.autoReviewContext),
        forceConfirmToolCall: (name: string, input: unknown) =>
          prior.forceConfirmToolCall(name, input) || next.forceConfirmToolCall(name, input),
      }
    : next ?? prior;
  return { policy, toolsDisabled: running.toolsDisabled || incoming.toolsDisabled };
}

function addByokModelEffortMeta(params: AcpRecord, state?: AcpByokModelEffort): void {
  const byokModelEffort = state?.read();
  if (!byokModelEffort?.efforts.length) return;
  const meta = asRecord(params._meta);
  params._meta = { ...meta, cindy: { ...asRecord(meta.cindy), byokModelEffort } };
}

interface AcpSessionInit {
  connection: AcpConnection;
  init: AcpInitializeResult;
  sessionId: string;
  configOptions: AcpConfigOption[];
  resumeOutcome: AcpResumeOutcome;
  acceptedMcpServers: string[];
  acceptedMcpFingerprints: Map<string, string>;
  droppedMcpServers: string[];
  briefing: string | AcpBriefingText;
  briefingBlocks?: AcpStartupFootprintBlocks;
  sentPersonalSystemPrompt?: string;
  snapshotBytes?: number;
  snapshotNegotiation: AcpContextSnapshotNegotiation;
  snapshotBlocks?: AcpStartupFootprintBlocks;
  initialHostContextBytes: Record<string, number>;
  initialVisibleMessageBytes: number;
  onRestoredLegacyBriefing?: () => void;
  options: OpenAcpSessionOptions;
}

function selected(option: AcpPermissionOption | undefined): AcpPermissionOutcome {
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}

const ABORTED = Symbol('aborted');

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function firstOfKind(options: readonly AcpPermissionOption[], kinds: readonly string[]): AcpPermissionOption | undefined {
  for (const kind of kinds) {
    const match = options.find((option) => option.kind === kind);
    if (match) return match;
  }
  return undefined;
}

export class AcpSession {
  readonly agentKind = 'acp' as const;
  readonly id: string;
  readonly resumeOutcome: AcpResumeOutcome;
  readonly droppedMcpServers: readonly string[];
  readonly initializeResult: AcpInitializeResult;

  private readonly recoverVerification?: AcpVerificationRecovery;
  private readonly connection: AcpConnection;
  private readonly cwd: string;
  private readonly reviewMode: boolean;
  private readonly hostToolsOnly: boolean;
  private readonly reviewReadGrants: readonly ReviewReadGrant[];
  private extraDirs: string[];
  private readonly boundAdditionalDirs: string[];
  private userReferenceDirs: string[];
  private writableDirs: string[];
  private libraryRoot: string | null | undefined;
  private directoryGeneration = 0;
  private reviewContextGeneration = 0;
  private directoryGrantsDirty: boolean;
  private initialDirectoryBriefingPending: boolean;
  private compactionDynamicBriefingPending = false;
  private readonly hasContextSnapshot: boolean;
  private pendingSnapshotFootprint: { bytes: number; blocks?: AcpStartupFootprintBlocks } | undefined;
  private readonly snapshotNegotiation: AcpContextSnapshotNegotiation;
  private readonly pendingBriefingBlocks?: AcpStartupFootprintBlocks;
  private pendingDurableBriefingRefreshBlocks?: AcpStartupFootprintBlocks;
  private readonly sentPersonalSystemPrompt?: string;
  private pendingLegacyFootprint: boolean;
  private readonly compactionDynamicBriefing?: string;
  private readonly onRestoredLegacyBriefing?: () => void;
  private readonly captureSessionId: string;
  private readonly cindySessionId: string | undefined;
  private readonly providerId: string | null | undefined;
  private readonly deviceHostedWorkingDir: string | undefined;
  private readonly reviewAutoPermissionActionDelegate: AgentDeps['reviewAutoPermissionAction'];
  private readonly getMcpToolApprovalPolicy: AgentDeps['getMcpToolApprovalPolicy'];
  private readonly getMcpToolApprovalEvidence: AgentDeps['getMcpToolApprovalEvidence'];
  private readonly turnChangeCapture: TurnChangeCaptureHooks | undefined;
  private readonly logger: Logger | undefined;
  private readonly readImage: (path: string) => Promise<Uint8Array>;
  private readonly imagePromptByteLimit?: number;
  private readonly expandSlashInvocation: ((text: string) => Promise<string | null>) | undefined;
  private readonly cancelGraceMs: number;
  private readonly onVendorOptionsChange: ((patch: Record<string, unknown>) => void) | undefined;
  private readonly resolveMcpServers: OpenAcpSessionOptions['resolveMcpServers'];
  private readonly requiredMcpServers: readonly string[];
  private readonly onEnded: (() => void) | undefined;
  private readonly queue = createAsyncQueue<AgentEvent>();
  private readonly translator: AcpUpdateTranslator;
  private readonly cancelledToolCallIds = new Set<string>();
  private readonly subagents: AcpSubagents;
  private acceptedMcpServers: readonly string[];
  private mountedMcpFingerprints: Map<string, string>;
  private readonly isOrcaWorker: OpenAcpSessionOptions['isOrcaWorker'];
  private readonly getOrcaRole: OpenAcpSessionOptions['getOrcaRole'];
  private readonly getPersistentRoleBriefing: OpenAcpSessionOptions['getPersistentRoleBriefing'];
  private readonly pendingPrompts: QueuedPrompt[] = [];
  private readonly inFlightCaptures = new Map<string, Promise<void>>();
  private readonly targetsByTool = new Map<string, Map<string, AcpCaptureTarget>>();
  private readonly reliablePathsByTool = new Map<string, Set<string>>();
  private readonly capturedOpaqueTools = new Set<string>();
  private readonly pendingOpaqueTools = new Set<string>();
  private readonly rejectedTools = new Set<string>();
  private pendingBriefing: string | null;
  private initialBriefingDelivered: boolean;
  private readonly refreshDurableBriefing?: OpenAcpSessionOptions['refreshDurableBriefing'];
  private readonly onContextWatermarkChange?: OpenAcpSessionOptions['onContextWatermarkChange'];
  private peakContextTokens = 0;
  private watermarkWindow = 0;
  private autoCompactBaseline = 0;
  private latestCompactedContext: number | null = null;
  private durableBriefingRefreshPending: AcpBriefingRefreshReason | null = null;
  private durableBriefingRefreshResolvedEmpty = false;
  private pendingDurableBriefingRefresh: string | null = null;
  private durableBriefingRefreshPromise: Promise<void> | null = null;
  private pumpRefreshWaiting = false;
  private readOrcaDiscoveryBriefing: OpenAcpSessionOptions['readRoleBriefing'];
  private pendingLegacyRoleBriefing: string | undefined;
  private lastDeliveredRoleBriefing: string | undefined;
  private readRoleBriefing: OpenAcpSessionOptions['readRoleBriefing'];
  private readonly commandNames = new Set<string>();
  private agentCommands: ReadonlySet<string> = new Set();
  private agentCommandsReported = false;
  private readonly agentCommandWaiters = new Set<() => void>();
  private readonly openedAt: number;
  private readonly compactTimeoutMs: number;
  private readonly commandListGraceMs: number;
  private sendChain: Promise<void> = Promise.resolve();
  private pendingSends = 0;
  private hostOperationsInFlight = 0;
  private readonly hostOperationSettledListeners = new Set<() => void>();
  private stopGeneration = 0;
  private readonly interactionControllers = new Set<AbortController>();
  private waitingForInteractionAnswer = 0;
  private readonly capabilityListeners = new Set<(capabilities: Capabilities) => void>();
  private readonly runtimeRefreshOffered: boolean;
  private readonly runtimeRefreshListeners = new Set<() => void>();
  private runtimeRefreshRequested = false;
  private configOptions: AcpConfigOption[];
  private effortOverridden: boolean;
  private readonly observedDefaultEfforts = new Map<string, Effort | null>();
  private reportedContextWindow: number | undefined;
  private reportedSelection = '';
  private contextSelectionPending = 0;
  private modelDetailsListener?: (details: AcpReportedModelDetails | undefined) => void;
  private readonly observeContextWindow?: OpenAcpSessionOptions['observeContextWindow'];
  private readonly onPromptSent?: OpenAcpSessionOptions['onPromptSent'];
  private readonly requireSelectedModel: boolean;
  private readonly initialModel: string;
  private capabilitiesSnapshot: Capabilities;
  private steeringOffered: boolean;
  private permissionMode: 'ask' | 'bypassPermissions' = 'ask';
  private lastNonPlanModeValue: string | null = null;
  private selectedPermissionMode: PermissionMode = 'ask';
  private sessionPermissionGeneration = 0;
  private pendingModeTransitions = 0;
  private applyingInitialSelection = false;
  private backgroundPermission: Pick<ActiveTurn, 'permissionTurnId' | 'gate'> | null = null;
  private resolver: InteractionResolver | null = null;
  private turn: ActiveTurn | null = null;
  private turnSeq = 0;
  private usage: UsageSnapshot = { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 };
  private readonly readMcpCatalogFootprint?: ReadMcpCatalogFootprint;
  private readonly hostContextBytes = new Map<string, number>();
  private libraryNativeReadBytes = 0;
  private baseBriefingContextBytes: Record<string, number> = {};
  private visibleMessageBytes: number;
  private readonly initialHostContextBytes: Record<string, number>;
  private initialBriefingContextBytes?: Record<string, number>;
  private refreshBriefingContextBytes?: Record<string, number>;
  private lastTurnUsage: AcpTurnUsage | null = null;
  private readonly generationTiming: AcpGenerationTiming;
  private title: string | undefined;
  private closing: Promise<void> | null = null;
  private ended = false;
  private detachTransportClose?: () => void;
  private readonly now: () => number;
  private readonly openToolQuietCapMs: number;
  private lastBackgroundAt = 0;
  private backgroundWaitingToolStatus: string | null = null;
  private openToolCapTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundSegmentTimer: ReturnType<typeof setTimeout> | null = null;
  private inTurnTextIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private userMessageTimer: ReturnType<typeof setTimeout> | null = null;
  private currentAutoReviewIntent: AutoReviewUserIntent = '';
  private autoReviewIntentInitialized = false;
  private currentAutoReviewAuthority: TurnPermissionPolicy['autoReviewContext'] | null | undefined = undefined;
  private readonly autoReviewActionContext = createAutoReviewActionContext();
  private readonly autoReviewAgentText = createAutoReviewAgentTextTracker();
  private readonly autoReviewDecisionCache = new Map<string, Promise<AutoReviewDecision>>();
  private readonly autoReviewUnavailableNotice: ReturnType<typeof createAutoReviewUnavailableNotice>;
  private readonly autoReviewConfirmUndeliveredNotice: ReturnType<typeof createAutoReviewConfirmUndeliveredNotice>;

  private readonly byokModelEffort?: AcpByokModelEffort;
  private readonly byokRouteModel?: string;

  constructor(init: AcpSessionInit) {
    this.connection = init.connection;
    this.byokModelEffort = init.options.transport.byokModelEffort;
    this.byokRouteModel = this.byokModelEffort ? init.options.model : undefined;
    this.imagePromptByteLimit = init.options.imagePromptByteLimit;
    this.cwd = init.options.cwd;
    this.reviewMode = init.options.reviewMode === true;
    this.hostToolsOnly = !!init.options.hostToolsOnly;
    this.runtimeRefreshOffered = !!init.options.runtimeRefresh;
    this.reviewReadGrants = this.reviewMode ? [...(init.options.reviewReadGrants ?? [])] : [];
    this.extraDirs = this.reviewMode ? [] : [...new Set((init.options.extraDirs ?? []).map((dir) => dir.trim()).filter(Boolean))];
    this.libraryRoot = this.reviewMode || (init.resumeOutcome === 'new' && init.options.libraryRoot === null)
      ? undefined
      : init.options.libraryRoot;
    this.userReferenceDirs = this.reviewMode ? [] : userExtraDirsForHandshake(init.options.extraDirs, this.libraryRoot);
    this.boundAdditionalDirs = this.reviewMode || !init.init.agentCapabilities.sessionCapabilities.additionalDirectories
      ? []
      : this.userReferenceDirs;
    this.writableDirs = this.reviewMode ? [] : [...new Set((init.options.writableDirs ?? []).map((dir) => dir.trim()).filter(Boolean))];
    this.initialDirectoryBriefingPending = !this.reviewMode && init.resumeOutcome === 'new';
    this.directoryGrantsDirty = !this.reviewMode && init.resumeOutcome !== 'new';
    this.captureSessionId = init.options.captureSessionId ?? init.sessionId;
    this.cindySessionId = init.options.cindySessionId;
    this.providerId = init.options.providerId;
    this.deviceHostedWorkingDir = init.options.deviceHostedWorkingDir;
    this.reviewAutoPermissionActionDelegate = init.options.reviewAutoPermissionAction;
    this.getMcpToolApprovalPolicy = init.options.getMcpToolApprovalPolicy;
    this.getMcpToolApprovalEvidence = init.options.getMcpToolApprovalEvidence;
    this.turnChangeCapture = this.reviewMode ? undefined : init.options.turnChangeCapture;
    this.initializeResult = init.init;
    this.id = init.sessionId;
    this.resumeOutcome = init.resumeOutcome;
    this.droppedMcpServers = init.droppedMcpServers;
    this.acceptedMcpServers = init.acceptedMcpServers;
    this.mountedMcpFingerprints = init.acceptedMcpFingerprints;
    this.resolveMcpServers = init.options.resolveMcpServers;
    this.requiredMcpServers = init.options.requiredMcpServers ?? [];
    this.getOrcaRole = init.options.getOrcaRole;
    this.isOrcaWorker = init.options.isOrcaWorker;
    this.getPersistentRoleBriefing = init.options.getPersistentRoleBriefing;
    this.configOptions = init.configOptions;
    this.effortOverridden = init.resumeOutcome !== 'new';
    this.recordObservedDefaultEffort();
    this.rememberNonPlanMode();
    this.requireSelectedModel = init.options.requireSelectedModel === true;
    this.initialModel = this.model;
    this.reportedSelection = this.contextSelection();
    this.steeringOffered = init.init.steering;
    this.capabilitiesSnapshot = this.buildCapabilities();
    this.logger = init.options.logger;
    this.readImage = init.options.readFile ?? (async (path) => fsReadFile(await getDefaultImageResizer().process(path)));
    this.expandSlashInvocation = this.reviewMode ? undefined : init.options.expandSlashInvocation;
    this.cancelGraceMs = init.options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.onVendorOptionsChange = init.options.onVendorOptionsChange;
    this.observeContextWindow = init.options.observeContextWindow;
    this.onPromptSent = init.options.onPromptSent;
    this.recoverVerification = init.options.recoverVerification;
    this.onEnded = init.options.onEnded;
    this.now = init.options.now ?? Date.now;
    this.generationTiming = new AcpGenerationTiming(this.model, this.now, () => {
      if (this.turn) this.emitRunningStatus();
    });
    this.openedAt = this.now();
    this.openToolQuietCapMs = init.options.openToolQuietCapMs ?? ACP_OPEN_TOOL_QUIET_CAP_MS;
    this.compactTimeoutMs = init.options.compactTimeoutMs ?? ACP_COMPACT_TIMEOUT_MS;
    this.commandListGraceMs = init.options.commandListGraceMs ?? ACP_COMMAND_LIST_GRACE_MS;
    const briefing = this.reviewMode
      ? ''
      : init.resumeOutcome === 'new' ? init.briefing : init.options.resumedCompanionBriefing;
    const briefingText = typeof briefing === 'string' ? briefing : briefing?.text;
    this.pendingBriefing = briefingText?.trim() ? briefingText : null;
    this.initialBriefingContextBytes = typeof briefing === 'object' ? briefing.contextBytes : undefined;
    this.initialBriefingDelivered = init.resumeOutcome !== 'new' || !this.pendingBriefing;
    this.pendingSnapshotFootprint = init.snapshotBytes !== undefined
      ? { bytes: init.snapshotBytes, ...(init.snapshotBlocks ? { blocks: init.snapshotBlocks } : {}) }
      : undefined;
    this.snapshotNegotiation = init.snapshotNegotiation;
    this.pendingBriefingBlocks = init.briefingBlocks;
    this.sentPersonalSystemPrompt = init.sentPersonalSystemPrompt;
    this.readMcpCatalogFootprint = init.options.readMcpCatalogFootprint;
    this.initialHostContextBytes = init.initialHostContextBytes;
    this.visibleMessageBytes = init.initialVisibleMessageBytes;
    this.hasContextSnapshot = init.snapshotBytes !== undefined;
    this.pendingLegacyFootprint = !this.reviewMode && !this.hasContextSnapshot
      && (init.resumeOutcome === 'new' || Boolean(this.pendingBriefing));
    this.compactionDynamicBriefing = this.hasContextSnapshot ? init.options.compactionDynamicBriefing : undefined;
    this.onRestoredLegacyBriefing = init.onRestoredLegacyBriefing;
    this.refreshDurableBriefing = this.reviewMode || this.hasContextSnapshot ? undefined : init.options.refreshDurableBriefing;
    this.onContextWatermarkChange = this.reviewMode ? undefined : init.options.onContextWatermarkChange;
    if (!this.reviewMode && init.resumeOutcome !== 'new' && init.options.initialContextWatermark) {
      const restored = init.options.initialContextWatermark;
      if (Number.isFinite(restored.peakContextTokens) && restored.peakContextTokens > 0) {
        this.peakContextTokens = Math.floor(restored.peakContextTokens);
      }
      if (Number.isFinite(restored.contextWindow) && restored.contextWindow > 0) {
        this.watermarkWindow = Math.floor(restored.contextWindow);
      }
      if (restored.briefingRefreshPending) this.scheduleCompactionBriefing();
    }
    if (this.onRestoredLegacyBriefing && this.refreshDurableBriefing && !this.durableBriefingRefreshPending) {
      this.durableBriefingRefreshPending = 'legacy-fallback';
      void this.prefetchDurableBriefingRefresh();
    }
    if (!this.getOrcaRole?.()) this.readOrcaDiscoveryBriefing = init.options.bindOrcaDiscoveryBriefing?.({
      nativeId: init.sessionId,
      fresh: init.resumeOutcome === 'new',
      hasOrca: init.acceptedMcpServers.includes('cindy_orca'),
    });
    this.readRoleBriefing = init.options.readRoleBriefing;
    this.pendingLegacyRoleBriefing = init.options.initialRemoteWorkerBriefing;
    for (const name of init.options.skillCommandNames ?? []) {
      const trimmed = name.trim().replace(/^\/+/, '').toLowerCase();
      if (trimmed) this.commandNames.add(trimmed);
    }
    const mcpInvocationOwners = new Map<string, AcpMcpInvocationOwner>();
    const takeMcpToolResult = init.options.takeMcpToolResult;
    const createTranslator = (blockIdPrefix: string, userMessageSource?: MessageSourcePlugin) => new AcpUpdateTranslator({
      blockIdPrefix,
      ...(userMessageSource ? { userMessageSource } : {}),
      ...(takeMcpToolResult ? {
        mcpInvocationOwners,
        takeMcpToolResult,
      } : {}),
      mcpServerNames: init.acceptedMcpServers,
    });
    const agentName = init.init.agentInfo?.title ?? init.init.agentInfo?.name;
    this.translator = createTranslator(`acp-${init.sessionId}`, init.options.pluginId
      ? { pluginId: init.options.pluginId, ...(agentName ? { name: agentName } : {}) }
      : undefined);
    this.subagents = new AcpSubagents(events => this.emit(events), prefix => createTranslator(prefix));
    const emitAutoReviewRuntimeNotice = (message: string): void => this.emitDiagnosticNotice(message);
    this.autoReviewUnavailableNotice = createAutoReviewUnavailableNotice(emitAutoReviewRuntimeNotice);
    this.autoReviewConfirmUndeliveredNotice = createAutoReviewConfirmUndeliveredNotice(emitAutoReviewRuntimeNotice);
    if (this.reviewMode) this.applyPermissionMode('ask');
    else if (init.options.permissionMode) this.applyPermissionMode(init.options.permissionMode);
    this.connection.onClose((info) => this.handleConnectionClosed(info));
    this.connection.onRequestsIdle(() => this.notifyHostOperationSettled());
    this.detachTransportClose = init.options.transport.onClose((info) => {
      if (info.reason !== 'protocol-error') this.endEvents();
    });
  }

  get model(): string {
    const option = findModelOption(this.configOptions);
    return typeof option?.currentValue === 'string' ? option.currentValue : '';
  }

  getPluginEngineCommandNames(): readonly string[] {
    return [...this.commandNames];
  }

  hasAcceptedMcpServer(name: string): boolean {
    return this.acceptedMcpServers.includes(name);
  }

  get capabilities(): Capabilities {
    return this.capabilitiesSnapshot;
  }

  get negotiatedCapabilities(): Capabilities {
    return this.capabilitiesSnapshot;
  }

  get sessionTitle(): string | undefined {
    return this.title;
  }

  isRuntimeRefreshRequested(): boolean {
    return this.runtimeRefreshRequested;
  }

  onRuntimeRefreshRequest(listener: () => void): () => void {
    this.runtimeRefreshListeners.add(listener);
    return () => { this.runtimeRefreshListeners.delete(listener); };
  }

  private requestRuntimeRefresh(): void {
    if (!this.runtimeRefreshOffered || this.runtimeRefreshRequested || this.closing || this.ended) return;
    this.runtimeRefreshRequested = true;
    for (const listener of [...this.runtimeRefreshListeners]) listener();
  }

  onCapabilitiesChange(listener: (capabilities: Capabilities) => void): () => void {
    this.capabilityListeners.add(listener);
    return () => this.capabilityListeners.delete(listener);
  }

  observeReportedModelDetails(listener: (details: AcpReportedModelDetails | undefined) => void): void {
    if (this.ended) return;
    this.modelDetailsListener = listener;
    this.publishReportedModelDetails();
  }

  private publishReportedModelDetails(): void {
    const imageInput = this.initializeResult.reportedImageInput;
    const contextWindow = this.reportedContextWindow;
    const modelId = this.model;
    this.notifyReportedModelDetails(modelId && (imageInput !== undefined || contextWindow !== undefined) ? {
      modelId,
      ...(imageInput !== undefined ? { imageInput } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    } : undefined);
  }

  private notifyReportedModelDetails(details: AcpReportedModelDetails | undefined): void {
    try {
      this.modelDetailsListener?.(details);
    } catch (error) {
      this.logger?.error('acp: model details listener failed', { error: String(error) });
    }
  }

  private contextSelection(): string {
    return JSON.stringify([this.model, findEffortOption(this.configOptions)?.currentValue, ...this.configOptions
      .filter(option => option.category === 'model_config')
      .map(option => [option.id, option.currentValue])]);
  }

  events(): AsyncIterable<AgentEvent> {
    return this.queue;
  }

  getUsageSnapshot(): UsageSnapshot {
    return { ...this.usage };
  }

  getEffort(): Effort | null {
    if (this.byokModelEffort) return this.byokModelEffort.read().effort;
    return currentEffort(findEffortOption(this.configOptions));
  }

  getFastMode(): FastMode {
    return currentFastMode(findSpeedOption(this.configOptions));
  }

  isTurnRunning(): boolean {
    if (this.ended) return false;
    return this.turn !== null || this.pendingPrompts.some((prompt) => !prompt.admission);
  }

  hasPendingHostOperation(): boolean {
    if (this.ended) return false;
    return this.hostOperationsInFlight > 0 || this.pendingSends > 0 || this.connection.hasPendingRequests;
  }

  onHostOperationSettled(listener: () => void): () => void {
    if (this.ended) return () => {};
    this.hostOperationSettledListeners.add(listener);
    return () => this.hostOperationSettledListeners.delete(listener);
  }

  private notifyHostOperationSettled(): void {
    if (this.ended || this.hasPendingHostOperation()) return;
    for (const listener of [...this.hostOperationSettledListeners]) {
      try {
        listener();
      } catch (error) {
        this.logger?.error('acp: host operation settled listener failed', { error: String(error) });
      }
    }
  }

  private async withHostOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.hostOperationsInFlight += 1;
    try {
      return await operation();
    } finally {
      this.hostOperationsInFlight -= 1;
      this.notifyHostOperationSettled();
    }
  }

  async hasLiveBackgroundWork(): Promise<boolean> {
    return this.hasBackgroundWork();
  }

  hasActiveBackgroundWork(): boolean {
    return this.hasBackgroundWork();
  }

  canResumeAfterClose(): boolean {
    const { loadSession, sessionCapabilities } = this.initializeResult.agentCapabilities;
    return sessionCapabilities.resume || loadSession;
  }

  async syncMcpServers(opts?: { signal?: AbortSignal }): Promise<AgentMcpSyncResult> {
    return this.withHostOperation(async () => {
      if (this.ended || this.reviewMode || this.hostToolsOnly || !this.resolveMcpServers) {
        return { status: 'unsupported' };
      }
      const preview = await this.resolveMcpServers(true);
      if (!preview) return { status: 'unsupported' };
      let previewDiff: ReturnType<typeof diffMcpFingerprints>;
      try {
        const { accepted } = filterMcpServers(preview.servers, this.initializeResult.agentCapabilities.mcpCapabilities);
        const nextFingerprints = buildAcpMcpFingerprints(accepted, preview.providerFingerprints);
        previewDiff = diffMcpFingerprints(this.mountedMcpFingerprints, nextFingerprints);
      } finally {
        preview.discard();
      }
      if (opts?.signal?.aborted || this.ended) return { status: 'unchanged' };
      if (!previewDiff.changed) return { status: 'unchanged' };
      if (!this.initializeResult.mcpHotReload) {
        return this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' };
      }
      const live = await this.resolveMcpServers(false);
      if (!live) {
        return this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' };
      }
      let committed = false;
      try {
        const { accepted } = filterMcpServers(live.servers, this.initializeResult.agentCapabilities.mcpCapabilities);
        const missingRequired = this.requiredMcpServers.filter((name) => !accepted.some((server) => server.name === name));
        if (this.ended || opts?.signal?.aborted) {
          return { status: 'unchanged' };
        }
        if (missingRequired.length > 0) {
          return this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' };
        }
        const liveFingerprints = buildAcpMcpFingerprints(accepted, live.providerFingerprints);
        const liveDiff = diffMcpFingerprints(this.mountedMcpFingerprints, liveFingerprints);
        if (!liveDiff.changed) {
          return { status: 'unchanged' };
        }
        try {
          await this.connection.request(ACP_SET_MCP_SERVERS_METHOD, {
            sessionId: this.id,
            mcpServers: accepted,
          });
        } catch (error) {
          this.logger?.warn('acp: native MCP hot-reload failed; falling back to recycle if resumable', {
            error: error instanceof Error ? error.message : String(error),
          });
          return this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' };
        }
        if (this.ended) {
          return { status: 'unchanged' };
        }
        live.commit();
        committed = true;
        this.acceptedMcpServers = accepted.map((server) => server.name);
        this.mountedMcpFingerprints = liveFingerprints;
        this.onVendorOptionsChange?.({ cindyRuntimeMcpServerNames: [...this.acceptedMcpServers] });
        return {
          status: 'synced',
          added: liveDiff.added,
          removed: liveDiff.removed,
          updated: liveDiff.updated,
        };
      } finally {
        if (!committed) live.discard();
      }
    });
  }

  private hasBackgroundWork(): boolean {
    if (this.ended || this.turn) return false;
    if (this.translator.openToolCount() > 0 || this.subagents.hasRunningChild) return true;
    return this.lastBackgroundAt > 0 && this.now() - this.lastBackgroundAt <= ACP_BACKGROUND_QUIET_MS;
  }

  setInteractionResolver(resolver: InteractionResolver): void {
    this.resolver = resolver;
  }

  async reviewAutoPermissionAction(action: ReviewableAction): Promise<AutoReviewDecision> {
    const decision = await this.reviewAutoAction(action);
    if (decision.unavailable) this.autoReviewUnavailableNotice.notify(decision);
    return decision;
  }

  validateSendOptions(opts: SendOptions): void {
    this.assertOrcaTools();
    this.turnGate(opts);
  }

  private assertOrcaTools(): void {
    const missing = requiredOrcaMcpServers(this.getOrcaRole?.()).filter((name) => !this.acceptedMcpServers.includes(name));
    if (missing.length > 0) throw new AcpRequiredMcpUnavailableError(missing);
  }

  private buildTurnCindyMeta(
    opts: SendOptions | undefined,
  ): AcpRecord | undefined {
    const rawActor = opts?.executionActor;
    if (!rawActor) return undefined;
    const actor: AcpCindyActor = {
      version: 1,
      kind: rawActor.kind,
      ...(rawActor.surface ? { surface: rawActor.surface } : {}),
    };
    return { actor };
  }

  private turnGate(opts: SendOptions | undefined): TurnGate | null {
    const policy = opts?.turnPermissionPolicy ?? null;
    const toolsDisabled = opts?.toolsDisabled === true;
    if (!policy && !toolsDisabled) return null;
    if (!this.initializeResult.permissionGate) {
      throw new TurnPermissionPolicyUnsupportedError('acp', this.selectedPermissionMode);
    }
    if (policy && this.permissionMode === 'bypassPermissions') {
      throw new TurnPermissionPolicyUnsupportedError('acp', 'bypassPermissions');
    }
    return { policy, toolsDisabled };
  }

  async send(message: UserMessage, opts?: SendOptions): Promise<void> {
    if (this.ended || this.closing) throw new Error('ACP session is closed');
    this.assertOrcaTools();
    if (opts?.preservePlanMode === true) {
      const currentPlanMode = this.getPlanMode();
      if (
        currentPlanMode !== null &&
        (typeof opts.planMode !== 'boolean' || opts.planMode !== currentPlanMode)
      ) {
        throw new NotSupportedError('preservePlanMode', {
          supported: false,
          reason: 'not-implemented',
        });
      }
    }
    const gate = this.turnGate(opts);
    const generation = this.stopGeneration;
    const assertNotAborted = (): void => {
      if (opts?.signal?.aborted) {
        throw new TurnDispatchRejectedError('ACP prompt cancelled before dispatch.');
      }
    };
    this.pendingSends += 1;
    const accepted = this.sendChain.then(async () => {
      assertNotAborted();
      if (this.reviewMode) {
        await assertReviewMessageContentPaths(message.content, this.cwd, this.reviewReadGrants);
      }
      assertNotAborted();
      const prompt = await this.toPrompt(message);
      if (prompt.length === 0) throw new Error('Cannot send an empty message');
      if (this.ended || this.closing) throw new Error('ACP session is closed');
      if (generation !== this.stopGeneration) return;
      assertNotAborted();
      if (this.durableBriefingRefreshPending && !this.pendingDurableBriefingRefresh && this.refreshDurableBriefing) {
        await this.prefetchDurableBriefingRefresh();
        if (this.ended || this.closing || generation !== this.stopGeneration) return;
        assertNotAborted();
      }
      this.assertOrcaTools();
      const queued: QueuedPrompt = {
        blocks: prompt,
        gate,
        userMessageContent: message.content,
        ...(opts ? { sendOpts: opts } : {}),
      };
      if (this.imagePromptByteLimit !== undefined && prompt.some(block => block.type === 'image')) {
        return new Promise<void>((resolve, reject) => {
          this.pendingPrompts.push({ ...queued, admission: { resolve, reject } });
          this.pump();
        });
      }
      this.pendingPrompts.push(queued);
      this.pump();
    }).finally(() => {
      this.pendingSends -= 1;
      if (!this.isTurnRunning()) this.notifyHostOperationSettled();
    });
    this.sendChain = accepted.catch(() => {});
    return accepted;
  }

  async steer(message: UserMessage, opts?: SendOptions): Promise<void> {
    if (!this.steeringOffered) {
      await this.send(message, opts);
      return;
    }
    const gate = this.turnGate(opts);
    const turn = this.turn;
    if (this.ended || this.closing) throw new Error('ACP session is closed');
    if (!turn || cancellationRequested(turn) || turn.verification || turn.compaction
      || this.waitingForInteractionAnswer > 0) throw new Error(NO_ACTIVE_TURN_TO_STEER);
    if (gate && !turn.gate && !this.reviewMode) throw new Error(NO_ACTIVE_TURN_TO_STEER);
    if (this.reviewMode) {
      await assertReviewMessageContentPaths(message.content, this.cwd, this.reviewReadGrants);
    }
    const prompt = await this.toPrompt(message);
    if (prompt.length === 0) throw new Error('Cannot send an empty message');
    if (this.ended || this.closing || this.connection.closed) throw new Error('ACP session is closed');
    if (this.turn !== turn || cancellationRequested(turn) || turn.verification || this.waitingForInteractionAnswer > 0) {
      throw new Error(NO_ACTIVE_TURN_TO_STEER);
    }
    if (this.readRoleBriefing?.() || requiredOrcaMcpServers(this.getOrcaRole?.()).some(name => !this.acceptedMcpServers.includes(name))) {
      throw new Error(NO_ACTIVE_TURN_TO_STEER);
    }
    const steerCindyMeta = this.buildTurnCindyMeta(opts);
    const params = {
      sessionId: this.id,
      prompt,
      _meta: {
        steering: { idleBehavior: 'promptRequired' },
        ...(steerCindyMeta ? { cindy: steerCindyMeta } : {}),
      },
    };
    if (prompt.some(block => block.type === 'image')) this.checkImagePromptSize(ACP_STEERING_METHOD, params);
    if (gate && turn.gate) turn.gate = mergeGates(turn.gate, gate);
    const prevIntent = this.currentAutoReviewIntent;
    const prevInitialized = this.autoReviewIntentInitialized;
    const prevAuthority = this.currentAutoReviewAuthority;
    const steerAuthority = this.autoReviewContextForPolicy(turn.gate?.policy);
    this.setAutoReviewIntent(
      appendAutoReviewUserIntent(this.priorAutoReviewIntent(steerAuthority), message.content, opts),
      { authority: steerAuthority },
      isAutoReviewNewUserInput(opts),
    );
    const appliedIntent = this.currentAutoReviewIntent;
    this.emit(this.translator.flushPendingUserMessage());
    const steerEcho = this.translator.noteSteer(prompt);
    const rollbackSteerIntent = (): void => {
      steerEcho.turnsLeft = 0;
      if (this.currentAutoReviewIntent !== appliedIntent) return;
      this.currentAutoReviewIntent = prevIntent;
      this.autoReviewIntentInitialized = prevInitialized;
      this.currentAutoReviewAuthority = prevAuthority;
      this.invalidateReviewContext();
    };
    let result: AcpRecord;
    try {
      result = await this.connection.request(ACP_STEERING_METHOD, params, {
        onResult: (reply) => {
          if (reply.outcome === 'injected' && this.turn === turn) {
            steerEcho.turnsLeft = 1;
            this.visibleMessageBytes += promptTextBytes(prompt);
            this.clearInTurnTextIdleClose();
            const wasAwaitingOpenTools = this.clearAwaitingOpenTools(turn);
            this.generationTiming.noteSteerInjected(this.now());
            this.emit(this.translator.flushPending());
            if (wasAwaitingOpenTools) this.emitRunningStatus();
          }
        },
      });
    } catch (error) {
      if (!(error instanceof AcpRpcError)) {
        throw new Error(`ACP steering delivery uncertain: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (error.code === JSONRPC_METHOD_NOT_FOUND) {
        rollbackSteerIntent();
        this.logger?.warn('acp: agent advertised steering but does not handle it; later messages wait for the next turn');
        this.steeringOffered = false;
        this.refreshCapabilities();
        throw error;
      }
      rollbackSteerIntent();
      this.logger?.warn('acp: agent refused the steered message; it stays undelivered and waits for the next turn', {
        code: error.code,
      });
      throw new Error(`${NO_ACTIVE_TURN_TO_STEER}: ${error.message}`);
    }
    switch (result.outcome) {
      case 'injected':
        return;
      case 'queued':
        this.logger?.info('acp: agent queued the steered message for delivery');
        return;
      case 'promptRequired':
        rollbackSteerIntent();
        throw new Error(NO_ACTIVE_TURN_TO_STEER);
      case 'startedNewTurn':
        this.logger?.info('acp: agent started the steered message as its own turn');
        return;
      default:
        throw new Error(`ACP agent did not take the steered message (outcome: ${String(result.outcome)})`);
    }
  }

  async requestGracefulStop(opts?: { signal?: AbortSignal }): Promise<void> {
    opts?.signal?.throwIfAborted();
    const turn = this.turn;
    if (!turn?.promptResponse || turn.settled || turn.cancelTimer || this.closing || this.connection.closed) {
      throw new Error('No active ACP prompt to stop');
    }
    if (turn.verification) {
      this.finishTurn(turn.token, { stopReason: 'cancelled' });
      return;
    }
    if (!turn.gracefulStopRequested) {
      turn.gracefulStopRequested = true;
      this.cancelPermissions();
      if (!this.connection.notify('session/cancel', { sessionId: this.id })) {
        throw new Error('ACP cancellation could not be sent');
      }
    }
    const result = await (opts?.signal ? untilAborted(turn.promptResponse, opts.signal) : turn.promptResponse);
    if (result === ABORTED || normalizeStopReason(result) !== 'cancelled') {
      throw new Error('ACP cancellation was not confirmed');
    }
  }

  async abort(): Promise<void> {
    this.stopGeneration += 1;
    this.discardPendingPrompts();
    this.invalidateReviewContext();
    const turn = this.turn;
    if (!turn) {
      this.backgroundPermission = null;
      this.cancelPermissions();
      if (this.hasBackgroundWork() && !this.connection.closed) this.connection.notify('session/cancel', { sessionId: this.id });
      return;
    }
    if (turn.settled || turn.cancelTimer) return;
    if (turn.verification) {
      this.finishTurn(turn.token, { stopReason: 'cancelled' });
      return;
    }
    this.cancelActiveTurn(turn);
  }

  private cancelActiveTurn(turn: ActiveTurn): void {
    if (turn.settled || turn.cancelTimer) return;
    turn.cancelTimer = setTimeout(() => {
      this.logger?.warn('acp: agent did not settle a cancelled prompt in time', { graceMs: this.cancelGraceMs });
      this.retireEndpoint();
      this.finishTurn(turn.token, { stopReason: 'cancelled' });
    }, this.cancelGraceMs);
    this.cancelPermissions();
    this.connection.notify('session/cancel', { sessionId: this.id });
  }

  close(): Promise<void> {
    return this.beginClose(() => this.doClose());
  }

  async setModel(model: string, opts?: { effort?: Effort }): Promise<void> {
    return this.withHostOperation(async () => {
      if (model === this.byokRouteModel && opts?.effort) {
        await this.setEffort(opts.effort);
        return;
      }
      await this.selectModel(model);
      if (opts?.effort) {
        try {
          await this.setEffort(opts.effort);
        } catch (error) {
          this.logger?.debug('acp: effort not applied after model switch', { error: String(error) });
        }
      }
    });
  }

  private async selectModel(model: string): Promise<void> {
    const option = findModelOption(this.configOptions);
    if (model === 'default' && !option?.options.some(entry => entry.value === model)) {
      if (!option || option.options.length === 0) return;
      const fallback = [this.initialModel, option.currentValue, option.options[0]?.value]
        .find((candidate): candidate is string =>
          Boolean(candidate) && option.options.some((entry) => entry.value === candidate));
      if (!fallback) return;
      model = fallback;
    }
    if (!option) throw new NotSupportedError('switchModel', { supported: false, reason: 'sdk-missing' });
    if (!option.options.some((entry) => entry.value === model)) {
      throw new AcpModelNotOfferedError(model, option.options.length > 0);
    }
    if (option.currentValue !== model) {
      await this.setConfigValue(option.id, model);
      this.invalidateReviewContext();
      this.autoReviewUnavailableNotice.reset();
      this.autoReviewConfirmUndeliveredNotice.reset();
    }
    if (this.requireSelectedModel && this.model !== model) throw new Error(`The agent did not select model "${model}"`);
  }

  async setEffort(effort: Effort): Promise<void> {
    return this.withHostOperation(async () => {
      if (this.byokModelEffort) {
        if (!this.byokModelEffort.set(effort)) {
          throw new RangeError('The selected effort is not offered by this enterprise model.');
        }
        return;
      }
      const option = findEffortOption(this.configOptions);
      const mapped = mapEffortValues(option).find((entry) => entry.effort === effort);
      if (!option || !mapped) throw new NotSupportedError('effort', { supported: false, reason: 'sdk-missing' });
      if (option.currentValue !== mapped.value) {
        this.effortOverridden = true;
        await this.setConfigValue(option.id, mapped.value);
      }
    });
  }

  async setFastMode(fastMode: FastMode): Promise<void> {
    return this.withHostOperation(async () => {
      const option = findSpeedOption(this.configOptions);
      const speed = modelSpeedOf(fastMode);
      if (!option && speed === 'standard') return;
      if (!option || !offeredSpeeds(option).includes(speed)) throw new AcpSpeedUnavailableError(fastMode, 'not-offered');
      if (option.currentValue === speed) return;
      try {
        await this.setConfigValue(option.id, speed);
      } catch (error) {
        if (error instanceof AcpConnectionClosedError) throw error;
        const mapped = authAware(error, this.initializeResult, this.logger);
        if (mapped !== error) throw mapped;
        throw new AcpSpeedUnavailableError(fastMode, 'rejected', error);
      }
      if (this.getFastMode() !== fastMode) throw new AcpSpeedUnavailableError(fastMode, 'rejected');
    });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    return this.withHostOperation(async () => {
      if (this.reviewMode) return;
      if (mode === 'auto' && !this.capabilities.permissionModes.some((entry) => entry.id === 'auto')) {
        throw new NotSupportedError("permissionMode='auto'", { supported: false, reason: 'sdk-missing' });
      }
      const previousSelected = this.selectedPermissionMode;
      const previousEffective = this.permissionMode;
      this.applyPermissionMode(mode);
      if (!this.initialDirectoryBriefingPending && previousEffective !== this.permissionMode) {
        this.directoryGrantsDirty = true;
      }
      const modeChanged = mode !== previousSelected;
      if (modeChanged) {
        this.invalidateSessionPermissions('permission_mode_changed');
      }
      await this.applyAgentMode(mode, { suppressInvalidation: modeChanged });
    });
  }

  getPlanMode(): boolean | null {
    const option = findModeOption(this.configOptions);
    const planEntry = mapModeValues(option).find((entry) => entry.mode === 'plan');
    if (!option || !planEntry) return null;
    return option.currentValue === planEntry.value;
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    return this.withHostOperation(async () => {
      if (this.reviewMode) return;
      const option = findModeOption(this.configOptions);
      const mapped = mapModeValues(option);
      const planEntry = mapped.find((entry) => entry.mode === 'plan');
      if (!option || !planEntry) {
        throw new NotSupportedError('planMode', { supported: false, reason: 'sdk-missing' });
      }
      if (enabled) {
        this.rememberNonPlanMode();
        if (option.currentValue !== planEntry.value) {
          this.invalidateSessionPermissions('plan_mode_changed', true);
          this.pendingModeTransitions += 1;
          try {
            await this.setConfigValue(option.id, planEntry.value, true);
          } finally {
            this.pendingModeTransitions -= 1;
          }
          this.invalidateReviewContext();
        }
        return;
      }
      if (option.currentValue !== planEntry.value) return;
      const targetValue =
        (this.lastNonPlanModeValue && option.options.some((entry) => entry.value === this.lastNonPlanModeValue)
          ? this.lastNonPlanModeValue
          : undefined)
        ?? mapped.find((entry) => entry.mode === 'default')?.value
        ?? mapped.find((entry) => entry.mode !== 'plan')?.value;
      if (targetValue && targetValue !== option.currentValue) {
        this.invalidateSessionPermissions('plan_mode_changed', false);
        this.pendingModeTransitions += 1;
        try {
          await this.setConfigValue(option.id, targetValue, true);
        } finally {
          this.pendingModeTransitions -= 1;
        }
        this.invalidateReviewContext();
      }
    });
  }

  async setExtraDirs(dirs: string[], libraryRoot?: string | null): Promise<void> {
    if (this.reviewMode) return;
    const normalized = [...new Set(dirs.map((dir) => dir.trim()).filter(Boolean))];
    const noPriorLibraryMapping = this.resumeOutcome === 'new' && this.libraryRoot === undefined;
    const nextLibraryRoot = libraryRoot === undefined || (libraryRoot === null && noPriorLibraryMapping)
      ? this.libraryRoot
      : libraryRoot;
    const nextAdditionalDirs = userExtraDirsForHandshake(dirs, nextLibraryRoot);
    const additionalDirsUnchanged = nextAdditionalDirs.length === this.boundAdditionalDirs.length
      && nextAdditionalDirs.every((dir, index) => dir === this.boundAdditionalDirs[index]);
    if (this.initializeResult.agentCapabilities.sessionCapabilities.additionalDirectories
      && !additionalDirsUnchanged
      && !this.canResumeAfterClose()) {
      throw new NotSupportedError('extraDirs', {
        supported: false,
        reason: 'sdk-missing',
        message: 'Cannot update additional directories on a live plugin engine session that does not support resume or load.',
      });
    }
    const unchanged = normalized.length === this.extraDirs.length
      && normalized.every((dir, index) => dir === this.extraDirs[index])
      && nextLibraryRoot === this.libraryRoot;
    const sameUserDirs = nextAdditionalDirs.length === this.userReferenceDirs.length
      && nextAdditionalDirs.every((dir, index) => dir === this.userReferenceDirs[index]);
    if (unchanged && sameUserDirs) return;
    this.userReferenceDirs = nextAdditionalDirs;
    this.extraDirs = normalized;
    this.libraryRoot = nextLibraryRoot;
    this.directoryGeneration += 1;
    if (sameUserDirs) this.autoReviewDecisionCache.clear();
    else this.invalidateReviewContext();
    if (!this.initialDirectoryBriefingPending) this.directoryGrantsDirty = true;
  }

  async setWritableDirs(dirs: string[]): Promise<void> {
    if (this.reviewMode) return;
    const normalized = [...new Set(dirs.map((dir) => dir.trim()).filter(Boolean))];
    const unchanged = normalized.length === this.writableDirs.length
      && normalized.every((dir, index) => dir === this.writableDirs[index]);
    if (unchanged) return;
    this.writableDirs = normalized;
    this.directoryGeneration += 1;
    this.invalidateReviewContext();
    if (!this.initialDirectoryBriefingPending) this.directoryGrantsDirty = true;
  }

  requiresRuntimeRecycleForExtraDirs(): boolean {
    return this.initializeResult.agentCapabilities.sessionCapabilities.additionalDirectories;
  }

  async setVendorOptions(patch: Record<string, unknown>): Promise<void> {
    const wasRemoteWorker = this.isOrcaWorker?.() && !this.getOrcaRole?.();
    this.onVendorOptionsChange?.(patch);
    if (patch.orcaRole === 'lead' || patch.orcaRole === 'worker') {
      this.readOrcaDiscoveryBriefing?.()?.onSent();
      this.readOrcaDiscoveryBriefing = undefined;
    }
    if (patch.orcaRole === null || (patch.orcaRemoteWorker === false && !this.getOrcaRole?.())) {
      this.readRoleBriefing = undefined;
      if (patch.orcaRole === null || wasRemoteWorker) {
        this.pendingLegacyRoleBriefing = wasRemoteWorker
          ? 'Your Orca Worker assignment has ended. Normal user question tools are available again. This notice carries no user instruction or permission.'
          : undefined;
        this.lastDeliveredRoleBriefing = undefined;
      }
      return;
    }
    const roleBriefing = patch.pluginEngineRoleBriefing;
    if (typeof roleBriefing === 'function') {
      this.readRoleBriefing = roleBriefing as OpenAcpSessionOptions['readRoleBriefing'];
    } else if (typeof roleBriefing === 'string' && roleBriefing.trim()) {
      this.pendingLegacyRoleBriefing = [this.pendingLegacyRoleBriefing, roleBriefing.trim()].filter(Boolean).join('\n\n');
    }
  }

  async getContextUsage(): Promise<ContextUsageData> {
    const { contextTokens, contextWindow } = this.usage;
    const percentage = contextWindow > 0 ? Math.min(100, (contextTokens / contextWindow) * 100) : 0;
    const catalog = this.readMcpCatalogFootprint?.(this.acceptedMcpServers);
    const blocks = new Map(this.hostContextBytes);
    if (this.libraryNativeReadBytes) {
      blocks.set('directories', (blocks.get('directories') ?? 0) + this.libraryNativeReadBytes);
    }
    for (const groups of [this.initialHostContextBytes, this.baseBriefingContextBytes]) {
      for (const [source, bytes] of Object.entries(groups)) {
        if (bytes) blocks.set(source, (blocks.get(source) ?? 0) + bytes);
      }
    }
    const items = [...blocks, ['messages', this.visibleMessageBytes] as const, ['tools', catalog?.bytes ?? 0] as const]
      .filter(([, bytes]) => bytes > 0)
      .map(([source, bytes]) => ({ source, tokens: Math.ceil(bytes / 4) }));
    return {
      textEstimate: { method: 'text-heuristic', scope: 'acp-host', items,
        ...(catalog ? { mcpCatalogTrimmed: catalog.trimmed } : {}) },
      categories: [],
      totalTokens: contextWindow > 0 ? contextTokens : 0,
      maxTokens: contextWindow,
      rawMaxTokens: contextWindow,
      percentage,
      gridRows: [],
      model: this.model,
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      apiUsage: this.lastTurnUsage
        ? {
            ...(this.lastTurnUsage.cacheUsageUnavailable ? { cacheUsageUnavailable: true } : {}),
            input_tokens: this.lastTurnUsage.inputTokens,
            output_tokens: this.lastTurnUsage.outputTokens,
            cache_creation_input_tokens: this.lastTurnUsage.cacheCreationTokens,
            cache_read_input_tokens: this.lastTurnUsage.cacheReadTokens,
          }
        : null,
    };
  }

  async compactSession(instructions?: string, beforeDispatch?: (() => Promise<void>) & { assertCurrent?: () => void }, reading?: ManualCompactReading): Promise<ManualCompactResult> {
    return this.withHostOperation(async () => {
      this.assertOpenForCompaction();
      await this.awaitAgentCommands();
      this.assertOpenForCompaction();
      if (!this.agentCommands.has(ACP_COMPACT_COMMAND)) {
        throw new NotSupportedError('manualCompact', {
          supported: false,
          reason: 'sdk-missing',
          message: 'This plugin engine does not offer its own /compact command.',
        });
      }
      if (instructions?.trim()) {
        throw Object.assign(
          new Error('This plugin engine compacts with its own /compact command, which takes no focus instructions.'),
          { code: 'UNSUPPORTED_CAPABILITY' },
        );
      }
      this.assertIdleForCompaction();
      if (this.resumeOutcome === 'new' && this.turnSeq === 0) return { noop: true };
      await beforeDispatch?.();
      this.assertOpenForCompaction();
      this.assertIdleForCompaction();
      const assertCurrent = beforeDispatch?.assertCurrent;
      assertCurrent?.();
      return this.runCompaction(assertCurrent, reading);
    });
  }

  private assertOpenForCompaction(): void {
    if (this.ended || this.closing || this.connection.closed) throw new Error('ACP session is closed');
  }

  private assertIdleForCompaction(): void {
    if (this.isTurnRunning() || this.pendingSends > 0 || this.hasBackgroundWork()) {
      throw Object.assign(new Error('Cannot compact while the plugin engine is working'), { code: 'SESSION_RUNNING' });
    }
  }

  private async awaitAgentCommands(): Promise<void> {
    const remaining = this.openedAt + this.commandListGraceMs - this.now();
    if (this.agentCommandsReported || remaining <= 0) return;
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.agentCommandWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, remaining);
      this.agentCommandWaiters.add(wake);
    });
  }

  private runCompaction(assertCurrent?: () => void, reading?: ManualCompactReading): Promise<ManualCompactResult> {
    const savedTokensBefore = typeof reading?.contextTokens === 'number' && Number.isFinite(reading.contextTokens)
      && reading.contextTokens > 0 ? Math.floor(reading.contextTokens) : undefined;
    const savedContextWindow = typeof reading?.contextWindow === 'number' && Number.isFinite(reading.contextWindow)
      && reading.contextWindow > 0 ? Math.floor(reading.contextWindow) : undefined;
    const tokensBefore = this.usage.contextTokens > 0 ? this.usage.contextTokens : savedTokensBefore;
    const contextWindow = this.usage.contextWindow > 0 ? this.usage.contextWindow : savedContextWindow;
    if (!assertCurrent) this.emit(this.translator.flushPending());
    return new Promise<ManualCompactResult>((resolve, reject) => {
      const turn: ActiveTurn = {
        token: this.turnSeq + 1,
        usageReceipts: [],
        allPromptsReportedThought: true,
        permissionTurnId: null,
        contextSelection: this.reportedSelection,
        settled: false,
        gate: null,
        compaction: {
          tokensBefore,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          timedOut: false,
          resolve,
          reject,
          timer: setTimeout(() => {
            if (this.turn !== turn || turn.settled) return;
            turn.compaction!.timedOut = true;
            this.logger?.warn('acp: compaction did not finish in time; cancelling it', { timeoutMs: this.compactTimeoutMs });
            this.cancelActiveTurn(turn);
          }, this.compactTimeoutMs),
        },
      };
      turn.compaction!.timer.unref?.();
      const usageModel = this.model;
      const choices = findModelOption(this.configOptions)?.options.filter(choice => choice.value === usageModel);
      const usagePrice = choices?.length === 1 ? choices[0]?.referencePrice : undefined;
      try {
        assertCurrent?.();
      } catch (error) {
        clearTimeout(turn.compaction!.timer);
        throw error;
      }
      this.clearBackgroundSegmentClose();
      this.clearInTurnTextIdleClose();
      this.clearOpenToolCap();
      this.autoCompactBaseline = 0;
      this.latestCompactedContext = 0;
      this.turnSeq = turn.token;
      this.turn = turn;
      this.backgroundPermission = null;
      this.resetTurnChangeCaptureState();
      if (!assertCurrent) this.pushCompactionEvent(this.compactionStatus(true, turn.compaction));
      const params: AcpRecord = {
        sessionId: this.id,
        prompt: [{ type: 'text', text: `/${ACP_COMPACT_COMMAND}` }],
      };
      addByokModelEffortMeta(params, this.byokModelEffort);
      const delivery = this.connection.request('session/prompt', params, { timeoutMs: null });
      if (assertCurrent) {
        this.emit(this.translator.flushPending());
        this.pushCompactionEvent(this.compactionStatus(true, turn.compaction));
      }
      delivery.then(
        (result) => {
          if (this.turn !== turn) return;
          const usage = normalizeTurnUsage(result);
          if (usage) {
            turn.usageReceipts.push({ usage, usageModel, ...(usagePrice && { usagePrice }) });
            turn.usage = usage;
          }
          this.finishTurn(turn.token, { stopReason: normalizeStopReason(result) });
        },
        (error: unknown) => this.finishTurn(turn.token, this.errorOutcome(error)),
      );
    });
  }

  private settleCompaction(
    compaction: AcpCompaction,
    outcome: AcpTurnOutcome,
    receipt?: AcpPromptUsageReceipt & { usageParts?: AcpPromptUsageReceipt[] },
  ): void {
    clearTimeout(compaction.timer);
    if (receipt) {
      this.pushCompactionEvent({
        type: 'account_usage',
        turnScope: 'background',
        data: {
          type: 'acp/compact_usage',
          ...receipt,
        },
      });
    }
    if ('error' in outcome || outcome.stopReason !== 'end_turn') {
      this.pushCompactionEvent(this.compactionStatus(false));
      compaction.reject(new Error(compaction.timedOut
        ? 'The plugin engine did not finish compacting in time.'
        : 'error' in outcome
          ? outcome.error
          : outcome.stopReason === 'cancelled'
            ? 'Compaction was cancelled.'
            : `The plugin engine stopped compacting (${outcome.stopReason}).`));
      return;
    }
    const { tokensBefore, reportedUsed } = compaction;
    const tokensAfter = tokensBefore !== undefined && reportedUsed !== undefined && reportedUsed < tokensBefore
      ? reportedUsed
      : undefined;
    const contextWindow = this.usage.contextWindow > 0 ? this.usage.contextWindow : compaction.contextWindow;
    if (tokensAfter !== undefined) {
      this.usage = {
        ...this.usage,
        contextTokens: tokensAfter,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
      this.latestCompactedContext = tokensAfter;
    }
    this.markCompacted(tokensAfter ?? 0, contextWindow);
    this.pushCompactionEvent({
      type: 'compact_boundary',
      turnScope: 'background',
      data: {
        boundaryId: `acp-compact:${randomUUID()}`,
        trigger: 'manual',
        ...(tokensBefore !== undefined ? { preTokens: tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { postTokens: tokensAfter } : {}),
      },
    });
    this.pushCompactionEvent(this.compactionStatus(false, compaction));
    compaction.resolve({
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { estimatedTokensAfter: tokensAfter } : {}),
    });
  }

  private compactionStatus(running: boolean, compaction?: AcpCompaction): AgentEvent {
    const contextTokens = this.usage.contextTokens > 0 ? this.usage.contextTokens : compaction?.tokensBefore;
    const contextWindow = this.usage.contextWindow > 0 ? this.usage.contextWindow : compaction?.contextWindow ?? 0;
    return {
      type: 'status',
      turnScope: 'background',
      data: {
        status: running ? COMPACTING_STATUS : 'Done',
        isRunning: running,
        ...(running ? { manualCompact: true } : {}),
        ...(contextWindow > 0 && contextTokens !== undefined && contextTokens > 0 ? { contextTokens, contextWindow } : {}),
      },
    };
  }

  private pushCompactionEvent(event: AgentEvent): void {
    if (!this.ended) this.queue.push(event);
  }

  private rememberNonPlanMode(): void {
    const option = findModeOption(this.configOptions);
    if (!option || typeof option.currentValue !== 'string') return;
    const planEntry = mapModeValues(option).find((entry) => entry.mode === 'plan');
    if (planEntry && option.currentValue === planEntry.value) return;
    this.lastNonPlanModeValue = option.currentValue;
  }

  private async applyAgentMode(
    mode: PermissionMode,
    options: { suppressInvalidation?: boolean } = {},
  ): Promise<void> {
    const option = findModeOption(this.configOptions);
    const mappedModes = mapModeValues(option);
    const mapped = mappedModes.find((entry) => entry.mode === mode)
      ?? (mode === 'ask' ? mappedModes.find((entry) => entry.mode === 'default') : undefined)
      ?? (mode === 'default' ? mappedModes.find((entry) => entry.mode === 'ask') : undefined)
      ?? (mode === 'auto'
        ? mappedModes.find((entry) => entry.mode === 'default') ?? mappedModes.find((entry) => entry.mode === 'ask')
        : undefined);
    if (!option || !mapped || option.currentValue === mapped.value) return;
    const planModeChanging = (this.getPlanMode() === true) !== (mapped.mode === 'plan');
    if (mode === 'plan') this.rememberNonPlanMode();
    if (!options.suppressInvalidation && planModeChanging) {
      this.invalidateSessionPermissions('plan_mode_changed', mapped.mode === 'plan');
    }
    this.pendingModeTransitions += 1;
    try {
      await this.setConfigValue(option.id, mapped.value, true);
    } finally {
      this.pendingModeTransitions -= 1;
    }
    if (mode !== 'plan') this.rememberNonPlanMode();
  }

  async applyInitialSelection(
    model: string | undefined,
    effort: Effort | undefined,
    permissionMode?: PermissionMode,
    planMode?: boolean,
    fastMode?: FastMode,
  ): Promise<void> {
    this.applyingInitialSelection = true;
    try {
      const requestedModel = model?.trim();
      let keptEngineModel = false;
      if (requestedModel && requestedModel !== this.model) {
        try {
          await this.setModel(requestedModel);
        } catch (error) {
          const mapped = authAware(error, this.initializeResult, this.logger);
          if (mapped instanceof AcpAuthRequiredError || mapped instanceof AcpAccountError
            || mapped instanceof AcpNetworkError || error instanceof AcpConnectionClosedError) {
            throw mapped;
          }
          const modelOption = findModelOption(this.configOptions);
          if (
            requestedModel !== 'default' &&
            (this.requireSelectedModel || (this.resumeOutcome === 'new' && !this.model)) &&
            (!modelOption || modelOption.options.length === 0)
          ) {
            throw new AcpModelCatalogUnavailableError(requestedModel, error);
          }
          if (this.requireSelectedModel) {
            if (requestedModel !== 'default' && error instanceof AcpModelNotOfferedError && error.hasAlternatives) {
              throw new Error(ACP_MODEL_NOT_OFFERED_MESSAGE, { cause: error });
            }
            throw error;
          }
          keptEngineModel = true;
          this.logger?.warn('acp: stored model not applied; keeping the agent default', { error: String(error) });
        }
      }
      if (effort && effort !== this.getEffort()) {
        try {
          await this.setEffort(effort);
        } catch (error) {
          this.logger?.debug('acp: stored effort not applied', { error: String(error) });
        }
      }
      const speedOffered = fastMode !== undefined
        && offeredSpeeds(findSpeedOption(this.configOptions)).includes(modelSpeedOf(fastMode));
      if (fastMode !== undefined && (speedOffered || (fastMode && !keptEngineModel))) {
        try {
          await this.setFastMode(fastMode);
        } catch (error) {
          if (error instanceof AcpSpeedUnavailableError && error.why === 'not-offered') error.startCapabilities = this.capabilities;
          throw error;
        }
      }
      if (permissionMode === 'auto') {
        await this.setPermissionMode(permissionMode);
      } else if (permissionMode) {
        try {
          await this.applyAgentMode(permissionMode, { suppressInvalidation: true });
        } catch (error) {
          this.logger?.debug('acp: stored mode not applied', { error: String(error) });
        }
      }
      if (planMode && this.getPlanMode() === false) {
        try {
          await this.setPlanMode(true);
        } catch (error) {
          this.logger?.debug('acp: stored plan mode not applied', { error: String(error) });
        }
      }
    } finally {
      this.applyingInitialSelection = false;
    }
  }

  handleNotification(method: string, params: AcpRecord, replay = false): void {
    if (method === ACP_REQUEST_RUNTIME_REFRESH_METHOD) {
      if (params.sessionId === this.id) this.requestRuntimeRefresh();
      return;
    }
    if (method !== 'session/update') return;
    const update = asRecord(params.update);
    const isToolCall = update.sessionUpdate === 'tool_call';
    const isToolUpdate = isToolCall || update.sessionUpdate === 'tool_call_update';
    const updatedToolCallId = isToolUpdate ? asNonEmptyString(update.toolCallId) : undefined;
    if (this.hostToolsOnly) {
      if (this.closing || this.ended) return;
      if (update.sessionUpdate === 'subagent_update') {
        if (!replay) this.stopForHostToolsOnlyViolation();
        return;
      }
      if (isToolUpdate) {
        if (!isToolCall && params.sessionId === this.id && !('name' in update)
          && updatedToolCallId && this.translator.isSettledToolCall(updatedToolCallId)) return;
        if (!replay && (params.sessionId !== this.id || !this.isApplicationToolCall(update, update.sessionUpdate === 'tool_call_update'))) {
          this.stopForHostToolsOnlyViolation();
        }
        if (replay || this.closing || params.sessionId !== this.id) return;
      }
    }
    if (typeof params.sessionId !== 'string') return;
    if (replay && update.sessionUpdate === 'subagent_update') {
      this.subagents.announce(this.id, params.sessionId, update, true);
      return;
    }
    if (this.subagents.handle(this.id, params.sessionId, update) || params.sessionId !== this.id) return;
    if (!replay && !isToolCall && updatedToolCallId && this.cancelledToolCallIds.has(updatedToolCallId)) return;
    switch (update.sessionUpdate) {
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) this.replaceConfigOptions(update.configOptions, replay ? 'silent' : 'notify');
        return;
      case 'usage_update':
        this.applyUsage(update, replay);
        return;
      case 'session_info_update': {
        const title = asNonEmptyString(update.title);
        if (title) this.title = title;
        return;
      }
      case 'current_mode_update': {
        const modeId = asNonEmptyString(update.currentModeId);
        if (modeId) this.applyCurrentModeUpdate(modeId, replay);
        return;
      }
      case 'available_commands_update': {
        const names = normalizeAvailableCommandNames(update.availableCommands).map((name) => name.toLowerCase());
        for (const name of names) this.commandNames.add(name);
        if (Array.isArray(update.availableCommands)) this.applyAgentCommands(names);
        return;
      }
      case 'context_compacted':
        if (!this.turn?.compaction) {
          this.markCompacted(0);
          if (!this.reviewMode && !this.ended) this.trackAgentContext(0, true, replay);
        }
        return;
      default: {
        if (STATE_UPDATES.has(update.sessionUpdate)) return;
        if (this.translator.shouldIgnoreToolUpdate(update)) return;
        if (this.turn?.compaction) {
          this.logger?.debug('acp: dropped output of the compaction turn', { update: String(update.sessionUpdate) });
          return;
        }
        const wasTrackedToolBeforeUpdate = Boolean(
          updatedToolCallId && this.translator.getToolCall(updatedToolCallId),
        );
        if (!replay && isToolCall && updatedToolCallId) {
          this.registerToolCall(updatedToolCallId);
        }
        if (update.sessionUpdate === 'agent_message_chunk' && !replay) {
          this.visibleMessageBytes += conversationUpdateBytes(update);
        }
        const translatedEvents = this.translator.handleUpdate(update, !!this.turn && !replay);
        this.emit(translatedEvents, { toolUpdate: updatedToolCallId !== undefined, replay });
        if (this.turn) {
          let awaitingStatusChanged = false;
          if (this.turn.awaitingOpenTools) {
            if (isToolUpdate && wasTrackedToolBeforeUpdate) {
              awaitingStatusChanged = this.refreshAwaitingOpenTools(this.turn);
            } else if (translatedEvents.length > 0) {
              awaitingStatusChanged = this.clearAwaitingOpenTools(this.turn);
            }
          }
          if (update.sessionUpdate === 'user_message_chunk') {
            this.armUserMessageFlush();
          } else if (update.sessionUpdate === 'agent_message_chunk') {
            const block = asRecord(update.content);
            if (!replay && block.type === 'text' && typeof block.text === 'string' && block.text.trim()
              && translatedEvents.some(event => event.type === 'text')) {
              delete this.turn.pendingAutoDenial;
            }
            if (translatedEvents.length > 0) {
              this.armInTurnTextIdleClose(this.turn);
            }
          } else if (isToolUpdate && wasTrackedToolBeforeUpdate) {
            if (this.translator.openTools().length === 0) {
              this.clearInTurnTextIdleClose();
            }
          } else if (translatedEvents.length > 0) {
            this.clearInTurnTextIdleClose();
          }
          if (this.observeTurnSpeedUpdate(update) || awaitingStatusChanged) {
            this.emitRunningStatus();
          }
          if (
            this.turnChangeCapture
            && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
          ) {
            const toolCallId = asNonEmptyString(update.toolCallId);
            const merged = toolCallId ? this.translator.getToolCall(toolCallId) : undefined;
            if (merged) this.captureFromToolCallUpdate(merged);
          }
          return;
        }
        this.lastBackgroundAt = this.now();
        this.armOpenToolCap();
        this.armBackgroundSegmentClose();
      }
    }
  }

  private registerToolCall(toolCallId: string): void {
    this.cancelledToolCallIds.delete(toolCallId);
    const turn = this.turn;
    if (turn && !turn.carriedToolCallIds?.has(toolCallId)) {
      (turn.startedToolCallIds ??= new Set()).add(toolCallId);
    }
  }

  private armBackgroundSegmentClose(): void {
    this.clearBackgroundSegmentClose();
    this.backgroundSegmentTimer = setTimeout(() => {
      this.backgroundSegmentTimer = null;
      if (!this.ended && !this.turn) this.emit(this.translator.flushPending());
    }, ACP_BACKGROUND_SEGMENT_IDLE_MS);
    this.backgroundSegmentTimer.unref?.();
  }

  private clearBackgroundSegmentClose(): void {
    if (!this.backgroundSegmentTimer) return;
    clearTimeout(this.backgroundSegmentTimer);
    this.backgroundSegmentTimer = null;
  }

  private clearUserMessageFlush(): void {
    if (this.userMessageTimer) clearTimeout(this.userMessageTimer);
    this.userMessageTimer = null;
  }

  private armUserMessageFlush(): void {
    this.clearUserMessageFlush();
    this.userMessageTimer = setTimeout(() => {
      this.userMessageTimer = null;
      if (!this.ended) this.emit(this.translator.flushPendingUserMessage());
    }, ACP_BACKGROUND_SEGMENT_IDLE_MS);
    this.userMessageTimer.unref?.();
  }

  private armInTurnTextIdleClose(turn: ActiveTurn): void {
    this.clearInTurnTextIdleClose();
    this.inTurnTextIdleTimer = setTimeout(() => {
      this.inTurnTextIdleTimer = null;
      if (!this.ended && this.turn === turn && !turn.settled && !turn.compaction) {
        this.emit(this.translator.flushPendingText());
        const waitingStatus = this.waitingToolStatus(turn);
        if (waitingStatus) {
          turn.awaitingOpenTools = true;
          turn.awaitingOpenToolsStatus = waitingStatus;
          this.emitRunningStatus();
        }
      }
    }, ACP_IN_TURN_TEXT_IDLE_MS);
    this.inTurnTextIdleTimer.unref?.();
  }

  private clearInTurnTextIdleClose(): void {
    if (!this.inTurnTextIdleTimer) return;
    clearTimeout(this.inTurnTextIdleTimer);
    this.inTurnTextIdleTimer = null;
  }

  private waitingToolStatus(turn: ActiveTurn): string | null {
    return formatAcpAwaitingOpenToolsStatus(
      this.translator.openTools().filter((tool) => !turn.inheritedToolIds?.has(tool.toolCallId)),
    );
  }

  private publishBackgroundWaitingTools(clearForegroundWait = false): void {
    const status = formatAcpAwaitingOpenToolsStatus(
      this.translator.openTools().filter((tool) => !isLongRunningPluginEngineTool(tool.rawInput)),
    );
    if (status === this.backgroundWaitingToolStatus && !clearForegroundWait) return;
    this.backgroundWaitingToolStatus = status;
    this.queue.push({
      type: 'status',
      turnScope: 'background',
      data: { status: status ?? 'Done', isRunning: false },
    });
  }

  private clearAwaitingOpenTools(turn: ActiveTurn | null = this.turn): boolean {
    if (!turn?.awaitingOpenTools) return false;
    turn.awaitingOpenTools = false;
    delete turn.awaitingOpenToolsStatus;
    return true;
  }

  private refreshAwaitingOpenTools(turn: ActiveTurn | null = this.turn): boolean {
    if (!turn?.awaitingOpenTools) return false;
    const nextWaiting = this.waitingToolStatus(turn);
    if (!nextWaiting) {
      turn.awaitingOpenTools = false;
      delete turn.awaitingOpenToolsStatus;
      return true;
    }
    if (nextWaiting !== turn.awaitingOpenToolsStatus) {
      turn.awaitingOpenToolsStatus = nextWaiting;
      return true;
    }
    return false;
  }

  async handleRequest(method: string, params: AcpRecord, signal: AbortSignal, afterReply: (callback: () => void) => void): Promise<unknown> {
    if (method === 'session/request_permission' && (params.sessionId === this.id || this.subagents.get(params.sessionId))) {
      if (this.hostToolsOnly && (this.closing || !this.isApplicationToolCall(params.toolCall, true))) {
        return { outcome: selected(firstOfKind(normalizePermissionOptions(params.options), ['reject_once'])) };
      }
      this.waitForInteractionReply(afterReply);
      return { outcome: await this.decidePermission(params, signal) };
    }
    if (!this.hostToolsOnly && method === ACP_ELICITATION_CREATE_METHOD
      && (params.sessionId === undefined || params.sessionId === this.id || this.subagents.get(params.sessionId))) {
      this.waitForInteractionReply(afterReply);
      return this.handleElicitation(params, signal);
    }
    throw methodNotFound(method);
  }

  private waitForInteractionReply(afterReply: (callback: () => void) => void): void {
    this.waitingForInteractionAnswer += 1;
    afterReply(() => {
      this.waitingForInteractionAnswer -= 1;
      if (this.pendingPrompts.length > 0) this.pump();
    });
  }

  private isApplicationToolCall(value: unknown, allowKnownId: boolean): boolean {
    const fields = normalizeToolCallFields(value);
    if (!fields) return false;
    const name = fields.name ?? (allowKnownId && !('name' in asRecord(value))
      ? this.translator.getToolCall(fields.toolCallId)?.name : undefined);
    return !!name?.startsWith('mcp:') && resolveAcpMcpApprovalTarget({ name }, this.acceptedMcpServers) !== null;
  }

  private stopForHostToolsOnlyViolation(): void {
    const error = '[ACP_HOST_TOOLS_ONLY_VIOLATION] The plugin engine reported a tool outside the application MCP server.';
    this.retireEndpoint();
    if (this.turn) this.finishTurn(this.turn.token, { error, reason: 'acp-host-tools-only-violation' });
    else this.emitDiagnosticNotice(error);
  }

  private discardPendingPrompts(): void {
    for (const prompt of this.pendingPrompts.splice(0)) {
      prompt.admission?.reject(new TurnDispatchRejectedError('Queued image message was not sent.'));
    }
  }

  private checkImagePromptSize(method: string, params: AcpRecord): void {
    if (this.imagePromptByteLimit !== undefined && this.connection.nextRequestBytes(method, params) > this.imagePromptByteLimit) {
      throw oversizedImagePrompt();
    }
  }

  private snapshotFootprintBlocks(blocks: AcpStartupFootprintBlocks | undefined) {
    if (!blocks) return undefined;
    return {
      blocks: {
        memoryRules: blocks.memoryRules,
        memoryIndex: blocks.memoryIndex,
        ghostRoster: blocks.ghostRoster,
        skills: blocks.skills,
        schedulerHint: blocks.schedulerHint,
        ...(blocks.userPrompt !== undefined ? { userPrompt: blocks.userPrompt } : {}),
      },
      blockBytes: { builtinDevSkills: blocks.builtinDevSkillsBytes ?? 0 },
    };
  }

  private logSnapshotStartupFootprint(dynamicBriefingBytes = 0): void {
    const snapshot = this.pendingSnapshotFootprint;
    if (!snapshot) return;
    this.pendingSnapshotFootprint = undefined;
    const breakdown = this.snapshotFootprintBlocks(snapshot.blocks);
    this.logger?.info('session startup context footprint', {
      ...buildStartupContextFootprint({
        engine: 'acp',
        sessionMode: deriveContextSessionMode({ reviewMode: this.reviewMode }),
        systemBlocks: {},
        mcpServerNames: this.acceptedMcpServers,
        contextSnapshot: {
          version: 1,
          negotiated: true,
          source: 'snapshot',
          totalBytes: snapshot.bytes,
          ...(breakdown ?? {}),
        },
      }),
      systemTotalBytes: snapshot.bytes + dynamicBriefingBytes,
      systemBlocks: { contextSnapshot: snapshot.bytes, ...(dynamicBriefingBytes ? { dynamicBriefing: dynamicBriefingBytes } : {}) },
    });
  }

  private pump(refreshAttempted = false): void {
    if (this.turn || this.ended || this.closing || this.waitingForInteractionAnswer > 0) return;
    if (this.pumpRefreshWaiting) return;
    const queued = this.pendingPrompts[0];
    const queuedText = queued?.blocks.find((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')?.text ?? '';
    if (!refreshAttempted && queued && !isLeadingSlashCommand(queuedText)
      && this.durableBriefingRefreshPending && !this.pendingDurableBriefingRefresh
      && !this.durableBriefingRefreshResolvedEmpty && this.refreshDurableBriefing) {
      const generation = this.stopGeneration;
      this.pumpRefreshWaiting = true;
      void this.prefetchDurableBriefingRefresh().then(() => {
        this.pumpRefreshWaiting = false;
        if (!this.ended && !this.closing && generation === this.stopGeneration) this.pump(true);
      });
      return;
    }
    let next: QueuedPrompt | undefined;
    while ((next = this.pendingPrompts.shift())) {
      if (next.admission && next.sendOpts?.signal?.aborted) {
        next.admission.reject(new TurnDispatchRejectedError('ACP prompt cancelled before dispatch.'));
        continue;
      }
      try {
        this.assertOrcaTools();
        break;
      } catch (err) {
        if (next.admission) {
          next.admission.reject(err instanceof Error ? err : new Error(String(err)));
          continue;
        }
        this.queue.push({ type: 'error', data: {
          message: (err instanceof Error ? err.message : String(err)) + (err instanceof AcpRequiredMcpUnavailableError ? ' The message was not sent.' : ''),
          isTerminal: true,
          reason: 'acp-prompt-not-sent',
        } });
      }
    }
    if (!next) return;
    const turn: ActiveTurn = {
      token: ++this.turnSeq,
      usageReceipts: [],
      allPromptsReportedThought: true,
      permissionTurnId: this.initializeResult.permissionGate ? randomUUID() : null,
      contextSelection: this.reportedSelection,
      settled: false,
      gate: next.gate,
    };
    const messageBlockCount = next.blocks.length;
    let directoryBytes = 0;
    let dynamicBriefingBytes = 0;
    const firstText = next.blocks.find((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')?.text ?? '';
    const ordinary = !isLeadingSlashCommand(firstText);
    const roleBriefing = ordinary ? this.readRoleBriefing?.() : undefined;
    const discovery = ordinary ? this.readOrcaDiscoveryBriefing?.() : undefined;
    const consumedInitialBriefing = ordinary && Boolean(this.pendingBriefing);
    const refreshText = ordinary && this.durableBriefingRefreshPending ? this.pendingDurableBriefingRefresh : null;
    const baseBriefing = ordinary ? refreshText ?? this.pendingBriefing : null;
    const baseBriefingBytes = Buffer.byteLength(baseBriefing ?? '', 'utf8');
    const briefingContext = refreshText ? this.refreshBriefingContextBytes
      : consumedInitialBriefing ? this.initialBriefingContextBytes : undefined;
    const consumedDurableRefresh = ordinary && this.durableBriefingRefreshPending
      && (Boolean(refreshText) || this.durableBriefingRefreshResolvedEmpty);
    const deliveredRoleText = [this.pendingLegacyRoleBriefing, roleBriefing?.text]
      .filter((part): part is string => Boolean(part?.trim()))
      .map((part) => part.trim())
      .join('\n\n');
    let hasDynamicBriefing = false;
    if (ordinary) {
      const discoveryText = roleBriefing || this.pendingLegacyRoleBriefing || this.getOrcaRole?.() ? undefined : discovery?.text;
      const currentRoleText = this.lastDeliveredRoleBriefing ?? this.getPersistentRoleBriefing?.();
      const restoredRoleText = this.compactionDynamicBriefingPending
        && !deliveredRoleText
        && (this.getOrcaRole?.() || this.isOrcaWorker?.())
        && currentRoleText
        && !baseBriefing?.includes(currentRoleText)
        ? currentRoleText
        : undefined;
      const hostParts = [
        baseBriefing,
        this.compactionDynamicBriefingPending && !consumedInitialBriefing ? this.compactionDynamicBriefing : undefined,
        discoveryText, this.pendingLegacyRoleBriefing, roleBriefing?.text, restoredRoleText,
      ];
      let directoryGrantsText = '';
      if (!this.reviewMode) {
        const grantOptions = { bypassPermissions: this.permissionMode === 'bypassPermissions' };
        if (this.initialDirectoryBriefingPending) {
          directoryGrantsText = formatPluginEngineDirectoryGrants(this.extraDirs, this.writableDirs, this.libraryRoot, grantOptions);
        } else if (this.directoryGrantsDirty || this.compactionDynamicBriefingPending) {
          directoryGrantsText = formatPluginEngineDirectoryGrantsUpdate(this.extraDirs, this.writableDirs, this.libraryRoot, grantOptions);
        }
        if (directoryGrantsText) hostParts.push(directoryGrantsText);
      }
      const briefing = hostParts.filter((part) => part?.trim()).join('\n\n');
      if (ordinary && this.pendingLegacyFootprint && !this.hasContextSnapshot) {
        this.pendingLegacyFootprint = false;
        const fallbackReason: ContextSnapshotFallbackReason = this.snapshotNegotiation === 'accepted'
          ? 'unavailable'
          : this.snapshotNegotiation;
        const briefingBlocks = refreshText
          ? this.pendingDurableBriefingRefreshBlocks ?? this.pendingBriefingBlocks
          : this.pendingBriefingBlocks;
        const footprintBlocks = briefingBlocks || this.sentPersonalSystemPrompt
          ? {
              ...(briefingBlocks ?? {}),
              ...(this.sentPersonalSystemPrompt ? { userPrompt: this.sentPersonalSystemPrompt } : {}),
            }
          : undefined;
        const breakdown = this.snapshotFootprintBlocks(footprintBlocks);
        this.logger?.info('session startup context footprint', {
          ...buildStartupContextFootprint({
            engine: 'acp',
            sessionMode: deriveContextSessionMode({ reviewMode: this.reviewMode }),
            systemBlocks: {
              briefing: baseBriefing,
              directories: directoryGrantsText,
              discovery: discoveryText,
              legacyRole: this.pendingLegacyRoleBriefing,
              role: roleBriefing?.text ?? restoredRoleText,
            },
            mcpServerNames: this.acceptedMcpServers,
            contextSnapshot: {
              version: 1,
              negotiated: false,
              source: 'legacy-briefing',
              fallbackReason,
              ...(breakdown ?? {}),
            },
          }),
        });
      }
      if (briefing) {
        directoryBytes = Buffer.byteLength(directoryGrantsText, 'utf8');
        dynamicBriefingBytes = Buffer.byteLength(briefing, 'utf8') - directoryBytes - baseBriefingBytes;
        hasDynamicBriefing = true;
        next.blocks.unshift({ type: 'text', text: defusePluginEngineSlashMentions(briefing, this.commandNames) });
      }
    }
    const messageBlockEnd = next.blocks.length;
    const messageBlockStart = messageBlockEnd - messageBlockCount;
    if (!this.reviewMode && this.libraryRoot !== undefined) {
      const promptText = next.blocks
        .filter((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      const libCtx = libraryNativeReadContext(this.libraryRoot, this.extraDirs, promptText);
      if (libCtx) {
        next.blocks.push({ type: 'text', text: defusePluginEngineSlashMentions(libCtx, this.commandNames) });
      }
    }
    const fitted = fitAcpPromptBlocksToUtf8Budget(next.blocks);
    if (fitted.trimmed) {
      this.logger?.info('acp: trimmed handoff replay to fit prompt UTF-8 byte budget', {
        beforeBytes: fitted.beforeBytes,
        afterBytes: fitted.afterBytes,
      });
    }
    const params: AcpRecord = { sessionId: this.id, prompt: fitted.blocks };
    const promptCindyMeta = this.buildTurnCindyMeta(next.sendOpts);
    if (turn.permissionTurnId || promptCindyMeta) {
      params._meta = {
        ...(turn.permissionTurnId ? {
          permissionGate: {
            turnId: turn.permissionTurnId,
            ...(next.gate || this.reviewMode ? { scope: ACP_PERMISSION_GATE_SCOPE } : {}),
          },
        } : {}),
        ...(promptCindyMeta ? { cindy: promptCindyMeta } : {}),
      };
    }
    if (next.admission) {
      try {
        this.checkImagePromptSize('session/prompt', params);
      } catch (error) {
        next.admission.reject(error instanceof Error ? error : new Error(String(error)));
        this.pump();
        return;
      }
      next.admission.resolve();
    }
    this.emit(this.translator.flushPending());
    this.clearBackgroundSegmentClose();
    this.clearInTurnTextIdleClose();
    this.clearOpenToolCap();
    turn.inheritedToolIds = new Set(this.translator.openTools().map((tool) => tool.toolCallId));
    this.turn = turn;
    this.backgroundWaitingToolStatus = null;
    this.resetTurnChangeCaptureState();
    this.backgroundPermission = null;
    this.usage = { ...this.usage, tokenUsage: 0 };
    this.generationTiming.setModel(this.model);
    this.generationTiming.beginTurn(this.now());
    this.emitRunningStatus();
    const nextAuthority = this.autoReviewContextForPolicy(next.gate?.policy);
    this.setAutoReviewIntent(
      appendAutoReviewUserIntent(
        this.priorAutoReviewIntent(nextAuthority),
        next.userMessageContent,
        next.sendOpts,
      ),
      { authority: nextAuthority },
      isAutoReviewNewUserInput(next.sendOpts),
    );
    this.runPrompt(turn, params, true, () => {
      const options = next.sendOpts;
      try {
        this.onPromptSent?.(options?.origin?.kind, options?.[MAIN_OWNED_SEND_CONTEXT]?.origin.kind,
          options?.[AUTO_REVIEW_DELEGATED_CONTINUATION]);
      } catch { }
      this.visibleMessageBytes += promptTextBytes(
        fitted.blocks.slice(messageBlockStart, messageBlockEnd),
      );
      this.libraryNativeReadBytes = promptTextBytes(fitted.blocks.slice(messageBlockEnd));
      if (directoryBytes) this.hostContextBytes.set('directories', directoryBytes);
      if (baseBriefingBytes || consumedDurableRefresh) {
        this.baseBriefingContextBytes = briefingContext ?? { host: baseBriefingBytes };
      }
      if (dynamicBriefingBytes > 0) this.hostContextBytes.set('other', dynamicBriefingBytes);
      if (!ordinary) return;
      if (this.pendingSnapshotFootprint !== undefined) {
        const firstBlock = fitted.blocks[0];
        this.logSnapshotStartupFootprint(hasDynamicBriefing && firstBlock?.type === 'text'
          ? Buffer.byteLength(firstBlock.text, 'utf8')
          : 0);
      }
      this.pendingBriefing = null;
      if (consumedInitialBriefing) this.initialBriefingDelivered = true;
      const consumedDynamicRefresh = this.compactionDynamicBriefingPending;
      this.compactionDynamicBriefingPending = false;
      if (consumedDurableRefresh) {
        this.durableBriefingRefreshPending = null;
        this.durableBriefingRefreshResolvedEmpty = false;
        this.pendingDurableBriefingRefresh = null;
        this.pendingDurableBriefingRefreshBlocks = undefined;
        this.durableBriefingRefreshPromise = null;
        this.onRestoredLegacyBriefing?.();
      }
      if (consumedDurableRefresh || consumedDynamicRefresh) this.publishContextWatermark();
      this.readOrcaDiscoveryBriefing = undefined;
      if (deliveredRoleText) this.lastDeliveredRoleBriefing = deliveredRoleText;
      this.pendingLegacyRoleBriefing = undefined;
      this.initialDirectoryBriefingPending = false;
      this.directoryGrantsDirty = false;
      discovery?.onSent();
      roleBriefing?.onSent();
    });
  }

  private runPrompt(turn: ActiveTurn, params: AcpRecord, allowRecovery: boolean, onSent?: () => void): void {
    turn.contextSnapshot = undefined;
    delete turn.startedToolCallIds;
    this.translator.beginPrompt(this.providerId, Array.isArray(params.prompt) ? params.prompt : []);
    const openTools = this.translator.openTools();
    turn.carriedToolCallIds = openTools.length ? new Set(openTools.map(tool => tool.toolCallId)) : undefined;
    const usageModel = this.model;
    const choices = findModelOption(this.configOptions)?.options.filter(choice => choice.value === usageModel);
    const usagePrice = choices?.length === 1 ? choices[0]?.referencePrice : undefined;
    addByokModelEffortMeta(params, this.byokModelEffort);
    turn.promptResponse = this.connection.request('session/prompt', params, { timeoutMs: null, onSent });
    turn.promptResponse.then(
      (result) => {
        if (this.turn !== turn) return;
        const usage = normalizeTurnUsage(result);
        const thoughtTokens = normalizeTurnThoughtTokens(result);
        if (usage) {
          this.lastTurnUsage = usage;
          const prior = turn.usage;
          turn.usageReceipts.push({ usage, usageModel, ...(usagePrice && { usagePrice }) });
          turn.usage = prior ? {
            inputTokens: prior.inputTokens + usage.inputTokens,
            outputTokens: prior.outputTokens + usage.outputTokens,
            ...(prior.cacheUsageUnavailable || usage.cacheUsageUnavailable ? { cacheUsageUnavailable: true } : {}),
            cacheReadTokens: prior.cacheReadTokens + usage.cacheReadTokens,
            cacheCreationTokens: prior.cacheCreationTokens + usage.cacheCreationTokens,
          } : usage;
          if (thoughtTokens !== undefined) {
            if (prior === undefined) {
              turn.thoughtTokens = thoughtTokens;
              turn.allPromptsReportedThought = true;
            } else if (turn.allPromptsReportedThought) {
              turn.thoughtTokens = (turn.thoughtTokens ?? 0) + thoughtTokens;
            }
          } else {
            turn.allPromptsReportedThought = false;
            turn.thoughtTokens = undefined;
          }
        }
        const stopReason = normalizeStopReason(result);
        if (stopReason === 'cancelled' && cancellationRequested(turn) && turn.startedToolCallIds) {
          for (const { toolCallId } of this.translator.openTools()) {
            if (turn.startedToolCallIds.has(toolCallId)) {
              this.cancelledToolCallIds.add(toolCallId);
              this.translator.cancelMcpInvocation(toolCallId);
            }
          }
        }
        if (!cancellationRequested(turn) && this.recoverVerification && stopReason === 'end_turn' && this.translator.verificationWarning()) {
          if (allowRecovery) {
            this.generationTiming.observeIntermediatePromptUsage(
              turn.usage,
              turn.allPromptsReportedThought ? turn.thoughtTokens : undefined,
              this.now(),
            );
            void this.recoverPrompt(turn, params, this.recoverVerification);
          } else {
            this.finishTurn(turn.token, { error: 'Google account verification is still required.', reason: 'acp-auth-required' });
          }
          return;
        }
        if (!turn.cancelTimer && stopReason === 'end_turn' && this.translator.takeServiceUnavailableNotice()) {
          this.finishTurn(turn.token, { error: ACP_SOURCE_UNAVAILABLE_MESSAGE, reason: 'provider_auth_or_access' });
          return;
        }
        if (!turn.cancelTimer && stopReason === 'end_turn' && this.translator.licenseWarning()) {
          this.finishTurn(turn.token, { error: ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE, reason: 'acp-auth-required' });
          return;
        }
        const policyRefusal = stopReason === 'refusal' ? readAcpCindyRefusal(result) ?? undefined : undefined;
        const denialSummary = !cancellationRequested(turn) && !this.closing && (stopReason === 'end_turn' || stopReason === 'cancelled')
          ? turn.pendingAutoDenial : undefined;
        const contextSnapshot = asRecord(result).stopReason === 'end_turn' && !cancellationRequested(turn) && !this.closing
          && this.contextSelectionPending === 0 && turn.contextSelection === this.reportedSelection
          ? turn.contextSnapshot : undefined;
        this.finishTurn(turn.token, { stopReason, ...(policyRefusal ? { policyRefusal } : {}), denialSummary, contextSnapshot });
      },
      (error: unknown) => this.finishTurn(turn.token, this.errorOutcome(error)),
    );
  }

  private async recoverPrompt(turn: ActiveTurn, params: AcpRecord, recover: AcpVerificationRecovery): Promise<void> {
    const controller = new AbortController();
    turn.verification = controller;
    if (this.generationTiming.pauseInteraction('acp-verification', this.now())) {
      this.emitRunningStatus();
    }
    let outcome: Awaited<ReturnType<AcpVerificationRecovery>> = 'unavailable';
    try {
      const probe = () => this.connection.request('_cindy/checkAccountVerification', { sessionId: this.id },
        { timeoutMs: 15000, signal: controller.signal });
      outcome = await recover(probe, controller.signal).catch(() => 'unavailable');
    } finally {
      this.generationTiming.resumeInteraction('acp-verification', this.now());
    }
    if (this.turn !== turn || this.closing || controller.signal.aborted) return;
    delete turn.verification;
    if (outcome === 'ready') {
      try {
        this.assertOrcaTools();
      } catch (error) {
        this.finishTurn(turn.token, this.errorOutcome(error));
        return;
      }
      this.emit(this.translator.finishVerificationWarning());
      this.runPrompt(turn, { ...params, prompt: [{ type: 'text', text:
        'Account verification succeeded. Continue the interrupted task from the existing conversation. Inspect prior tool results before acting. Never repeat completed actions.' }] }, false);
    } else {
      this.finishTurn(turn.token, outcome === 'cancelled' ? { stopReason: 'cancelled' }
        : { error: ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE, reason: 'acp-auth-required' });
    }
  }

  private finishTurn(token: number, outcome: AcpTurnOutcome): void {
    const turn = this.turn;
    if (!turn || turn.token !== token || turn.settled) return;
    turn.settled = true;
    this.clearInTurnTextIdleClose();
    this.clearUserMessageFlush();
    turn.verification?.abort();
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
    this.cancelPermissions();
    if (this.pendingOpaqueTools.size > 0 && this.turnChangeCapture) {
      this.turnChangeCapture.noteOpaqueWrite({
        sessionId: this.captureSessionId,
        provider: 'acp',
        cwd: this.cwd,
      });
    }
    this.resetTurnChangeCaptureState();
    const finishNow = this.now();
    const { timing, publishFinalStatus } = this.generationTiming.finishTurn(
      turn.usage,
      turn.allPromptsReportedThought ? turn.thoughtTokens : undefined,
      finishNow,
    );
    this.turn = null;
    const [first] = turn.usageReceipts;
    const receipt = first && turn.usage ? {
      usage: turn.usage,
      usageModel: first.usageModel,
      ...(turn.usageReceipts.every(part => part.usageModel === first.usageModel && isDeepStrictEqual(part.usagePrice, first.usagePrice))
        ? first.usagePrice && { usagePrice: first.usagePrice }
        : {}),
      usageParts: turn.usageReceipts,
    } : undefined;
    if (turn.compaction) {
      this.backgroundPermission = null;
      this.settleCompaction(turn.compaction, outcome, receipt);
      this.pump();
      if (!this.turn) this.armOpenToolCap();
      return;
    }
    this.backgroundPermission = cancellationRequested(turn) || 'error' in outcome || outcome.stopReason === 'cancelled' || outcome.stopReason === 'refusal'
      ? null
      : { permissionTurnId: turn.permissionTurnId, gate: turn.gate };
    const snapshot = outcome.contextSnapshot;
    const correctLiveReading = snapshot && (snapshot.contextTokens !== this.usage.contextTokens
      || snapshot.contextWindow !== this.usage.contextWindow || snapshot.contextTokens === 0);
    if (snapshot) this.usage = { ...this.usage, ...snapshot };
    if (publishFinalStatus || correctLiveReading) {
      const finalStatus: AgentEvent = {
        type: 'status',
        data: { status: 'running', ...this.generationTiming.statusData(this.usage, finishNow), isRunning: true,
          ...(snapshot && { contextSnapshotAuthoritative: true }) },
      };
      this.autoReviewAgentText.observe(finalStatus);
      this.queue.push(finalStatus);
    }
    for (const event of this.translator.finish(outcome, receipt, timing)) {
      this.autoReviewAgentText.observe(event);
      this.queue.push(event);
    }
    this.pump();
    if (!this.turn) {
      this.publishBackgroundWaitingTools(turn.awaitingOpenTools);
      this.armOpenToolCap();
    }
  }

  private armOpenToolCap(): void {
    this.clearOpenToolCap();
    if (this.ended || this.turn || this.translator.openToolCount() === 0) return;
    this.openToolCapTimer = setTimeout(() => {
      this.openToolCapTimer = null;
      if (this.ended || this.turn || this.translator.openToolCount() === 0) return;
      this.logger?.warn('acp: agent sent nothing for open tool calls between turns; settling them', {
        open: this.translator.openToolCount(),
        quietMs: this.openToolQuietCapMs,
      });
      this.emit(this.translator.settleOpenTools('done'));
    }, this.openToolQuietCapMs);
    this.openToolCapTimer.unref?.();
  }

  private clearOpenToolCap(): void {
    if (!this.openToolCapTimer) return;
    clearTimeout(this.openToolCapTimer);
    this.openToolCapTimer = null;
  }

  private errorOutcome(error: unknown): AcpTurnOutcome {
    if (error instanceof AcpConnectionClosedError) {
      return this.connectionClosedOutcome(error.info);
    }
    const promptQuota429 = error instanceof AcpRpcError && error.method === 'session/prompt'
      && /^(?:Internal error:\s*)?(?:Quota exceeded:\s*429\b|provider\.quota\s+HTTP 429\b)/i.test(error.peerMessage ?? '');
    const classified: AcpCindyError | null = error instanceof AcpRpcError
      ? readAcpCindyError(error.data) ?? (promptQuota429 ? { kind: 'usage-limit' } : null)
      : null;
    if (classified?.kind === 'action-required' && error instanceof AcpRpcError && error.method === 'session/prompt') {
      logAcpActionRequired(this.logger, classified);
      return {
        error: classified.userMessage,
        reason: ACP_ACTION_REQUIRED_REASON,
        signals: acpCindyErrorSignals(classified),
      };
    }
    if (error instanceof AcpRpcError && (error.code === ACP_ERROR_AUTH_REQUIRED || classified?.kind === 'auth-required')) {
      logAcpSignInRequired(this.logger, error);
      return { error: 'The agent needs you to sign in again.', reason: 'acp-auth-required' };
    }
    if (classified?.kind === 'network-error') {
      const detail = error instanceof AcpRpcError ? error.peerMessage : undefined;
      return {
        error: formatAcpNetworkErrorMessage(classified, detail),
        reason: 'acp-request-failed',
      };
    }
    if (classified && classified.kind !== 'action-required') {
      const detail = error instanceof AcpRpcError ? error.peerMessage : undefined;
      return {
        error: detail || (classified.kind === 'usage-limit'
          ? 'The plugin engine account has reached its usage limit.'
          : 'The plugin engine service is currently overloaded.'),
        reason: classified.kind === 'usage-limit' ? 'acp-usage-limit' : 'acp-overloaded',
        signals: {
          ...acpCindyErrorSignals(classified),
          ...(classified.kind === 'usage-limit' && promptQuota429 ? { errorStatus: 429 } : {}),
          ...(classified.kind === 'usage-limit' && classified.model ? { model: classified.model } : {}),
          ...(classified.kind === 'usage-limit' && this.providerId ? { providerId: this.providerId } : {}),
        },
      };
    }
    if (error instanceof AcpRpcError && error.method === 'session/prompt' && error.peerMessage) {
      if (/\brequest inline media budget exceeded\b/i.test(error.peerMessage)) {
        return {
          error: error.message,
          reason: 'acp-request-failed',
          signals: { sdkError: 'invalid_request', usageLimit: false },
        };
      }
      if (isAcpUnreadableMediaRejectionMessage(error.peerMessage)) {
        return {
          error: error.message,
          reason: 'acp-request-failed',
          signals: { errorStatus: 400, usageLimit: false, unreadableMedia: true },
        };
      }
      const overflow = readAcpInputTokenOverflow(error.peerMessage);
      if (overflow) {
        return {
          error: error.message,
          reason: CONTEXT_OVERFLOW_REASON,
          signals: { usageLimit: false },
          contextSnapshot: overflow,
        };
      }
    }
    return { error: error instanceof Error ? error.message : String(error), reason: 'acp-request-failed' };
  }

  private emit(events: readonly AgentEvent[], { toolUpdate = false, replay = false } = {}): void {
    const background = this.turn === null;
    for (const event of events) {
      const outgoing = background ? { ...event, turnScope: 'background' as const } : event;
      this.autoReviewAgentText.observe(outgoing);
      this.queue.push(outgoing);
    }
    if (!background) return;
    if (!replay && (toolUpdate || events.some((event) => event.type === 'tool_use' || event.type === 'tool_result'))) {
      this.publishBackgroundWaitingTools();
    }
    if (events.length === 0) return;
    this.lastBackgroundAt = this.now();
    this.armOpenToolCap();
  }

  private currentRunningStatus(): string {
    if (this.turn?.awaitingOpenTools) {
      const waiting = this.waitingToolStatus(this.turn);
      if (waiting) {
        this.turn.awaitingOpenToolsStatus = waiting;
        return waiting;
      }
      this.turn.awaitingOpenTools = false;
      delete this.turn.awaitingOpenToolsStatus;
    }
    return 'running';
  }

  private emitRunningStatus(now = this.now()): void {
    this.emit([{
      type: 'status',
      data: { status: this.currentRunningStatus(), ...this.generationTiming.statusData(this.usage, now), isRunning: true },
    }]);
  }

  private observeTurnSpeedUpdate(update: AcpRecord): boolean {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const block = asRecord(update.content);
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return false;
        return this.generationTiming.observeChunk('visible', block.text, this.now());
      }
      case 'agent_thought_chunk': {
        const block = asRecord(update.content);
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return false;
        return this.generationTiming.observeChunk('thinking', block.text, this.now());
      }
      case 'tool_call':
      case 'tool_call_update': {
        const fields = normalizeToolCallFields(update);
        if (!fields) return false;
        return this.generationTiming.observeToolCall(fields.toolCallId, fields.status, this.now());
      }
      default:
        return false;
    }
  }

  private publishContextWatermark(): void {
    if (this.reviewMode || !this.onContextWatermarkChange) return;
    try {
      this.onContextWatermarkChange(this.id, {
        peakContextTokens: this.peakContextTokens,
        contextWindow: this.watermarkWindow,
        briefingRefreshPending: this.durableBriefingRefreshPending === 'compaction' || this.compactionDynamicBriefingPending,
      });
    } catch (error) {
      this.logger?.warn('acp: context watermark observer failed', { error: String(error) });
    }
  }

  private markCompacted(nextUsed: number, nextWindow?: number): void {
    this.peakContextTokens = nextUsed > 0 ? Math.floor(nextUsed) : 0;
    if (nextWindow !== undefined && nextWindow > 0) this.watermarkWindow = nextWindow;
    if (this.initialBriefingDelivered || this.hasContextSnapshot) this.scheduleCompactionBriefing();
    this.publishContextWatermark();
  }

  private scheduleCompactionBriefing(): void {
    if (this.reviewMode || (!this.hasContextSnapshot && !this.refreshDurableBriefing)) return;
    this.compactionDynamicBriefingPending = true;
    if (!this.refreshDurableBriefing) return;
    this.durableBriefingRefreshPending = 'compaction';
    this.durableBriefingRefreshResolvedEmpty = false;
    this.pendingDurableBriefingRefresh = null;
    this.pendingDurableBriefingRefreshBlocks = undefined;
    this.durableBriefingRefreshPromise = null;
    void this.prefetchDurableBriefingRefresh();
  }

  private trackAgentContext(used: number, compacted: boolean, replay: boolean): void {
    const reading = Math.floor(used);
    if (replay) {
      this.autoCompactBaseline = 0;
      this.latestCompactedContext = null;
      return;
    }
    const latest = this.latestCompactedContext;
    if (!compacted) {
      if (reading <= 0) return;
      this.autoCompactBaseline = reading;
      if (latest !== null) this.latestCompactedContext = latest > 0 && reading > latest ? null : reading;
      return;
    }
    const before = this.autoCompactBaseline;
    const dropped = reading > 0 && reading < before;
    if (latest === null && before > 0 && this.contextSelectionPending === 0 && !this.closing && !this.ended) {
      this.emitAutoCompactBoundary(
        reading === 0 || dropped ? before : undefined,
        dropped ? reading : undefined,
        !this.turn && dropped && Number.isSafeInteger(used) ? this.reportedContextWindow : undefined,
      );
    }
    this.latestCompactedContext = latest === null || latest === 0 ? Math.max(reading, 0)
      : reading > 0 ? Math.min(latest, reading) : latest;
    this.autoCompactBaseline = dropped ? reading : 0;
  }

  private emitAutoCompactBoundary(
    preTokens: number | undefined,
    postTokens: number | undefined,
    contextWindow: number | undefined,
  ): void {
    this.logger?.info('acp: the agent compacted its context; showing an automatic compaction divider', {
      sessionId: this.id,
      preTokens: preTokens ?? null,
      postTokens: postTokens ?? null,
      inTurn: this.turn !== null,
    });
    this.emit(this.translator.flushPending());
    this.queue.push({
      type: 'compact_boundary',
      ...(this.turn ? {} : { turnScope: 'background' as const }),
      data: {
        boundaryId: `acp-compact:${randomUUID()}`,
        trigger: 'auto',
        ...(preTokens !== undefined ? { preTokens } : {}),
        ...(postTokens !== undefined ? { postTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      },
    });
  }

  private prefetchDurableBriefingRefresh(): Promise<void> {
    const reason = this.durableBriefingRefreshPending;
    if (!reason || !this.refreshDurableBriefing || this.reviewMode || this.ended) {
      return Promise.resolve();
    }
    if (this.durableBriefingRefreshPromise) return this.durableBriefingRefreshPromise;
    const promise = Promise.resolve()
      .then(() => this.refreshDurableBriefing!(this.acceptedMcpServers, reason))
      .then((result) => {
        if (this.durableBriefingRefreshPromise !== promise || !this.durableBriefingRefreshPending || this.ended) return;
        const text = typeof result === 'string' ? result : result.text;
        const skillNames = typeof result === 'string' ? [] : (result.skillCommandNames ?? []);
        for (const name of skillNames) {
          const trimmed = name.trim().replace(/^\/+/, '').toLowerCase();
          if (trimmed) this.commandNames.add(trimmed);
        }
        const trimmedText = text.trim();
        this.pendingDurableBriefingRefresh = trimmedText ? text : null;
        this.pendingDurableBriefingRefreshBlocks = typeof result === 'string' ? undefined : result.footprintBlocks;
        this.refreshBriefingContextBytes = typeof result === 'object' ? result.contextBytes : undefined;
        this.durableBriefingRefreshResolvedEmpty = !trimmedText;
      })
      .catch((error) => {
        this.logger?.warn('acp: durable briefing refresh failed (continuing without refresh)', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (this.durableBriefingRefreshPromise === promise) {
          this.durableBriefingRefreshPromise = null;
        }
      });
    this.durableBriefingRefreshPromise = promise;
    return promise;
  }

  private applyUsage(update: AcpRecord, replay = false): void {
    const now = this.now();
    const requestUsage = this.turn ? readAcpCindyRequestUsage(update) : null;
    const speedRefresh = requestUsage ? this.generationTiming.observeRequestUsage(requestUsage, now) : false;
    const used = typeof update.used === 'number' && update.used >= 0 ? update.used : null;
    const size = typeof update.size === 'number' && update.size >= 0 ? update.size : null;
    if (used === null || size === null) {
      if (speedRefresh && this.turn) this.emitRunningStatus(now);
      return;
    }
    const window = Number.isSafeInteger(size) && size > 0 ? size : undefined;
    const selectionStable = this.contextSelectionPending === 0
      && (!this.turn || this.turn.contextSelection === this.reportedSelection);
    if (selectionStable) {
      if (this.turn && !this.turn.compaction && !replay && window !== undefined && Number.isSafeInteger(used)) {
        this.turn.contextSnapshot = { contextTokens: used, contextWindow: window };
      }
      if (window !== undefined && this.observeContextWindow && !this.ended) {
        const modelId = this.model;
        if (modelId) {
          try {
            this.observeContextWindow(modelId, window);
          } catch (error) {
            this.logger?.error('acp: context window observer failed', { error: String(error) });
          }
        }
      }
      if (this.reportedContextWindow !== window) {
        this.reportedContextWindow = window;
        this.publishReportedModelDetails();
      }
      if (!this.reviewMode && !this.ended && !this.turn?.compaction) {
        const explicitCompacted = asRecord(asRecord(update._meta).cindy).compacted === true;
        if (explicitCompacted) {
          this.markCompacted(used, window);
          this.trackAgentContext(used, true, replay);
        } else if (used > 0) {
          const effectiveWindow = window ?? (this.watermarkWindow > 0 ? this.watermarkWindow : 0);
          const minPeak = effectiveWindow > 0
            ? Math.min(ACP_COMPACT_MIN_PEAK_TOKENS, Math.floor(effectiveWindow * ACP_COMPACT_PEAK_WINDOW_RATIO))
            : ACP_COMPACT_MIN_PEAK_TOKENS;
          if (
            this.initialBriefingDelivered
            && this.peakContextTokens >= minPeak
            && used <= this.peakContextTokens * ACP_COMPACT_DROP_RATIO
            && this.peakContextTokens - used >= ACP_COMPACT_MIN_DROP_TOKENS
          ) {
            this.logger?.info('acp: detected context compaction from usage drop; scheduling context refresh', {
              sessionId: this.id,
              previousPeak: this.peakContextTokens,
              nextUsed: used,
              contextWindow: effectiveWindow,
            });
            this.markCompacted(used, window);
            this.trackAgentContext(used, true, replay);
          } else {
            let changed = false;
            const flooredUsed = Math.floor(used);
            if (flooredUsed > this.peakContextTokens) {
              this.peakContextTokens = flooredUsed;
              changed = true;
            }
            if (window !== undefined && window !== this.watermarkWindow) {
              this.watermarkWindow = window;
              changed = true;
            }
            if (changed) this.publishContextWatermark();
            this.trackAgentContext(used, false, replay);
          }
        }
      }
    }
    const cost = asRecord(update.cost);
    const compaction = this.turn?.compaction;
    if (compaction) compaction.reportedUsed = used;
    this.usage = {
      ...this.usage,
      contextTokens: compaction ? this.usage.contextTokens : used,
      contextWindow: size,
      ...(cost.currency === 'USD' && typeof cost.amount === 'number' ? { costUsd: cost.amount } : {}),
    };
    if (this.turn && !this.turn.compaction) this.emitRunningStatus(now);
  }

  private isSessionAllowEligibleNow(): boolean {
    return !this.reviewMode
      && !this.hostToolsOnly
      && this.selectedPermissionMode !== 'auto'
      && this.getPlanMode() !== true
      && this.pendingModeTransitions === 0;
  }

  private invalidateSessionPermissions(
    reason: AcpSessionPermissionsInvalidationReason,
    planModeOverride?: boolean,
  ): void {
    this.sessionPermissionGeneration += 1;
    if (this.applyingInitialSelection || this.connection.closed) return;
    const planMode = planModeOverride !== undefined ? planModeOverride : this.getPlanMode();
    this.connection.notify(ACP_INVALIDATE_SESSION_PERMISSIONS_METHOD, {
      sessionId: this.id,
      reason,
      permissionMode: this.selectedPermissionMode,
      ...(planMode !== null ? { planMode } : {}),
      generation: this.sessionPermissionGeneration,
    });
  }

  private applyPermissionMode(mode: PermissionMode): void {
    const changed = mode !== this.selectedPermissionMode;
    this.selectedPermissionMode = mode;
    this.permissionMode = mode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
    if (changed) {
      this.invalidateReviewContext();
      this.autoReviewUnavailableNotice.reset();
      this.autoReviewConfirmUndeliveredNotice.reset();
    }
    if (!ACP_SUPPORTED_PERMISSION_MODES.has(mode)
      && mode !== 'auto'
      && !mapModeValues(findModeOption(this.configOptions)).some((entry) => entry.mode === mode)) {
      this.logger?.debug('acp: permission mode mapped to ask', { mode });
    }
  }

  private autoReviewContextForPolicy(
    policy: TurnPermissionPolicy | null | undefined,
  ): TurnPermissionPolicy['autoReviewContext'] {
    return policy?.autoReviewContext
      ?? (policy?.origin.kind === 'im'
        ? { requesterAuthority: 'unknown' as const, source: 'direct' as const }
        : undefined);
  }

  private priorAutoReviewIntent(
    nextAuthority: TurnPermissionPolicy['autoReviewContext'],
  ): AutoReviewUserIntent | undefined {
    if (!this.autoReviewIntentInitialized) return undefined;
    return sameAutoReviewAuthority(this.currentAutoReviewAuthority, nextAuthority)
      ? this.currentAutoReviewIntent
      : '';
  }

  private setAutoReviewIntent(
    content: AutoReviewUserIntent,
    source?: { authority: TurnPermissionPolicy['autoReviewContext'] | null },
    newUserInput = true,
  ): void {
    const nextAuthority = source ? source.authority : this.currentAutoReviewAuthority;
    this.autoReviewActionContext.advance(
      typeof content !== 'string'
      && sameAutoReviewAuthority(this.currentAutoReviewAuthority, nextAuthority),
      newUserInput,
    );
    if (newUserInput) this.autoReviewAgentText.beginUserInput();
    this.currentAutoReviewIntent = normalizeAutoReviewUserIntent(content);
    this.autoReviewIntentInitialized = true;
    this.currentAutoReviewAuthority = nextAuthority ? { ...nextAuthority } : nextAuthority;
    this.invalidateReviewContext();
    this.autoReviewUnavailableNotice.reset();
    this.autoReviewConfirmUndeliveredNotice.reset();
  }

  private autoReviewWorkspaceRoots(primaryRoot: string): string[] {
    return [...new Set([
      primaryRoot,
      ...this.extraDirs,
      ...this.writableDirs,
      ...(typeof this.libraryRoot === 'string' && this.libraryRoot.trim() ? [this.libraryRoot.trim()] : []),
    ])];
  }

  private autoReviewWritableRoots(primaryRoot: string): string[] {
    return [...new Set([primaryRoot, ...this.writableDirs])];
  }

  private classifyMcpToolApprovalPolicy(
    mcpTarget: ResolvedAcpMcpApprovalTarget | null,
    toolParams: unknown,
  ): 'auto-approve' | 'prompt' | 'prompt-each-time' | null {
    const classifier = this.getMcpToolApprovalPolicy;
    if (!classifier || !mcpTarget) return null;
    try {
      const policy = classifier({
        serverName: mcpTarget.serverName,
        toolName: mcpTarget.toolName,
        toolParams,
        ...(this.cindySessionId ? { sessionId: this.cindySessionId } : {}),
      });
      if (policy === 'auto-approve' || policy === 'prompt' || policy === 'prompt-each-time') {
        return policy;
      }
      this.logger?.error('acp: invalid MCP approval policy -> user confirmation', {
        serverName: mcpTarget.serverName,
        policy,
      });
    } catch (error) {
      this.logger?.error('acp: MCP approval policy threw -> user confirmation', {
        serverName: mcpTarget.serverName,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return 'prompt-each-time';
  }

  private invalidateReviewContext(): void {
    this.reviewContextGeneration += 1;
    this.autoReviewDecisionCache.clear();
  }

  private reviewAutoAction(
    action: ReviewableAction,
    opts?: {
      hostAutoApprove?: boolean;
      hostShortcutOnly?: boolean;
      confirmEachCall?: boolean;
      toolDescription?: string;
    },
  ): Promise<AutoReviewDecision> {
    if (this.ended || this.closing) {
      return Promise.resolve({ verdict: 'block', reason: 'ACP session is closed.' });
    }
    if (this.currentAutoReviewAuthority === null) {
      return Promise.resolve({
        verdict: 'block',
        reason: 'User request was not accepted; retry with the current request.',
      });
    }
    const hostAutoApprove = opts?.hostAutoApprove === true;
    const hostShortcutOnly = opts?.hostShortcutOnly === true;
    const directoryGeneration = this.directoryGeneration;
    const contextGeneration = this.reviewContextGeneration;
    const primaryRoot = this.deviceHostedWorkingDir ?? this.cwd;
    const agentContext = this.autoReviewAgentText.snapshot(opts?.toolDescription);
    const request: AutoReviewRequest = {
      ...(this.cindySessionId ? { sessionId: this.cindySessionId } : {}),
      agentKind: 'acp',
      ...(this.providerId !== undefined ? { providerId: this.providerId } : {}),
      model: this.model,
      userIntent: this.currentAutoReviewIntent,
      precedingBlockedActions: this.autoReviewActionContext.precedingBlockedActions,
      ...(agentContext ? { agentContext } : {}),
      ...(opts?.confirmEachCall ? { confirmEachCall: true as const } : {}),
      ...(this.currentAutoReviewAuthority ? { authorizationContext: this.currentAutoReviewAuthority } : {}),
      action,
      workspaceRoots: this.autoReviewWorkspaceRoots(primaryRoot),
      writableRoots: this.autoReviewWritableRoots(primaryRoot),
      platform: process.platform,
    };
    let cacheKey: string | undefined;
    let pending: Promise<AutoReviewDecision> | undefined;
    return withAutoReviewContext(request, this.reviewAutoPermissionActionDelegate, (prepared) => {
      if (this.ended || this.closing
        || request.userIntent !== this.currentAutoReviewIntent
        || request.authorizationContext !== (this.currentAutoReviewAuthority ?? undefined)
        || contextGeneration !== this.reviewContextGeneration) {
        return Promise.resolve({
          verdict: 'block',
          reason: directoryGeneration !== this.directoryGeneration
            ? DIRECTORY_REVIEW_EXPIRED.reason
            : 'User instructions changed; retry against the current request.',
          policyReason: true,
        });
      }
      if (directoryGeneration !== this.directoryGeneration) {
        return Promise.resolve(DIRECTORY_REVIEW_EXPIRED);
      }
      cacheKey = JSON.stringify([prepared, hostAutoApprove, hostShortcutOnly]);
      pending = this.autoReviewDecisionCache.get(cacheKey);
      if (!pending) {
        pending = resolveAutoReviewDecision(
          prepared,
          this.reviewAutoPermissionActionDelegate,
          hostAutoApprove,
          hostShortcutOnly,
        );
        this.autoReviewDecisionCache.set(cacheKey, pending);
      }
      return pending;
    }, (decision) => {
      if (!pending || !cacheKey) return decision;
      if (this.ended || this.closing
        || request.userIntent !== this.currentAutoReviewIntent
        || request.authorizationContext !== (this.currentAutoReviewAuthority ?? undefined)
        || contextGeneration !== this.reviewContextGeneration) {
        return {
          verdict: 'block',
          reason: directoryGeneration !== this.directoryGeneration
            ? DIRECTORY_REVIEW_EXPIRED.reason
            : 'User instructions changed; retry against the latest authorization.',
          policyReason: true,
        };
      }
      if (directoryGeneration !== this.directoryGeneration) {
        return decision.verdict === 'block' ? decision : DIRECTORY_REVIEW_EXPIRED;
      }
      if (this.autoReviewDecisionCache.get(cacheKey) !== pending) {
        return {
          verdict: 'block',
          reason: 'User instructions changed; retry against the latest authorization.',
          policyReason: true,
        };
      }
      this.autoReviewActionContext.record(action, decision);
      return decision;
    });
  }

  private emitDiagnosticNotice(message: string): void {
    if (this.ended) return;
    this.queue.push({ type: 'error', data: { message, isTerminal: false } });
  }

  private reportPermissionDenial(opts: {
    source: 'auto-review' | 'system' | 'user';
    cause: string;
    logLevel: 'info' | 'warn';
    noticeCode?: 'MCP_APPROVAL_AUTO_BLOCKED' | 'MCP_APPROVAL_CONFIRMATION_TIMEOUT' | 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE';
    policyCause?: string;
    gateScope?: {
      hasActiveTurn: boolean;
      hasBackgroundPermission: boolean;
      hasRequestTurnId: boolean;
    };
  }): void {
    const fields: Record<string, unknown> = {
      source: opts.source,
      cause: opts.cause,
      ...(opts.policyCause ? { causeDetail: opts.policyCause } : {}),
      ...opts.gateScope,
    };
    this.logger?.[opts.logLevel]('acp: permission denied', fields);
    if (!opts.noticeCode) return;
    if (opts.noticeCode === 'MCP_APPROVAL_AUTO_BLOCKED') {
      const base = 'Automatic approval review blocked this tool call. No user rejection was received.';
      this.emitDiagnosticNotice(`[MCP_APPROVAL_AUTO_BLOCKED] ${base}${opts.policyCause ? ` ${opts.policyCause}` : ''}`);
      return;
    }
    if (opts.noticeCode === 'MCP_APPROVAL_CONFIRMATION_TIMEOUT') {
      this.emitDiagnosticNotice(
        '[MCP_APPROVAL_CONFIRMATION_TIMEOUT] The permission request timed out without a confirmed decision. This does not establish whether the user clicked a button.',
      );
      return;
    }
    this.emitDiagnosticNotice(
      '[MCP_APPROVAL_CONFIRMATION_UNAVAILABLE] The permission confirmation could not be completed. No user rejection was received.',
    );
  }

  private async decidePermission(params: AcpRecord, signal: AbortSignal): Promise<AcpPermissionOutcome> {
    if (signal.aborted || this.closing || cancellationRequested(this.turn) || this.turn?.compaction) return { outcome: 'cancelled' };
    const options = normalizePermissionOptions(params.options);
    const reject = firstOfKind(options, ['reject_once']);
    const allowOnce = firstOfKind(options, ['allow_once']);
    const allowSessionAlways = options.find((option) => option.kind === 'allow_always' && option.scope === 'session');
    const fields = normalizeToolCallFields(params.toolCall);
    const child = this.subagents.get(params.sessionId);
    const permission = this.turn ?? this.backgroundPermission;
    const requestGate = asRecord(asRecord(params._meta).permissionGate);
    const settleAlreadyTracked = (denialText: string): void => {
      if (!fields) return;
      const translator = child?.translator ?? this.translator;
      if (!translator.getToolCall(fields.toolCallId)) return;
      const settled = translator.rejectToolCall(fields.toolCallId, denialText);
      if (child) this.subagents.tools(child, settled);
      else this.emit(settled);
      const scopedId = child ? child.taskId + '/' + fields.toolCallId : fields.toolCallId;
      this.notePermissionRejected(scopedId);
      if (!child && this.turn) {
        const speedChanged = this.generationTiming.observeToolCall(scopedId, 'failed', this.now());
        const awaitingChanged = this.refreshAwaitingOpenTools(this.turn);
        if (this.translator.openTools().length === 0) this.clearInTurnTextIdleClose();
        if (speedChanged || awaitingChanged) this.emitRunningStatus();
      }
    };
    const noteAndRejectEarly = (denialText: string): AcpPermissionOutcome => {
      const translator = child?.translator ?? this.translator;
      const { events, toolCall: nativeCall } = translator
        .noteToolCall(fields ?? { toolCallId: `acp-permission-${randomUUID()}` });
      const settled = translator.rejectToolCall(nativeCall.toolCallId, denialText);
      const combined = [...events, ...settled];
      if (child) this.subagents.tools(child, combined);
      else this.emit(combined);
      const scopedId = child ? child.taskId + '/' + nativeCall.toolCallId : nativeCall.toolCallId;
      this.notePermissionRejected(scopedId);
      if (!child && this.turn) {
        const speedChanged = this.generationTiming.observeToolCall(scopedId, 'failed', this.now());
        const awaitingChanged = this.refreshAwaitingOpenTools(this.turn);
        if (this.translator.openTools().length === 0) this.clearInTurnTextIdleClose();
        if (speedChanged || awaitingChanged) this.emitRunningStatus();
      }
      return selected(reject);
    };
    if (this.initializeResult.permissionGate
      && (!permission?.permissionTurnId || requestGate.turnId !== permission.permissionTurnId)) {
      const hasActivePermissionScope = Boolean(permission?.permissionTurnId);
      this.reportPermissionDenial({
        source: 'system',
        cause: hasActivePermissionScope ? 'permission-gate-turn-mismatch' : 'permission-gate-no-active-turn',
        logLevel: 'warn',
        ...(hasActivePermissionScope ? { noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE' as const } : {}),
        gateScope: {
          hasActiveTurn: this.turn !== null,
          hasBackgroundPermission: this.backgroundPermission !== null,
          hasRequestTurnId: typeof requestGate.turnId === 'string' && requestGate.turnId.length > 0,
        },
      });
      if (hasActivePermissionScope) {
        return noteAndRejectEarly(
          formatPermissionDenial('system', 'Permission request turn did not match the active turn.'),
        );
      }
      settleAlreadyTracked(formatPermissionDenial('system', 'No active turn could authorize this tool call.'));
      return selected(reject);
    }
    const gate = permission?.gate;
    if (gate?.toolsDisabled) {
      this.reportPermissionDenial({
        source: 'system',
        cause: 'tools-disabled',
        logLevel: 'info',
      });
      settleAlreadyTracked(formatPermissionDenial('system', 'Tools are disabled for this turn.'));
      return selected(reject);
    }
    if ((gate?.policy || this.reviewMode) && !fields) {
      this.reportPermissionDenial({
        source: 'system',
        cause: 'missing-tool-call-fields',
        logLevel: 'warn',
        noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
      });
      return selected(reject);
    }
    if (child && (this.subagents.effectiveCwd(child.id, this.cwd) !== this.cwd
      || this.subagents.usesDifferentDirectories(child.id, this.writableDirs))) {
      this.reportPermissionDenial({
        source: 'system',
        cause: 'subagent-directory-mismatch',
        logLevel: 'warn',
        noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
      });
      return noteAndRejectEarly(
        formatPermissionDenial('system', 'Subagent working directory does not match the session directory scope.'),
      );
    }
    const wasTrackedBeforePermission = !child && Boolean(
      fields && this.translator.getToolCall(fields.toolCallId),
    );
    const { events, toolCall: nativeCall } = (child?.translator ?? this.translator)
      .noteToolCall(fields ?? { toolCallId: `acp-permission-${randomUUID()}` });
    if (child) this.subagents.tools(child, events);
    else this.emit(events);
    const toolCall = child ? { ...nativeCall, toolCallId: child.taskId + '/' + nativeCall.toolCallId } : nativeCall;
    if (!child && fields && (this.turn || permission?.permissionTurnId)) {
      this.registerToolCall(fields.toolCallId);
    }
    if (!child && this.turn) {
      const awaitingChanged = !wasTrackedBeforePermission
        ? this.clearAwaitingOpenTools(this.turn)
        : false;
      if (!wasTrackedBeforePermission) this.clearInTurnTextIdleClose();
      const speedChanged = this.generationTiming.observeToolCall(toolCall.toolCallId, toolCall.status, this.now());
      if (speedChanged || awaitingChanged) {
        this.emitRunningStatus();
      }
    }
    const mcpTarget = resolveAcpMcpApprovalTarget(toolCall, this.acceptedMcpServers);
    const rejectDecision = (denialText: string): AcpPermissionOutcome => {
      this.notePermissionRejected(toolCall.toolCallId);
      const settled = (child?.translator ?? this.translator).rejectToolCall(nativeCall.toolCallId, denialText);
      if (child) this.subagents.tools(child, settled);
      else this.emit(settled);
      if (!child && this.turn) {
        const speedChanged = this.generationTiming.observeToolCall(toolCall.toolCallId, 'failed', this.now());
        const awaitingChanged = this.refreshAwaitingOpenTools(this.turn);
        if (this.translator.openTools().length === 0) this.clearInTurnTextIdleClose();
        if (speedChanged || awaitingChanged) {
          this.emitRunningStatus();
        }
      }
      return selected(reject);
    };
    const rejectAutoReview = (reason: string | undefined, policyCause?: string): AcpPermissionOutcome => {
      this.reportPermissionDenial({
        source: 'auto-review', cause: 'MCP_APPROVAL_AUTO_BLOCKED', logLevel: 'info',
        noticeCode: 'MCP_APPROVAL_AUTO_BLOCKED', policyCause,
      });
      if (!child && this.turn && this.turn === permission) {
        this.translator.watchReleasedReply();
        this.turn.pendingAutoDenial = policyCause
          ? formatPermissionDenial('auto', policyCause)
          : reason?.trim()
            ? ACP_AUTO_DENIAL_LOCAL_REASON_SUMMARY
            : ACP_AUTO_DENIAL_NO_REASON_SUMMARY;
      }
      return rejectDecision(formatPermissionDenial('auto', reason));
    };
    const rejectMissingAllowOption = (): AcpPermissionOutcome => {
      this.reportPermissionDenial({
        source: 'system',
        cause: 'missing-allow-option',
        logLevel: 'warn',
        noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
      });
      return rejectDecision(formatPermissionDenial('system', 'Agent did not offer an allow option for this tool call.'));
    };
    const registerAcceptedToolCall = (): void => {
      if (!fields) return;
      const owner = child?.translator ?? this.translator;
      const events = owner.acceptToolCall(fields, !wasTrackedBeforePermission);
      if (!events.length) return;
      if (child) this.subagents.tools(child, events);
      else this.emit(events);
    };
    const allowDecision = async (
      resolveOption: () => AcpPermissionOption | undefined = () => allowOnce,
    ): Promise<AcpPermissionOutcome> => {
      if (!resolveOption()) return rejectMissingAllowOption();
      await this.captureBeforeAllowedToolCall(toolCall);
      if (signal.aborted || this.closing || cancellationRequested(this.turn)) return { outcome: 'cancelled' };
      const finalOption = resolveOption();
      if (!finalOption) return rejectMissingAllowOption();
      registerAcceptedToolCall();
      return selected(finalOption);
    };
    const shellInput = toolCall.kind === 'execute' && !mcpTarget ? asRecord(toolCall.rawInput) : undefined;
    if (shellInput && [shellInput.command, shellInput.CommandLine].some(
      command => typeof command === 'string' && isShellDesktopInputCommand(command),
    )) {
      this.reportPermissionDenial({ source: 'system', cause: 'shell-desktop-input', logLevel: 'info' });
      return rejectDecision(formatPermissionDenial('system', SHELL_DESKTOP_INPUT_DENIAL_REASON));
    }
    if (this.reviewMode) {
      const allowed = await isAcpReviewToolCallAllowed(toolCall, this.cwd, this.reviewReadGrants);
      if (signal.aborted || this.closing || cancellationRequested(this.turn)) return { outcome: 'cancelled' };
      if (!allowed) {
        this.reportPermissionDenial({
          source: 'system',
          cause: 'review-mode-blocked',
          logLevel: 'info',
        });
        return rejectDecision(formatPermissionDenial('system', 'Read-only review mode does not allow this tool call.'));
      }
      if (!allowOnce) return rejectMissingAllowOption();
      registerAcceptedToolCall();
      return selected(allowOnce);
    }
    if (this.permissionMode === 'bypassPermissions') {
      return allowDecision();
    }
    const input = toolCall.rawInput;
    const hasInputRecord = input !== null && typeof input === 'object' && !Array.isArray(input);
    const requestInput = hasInputRecord ? input as AcpRecord : input === undefined ? {} : { value: input };
    const canonicalMcpToolName = mcpTarget ? `mcp__${mcpTarget.serverName}__${mcpTarget.toolName}` : undefined;
    const policyToolName = toolCall.kind && Object.hasOwn(ACP_KIND_POLICY_NAMES, toolCall.kind)
      ? ACP_KIND_POLICY_NAMES[toolCall.kind]
      : undefined;
    if (gate?.policy && toolCall.kind === 'execute'
      && (typeof requestInput.command !== 'string' || requestInput.command.trim() === '')) {
      this.reportPermissionDenial({
        source: 'system',
        cause: 'policy-missing-command',
        logLevel: 'warn',
        noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE',
      });
      return rejectDecision(formatPermissionDenial('system', 'Command review needs concrete command text.'));
    }
    const canRunRoutine = gate?.policy?.origin.kind !== 'im'
      || toolCall.kind === 'read' || toolCall.kind === 'search';
    let policyMatchedToolName: string | undefined;
    if (gate?.policy) {
      const candidates: string[] = [];
      const addCandidate = (candidate: string | undefined): void => {
        if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
      };
      addCandidate(canonicalMcpToolName);
      if (toolCall.kind === 'execute') {
        addCandidate(policyToolName);
        addCandidate(toolCall.name);
      } else {
        addCandidate(toolCall.name);
        addCandidate(policyToolName);
      }
      if (candidates.length === 0) {
        addCandidate(acpToolDisplayName(toolCall));
      }
      for (const candidate of candidates) {
        if (this.policyForcesConfirmation(gate.policy, candidate, requestInput)) {
          policyMatchedToolName = candidate;
          break;
        }
      }
    }
    const turnPolicyForcePrompt = policyMatchedToolName !== undefined;
    const toolName = canonicalMcpToolName
      ?? (gate?.policy ? (policyMatchedToolName ?? policyToolName) : undefined)
      ?? acpToolDisplayName(toolCall);
    if (gate?.policy && canRunRoutine && policyToolName && hasInputRecord && requestGate.routine === true
      && !turnPolicyForcePrompt) {
      let writeOutsideAllowedDirs = false;
      let verifiedGeneration: number | undefined;
      if (isAcpWriteToolKind(toolCall.kind)) {
        let verifiedWithin = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const checkedGeneration = this.directoryGeneration;
          const writableSnapshot = [...this.writableDirs];
          const within = await isAcpWriteWithinAllowedDirs(
            toolCall,
            this.cwd,
            writableSnapshot,
            this.libraryRoot,
          );
          if (signal.aborted || this.closing || cancellationRequested(this.turn)) return { outcome: 'cancelled' };
          if (!within) {
            verifiedWithin = false;
            break;
          }
          if (this.directoryGeneration === checkedGeneration) {
            verifiedWithin = true;
            verifiedGeneration = checkedGeneration;
            break;
          }
        }
        writeOutsideAllowedDirs = !verifiedWithin;
      }
      if (!writeOutsideAllowedDirs) {
        if (!allowOnce) return rejectMissingAllowOption();
        await this.captureBeforeAllowedToolCall(toolCall);
        if (signal.aborted || this.closing || cancellationRequested(this.turn)) return { outcome: 'cancelled' };
        if (verifiedGeneration === undefined || this.directoryGeneration === verifiedGeneration) {
          registerAcceptedToolCall();
          return selected(allowOnce);
        }
      }
    }

    const mcpPolicy = this.classifyMcpToolApprovalPolicy(mcpTarget, toolCall.rawInput);
    const nonOwnerImAction = gate?.policy?.origin.kind === 'im'
      && !canRunRoutine
      && this.currentAutoReviewAuthority?.requesterAuthority !== 'owner';
    const hostAutoApprove = mcpPolicy === 'auto-approve' && !turnPolicyForcePrompt && !nonOwnerImAction;
    const reviewPermissionMode = this.selectedPermissionMode;
    const inAutoReview = reviewPermissionMode === 'auto' && this.getPlanMode() !== true;

    let autoReviewDecision: AutoReviewDecision | undefined;
    if (inAutoReview || hostAutoApprove) {
      const originalContext = this.reviewContextGeneration;
      const originalStop = this.stopGeneration;
      const originalTurn = this.turn;
      const stopped = (): boolean => Boolean(
        signal.aborted
        || this.closing
        || cancellationRequested(this.turn)
        || this.turn?.compaction
        || this.stopGeneration !== originalStop
        || this.turn !== originalTurn,
      );
      const modeChangedNow = (): boolean => this.selectedPermissionMode !== reviewPermissionMode
        || (inAutoReview && this.getPlanMode() === true);
      let normalizationGeneration = this.directoryGeneration;
      const reviewCurrentScope = async (): Promise<AutoReviewDecision> => {
        normalizationGeneration = this.directoryGeneration;
        const primaryRoot = this.deviceHostedWorkingDir ?? this.cwd;
        const reviewInput = (mcpTarget && this.getMcpToolApprovalEvidence?.({
          ...mcpTarget,
          toolParams: toolCall.rawInput,
        })) ?? toolCall.rawInput;
        const normalizedAction = await normalizeAcpToolCallForAutoReview({
          toolCall,
          mcpTarget,
          reviewInput,
          cwd: primaryRoot,
          workspaceRoots: this.autoReviewWorkspaceRoots(primaryRoot),
          writableRoots: this.autoReviewWritableRoots(primaryRoot),
          libraryRoot: this.libraryRoot,
          deviceHosted: this.deviceHostedWorkingDir !== undefined,
        });
        if (stopped()) {
          return {
            verdict: 'block',
            reason: 'User instructions changed; retry against the latest authorization.',
            policyReason: true,
          };
        }
        if (originalContext !== this.reviewContextGeneration) {
          return {
            verdict: 'block',
            reason: normalizationGeneration !== this.directoryGeneration
              ? DIRECTORY_REVIEW_EXPIRED.reason
              : 'User instructions changed; retry against the latest authorization.',
            policyReason: true,
          };
        }
        if (normalizationGeneration !== this.directoryGeneration) {
          return DIRECTORY_REVIEW_EXPIRED;
        }

        const actionToReview = turnPolicyForcePrompt || nonOwnerImAction
          ? toolAutoReviewAction(toolName, reviewInput, undefined, normalizedAction)
          : normalizedAction;

        return this.reviewAutoAction(actionToReview, {
          hostAutoApprove,
          hostShortcutOnly: !inAutoReview,
          confirmEachCall: turnPolicyForcePrompt || nonOwnerImAction || mcpPolicy === 'prompt-each-time',
          toolDescription: toolCall.title,
        });
      };

      let decision = await reviewCurrentScope();
      if (stopped()) return { outcome: 'cancelled' };
      if (
        decision === DIRECTORY_REVIEW_EXPIRED
        && inAutoReview
        && originalContext === this.reviewContextGeneration
        && !modeChangedNow()
      ) {
        decision = await reviewCurrentScope();
        if (stopped()) return { outcome: 'cancelled' };
      }

      const livePermissionMode = this.selectedPermissionMode;
      if (livePermissionMode === 'bypassPermissions') {
        return allowDecision();
      }
      const modeChanged = modeChangedNow();
      if (!modeChanged) {
        if (decision.verdict === 'allow') {
          const outcome = await allowDecision();
          if (stopped()) return { outcome: 'cancelled' };
          const allowed = outcome.outcome === 'selected' && allowOnce && outcome.optionId === allowOnce.optionId;
          if (!allowed || (normalizationGeneration === this.directoryGeneration && originalContext === this.reviewContextGeneration)) {
            return outcome;
          }
          decision = {
            verdict: 'block',
            reason: normalizationGeneration !== this.directoryGeneration
              ? DIRECTORY_REVIEW_EXPIRED.reason
              : 'User instructions changed; retry against the latest authorization.',
            policyReason: true,
          };
        }
        if (!inAutoReview && decision.verdict === 'block' && decision.policyReason === true
          && (decision === DIRECTORY_REVIEW_EXPIRED || normalizationGeneration !== this.directoryGeneration)) {
          return rejectAutoReview(decision.reason, decision.reason);
        }
        if (inAutoReview && decision.verdict === 'block') {
          const policyCause = decision.policyReason === true ? decision.reason : undefined;
          return rejectAutoReview(decision.reason, policyCause);
        }
        if (inAutoReview) {
          autoReviewDecision = decision;
        }
      }
    }

    const resolver = this.resolver;
    if (!resolver) {
      if (autoReviewDecision?.unavailable) {
        this.autoReviewUnavailableNotice.notify(autoReviewDecision);
        this.autoReviewConfirmUndeliveredNotice.notify();
      }
      this.reportPermissionDenial({
        source: 'system',
        cause: 'no-resolver',
        logLevel: 'warn',
        ...(autoReviewDecision?.unavailable ? {} : { noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE' as const }),
      });
      return rejectDecision(formatPermissionDenial('system', 'No confirmation handler was available.'));
    }

    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    signal.addEventListener('abort', forwardAbort, { once: true });
    this.interactionControllers.add(controller);
    const permissionGenerationAtRequest = this.sessionPermissionGeneration;
    const canOfferSessionAllow = Boolean(
      allowSessionAlways
      && !child
      && !gate
      && !inAutoReview
      && this.isSessionAllowEligibleNow()
      && mcpPolicy !== 'prompt-each-time'
      && !turnPolicyForcePrompt
      && !nonOwnerImAction
      && !autoReviewDecision?.unavailable,
    );
    const baseRequest: InteractionRequest = {
      kind: 'permission',
      requestId: `acp-permission-${randomUUID()}`,
      toolUseId: toolCall.toolCallId,
      toolName,
      input: requestInput,
      ...(toolCall.title ? { title: toolCall.title } : {}),
      displayName: acpToolDisplayName(toolCall),
      ...(canOfferSessionAllow
        ? {
            suggestions: [
              createSessionPermissionUpdate({
                type: 'acpSessionApproval',
              }),
            ],
          }
        : {}),
      metadata: {
        permissionScope: canOfferSessionAllow ? 'session' : 'once',
        ...(toolCall.kind ? { acpToolKind: toolCall.kind } : {}),
        ...(policyToolName ? { acpPolicyToolName: policyToolName } : {}),
        ...(toolCall.name ? { acpReportedToolName: toolCall.name } : {}),
        ...(toolCall.locations?.length ? { acpLocations: toolCall.locations } : {}),
        acpOptions: options.map((option) => ({
          name: option.name,
          kind: option.kind,
          ...(option.scope ? { scope: option.scope } : {}),
        })),
      },
    };
    const request = annotatePermissionRequestForAutoReview(baseRequest, autoReviewDecision);
    const pauseId = request.requestId;
    if (this.turn) {
      let awaitingChanged = false;
      if (!child) {
        this.clearInTurnTextIdleClose();
        awaitingChanged = this.clearAwaitingOpenTools(this.turn);
      }
      const paused = this.generationTiming.pauseInteraction(pauseId, this.now());
      if (paused || awaitingChanged) {
        this.emitRunningStatus();
      }
    }
    try {
      const decision = await untilAborted(resolver(request, controller.signal), controller.signal);
      if (decision === ABORTED || controller.signal.aborted) return { outcome: 'cancelled' };
      if (decision.kind !== 'permission' || decision.behavior !== 'allow') {
        const denialReason = decision.kind === 'permission' ? decision.reason : undefined;
        const isSystemDenial = decision.kind !== 'permission' || isSystemPermissionDenialReason(denialReason);
        if (autoReviewDecision?.unavailable && isSystemDenial) {
          this.autoReviewUnavailableNotice.notify(autoReviewDecision);
          this.autoReviewConfirmUndeliveredNotice.notify();
        }
        if (isSystemDenial) {
          const timedOut = isPermissionConfirmationTimeoutReason(denialReason);
          const cause = timedOut ? 'MCP_APPROVAL_CONFIRMATION_TIMEOUT' : 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE';
          this.reportPermissionDenial({
            source: 'system',
            cause,
            logLevel: 'warn',
            ...(autoReviewDecision?.unavailable ? {} : { noticeCode: cause }),
          });
          return rejectDecision(formatPermissionDenial('system', denialReason ?? 'Approval could not be completed.'));
        }
        this.reportPermissionDenial({
          source: 'user',
          cause: 'user-denied',
          logLevel: 'info',
        });
        return rejectDecision(formatPermissionDenial('user', denialReason));
      }
      return await allowDecision(() => (
        canOfferSessionAllow
        && this.sessionPermissionGeneration === permissionGenerationAtRequest
        && this.isSessionAllowEligibleNow()
        && hasSessionPermissionUpdates(decision)
          ? allowSessionAlways
          : allowOnce
      ));
    } catch {
      if (controller.signal.aborted) return { outcome: 'cancelled' };
      if (autoReviewDecision?.unavailable) {
        this.autoReviewUnavailableNotice.notify(autoReviewDecision);
        this.autoReviewConfirmUndeliveredNotice.notify();
      }
      this.reportPermissionDenial({
        source: 'system',
        cause: 'resolver-error',
        logLevel: 'warn',
        ...(autoReviewDecision?.unavailable ? {} : { noticeCode: 'MCP_APPROVAL_CONFIRMATION_UNAVAILABLE' as const }),
      });
      return rejectDecision(formatPermissionDenial('system', 'Approval could not be completed.'));
    } finally {
      this.generationTiming.resumeInteraction(pauseId, this.now());
      signal.removeEventListener('abort', forwardAbort);
      this.interactionControllers.delete(controller);
    }
  }

  private async handleElicitation(params: AcpRecord, signal: AbortSignal): Promise<AcpElicitationResult> {
    if (signal.aborted || this.closing || cancellationRequested(this.turn) || this.turn?.compaction) return { action: 'cancel' };
    const form = parseAcpElicitationForm(params);
    if (!form) {
      throw new AcpHandlerError(JSONRPC_INVALID_PARAMS, 'Unsupported ACP elicitation form');
    }
    if (this.isOrcaWorker?.()) return { action: 'decline' };
    const resolver = this.resolver;
    if (!resolver) return { action: 'cancel' };

    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    signal.addEventListener('abort', forwardAbort, { once: true });
    this.interactionControllers.add(controller);
    const toolCallId = asNonEmptyString(params.toolCallId);
    const request: InteractionRequest = {
      kind: 'ask_user_question',
      requestId: `acp-elicitation-${randomUUID()}`,
      ...(toolCallId ? { toolUseId: toolCallId } : {}),
      questions: form.questions,
    };
    const pauseId = request.requestId;
    if (this.turn) {
      this.clearInTurnTextIdleClose();
      const awaitingChanged = this.clearAwaitingOpenTools(this.turn);
      const paused = this.generationTiming.pauseInteraction(pauseId, this.now());
      if (paused || awaitingChanged) {
        this.emitRunningStatus();
      }
    }
    try {
      const decision = await untilAborted(resolver(request, controller.signal), controller.signal);
      if (decision === ABORTED || controller.signal.aborted) return { action: 'cancel' };
      const encoded = encodeAcpElicitationResponse(form, decision);
      if (encoded.action === 'accept' && decision.kind === 'ask_user_question') {
        const clarifications: { question: string; answer: string }[] = [];
        for (const field of form.fields) {
          const answer = decision.answers[field.id] ?? decision.answers[field.questionText];
          if (typeof answer !== 'string' || !answer.trim()) continue;
          const question = clarifications.length === 0
            ? field.questionText
            : field.questionWithoutMessage ?? field.questionText;
          clarifications.push({ question, answer });
        }
        if (clarifications.length > 0) {
          this.setAutoReviewIntent(
            composeAutoReviewIntentWithClarification(this.currentAutoReviewIntent, clarifications),
            undefined,
            false,
          );
        }
      }
      return encoded;
    } catch (error) {
      if (controller.signal.aborted) return { action: 'cancel' };
      this.logger?.warn('acp: elicitation resolver failed; cancelling', { error: String(error) });
      return { action: 'cancel' };
    } finally {
      this.generationTiming.resumeInteraction(pauseId, this.now());
      signal.removeEventListener('abort', forwardAbort);
      this.interactionControllers.delete(controller);
    }
  }

  private resetTurnChangeCaptureState(): void {
    this.inFlightCaptures.clear();
    this.targetsByTool.clear();
    this.reliablePathsByTool.clear();
    this.capturedOpaqueTools.clear();
    this.pendingOpaqueTools.clear();
    this.rejectedTools.clear();
  }

  private normalizeCapturePath(targetPath: string): string {
    const resolved = resolvePath(this.cwd, targetPath);
    return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved;
  }

  private captureKey(toolCallId: string, normalizedPath: string): string {
    return `${toolCallId}\0${normalizedPath}`;
  }

  private markToolOpaque(toolCallId: string): void {
    if (!this.turn || !this.turnChangeCapture) return;
    this.pendingOpaqueTools.delete(toolCallId);
    if (this.capturedOpaqueTools.has(toolCallId)) return;
    this.capturedOpaqueTools.add(toolCallId);
    this.turnChangeCapture.noteOpaqueWrite({
      sessionId: this.captureSessionId,
      provider: 'acp',
      cwd: this.cwd,
    });
  }

  private notePermissionRejected(toolCallId: string): void {
    if (this.reliablePathsByTool.has(toolCallId) || this.capturedOpaqueTools.has(toolCallId)) return;
    this.targetsByTool.delete(toolCallId);
    this.rejectedTools.add(toolCallId);
    this.pendingOpaqueTools.delete(toolCallId);
  }

  private isToolReliablyCovered(toolCallId: string, targets: ReadonlyMap<string, unknown>): boolean {
    const reliable = this.reliablePathsByTool.get(toolCallId);
    return targets.size > 0 && !!reliable && [...targets.keys()].every(path => reliable.has(path));
  }

  private startCreationCapture(toolCallId: string, targetPath: string): Promise<void> | null {
    const turn = this.turn;
    const capture = this.turnChangeCapture;
    if (!turn || !capture?.recordKnownFilePreimage) return null;
    const norm = this.normalizeCapturePath(targetPath);
    const key = this.captureKey(toolCallId, norm);
    const existing = this.inFlightCaptures.get(key);
    if (existing) return existing;
    let reliable = this.reliablePathsByTool.get(toolCallId);
    if (reliable?.has(norm)) return Promise.resolve();
    if (!reliable) {
      reliable = new Set();
      this.reliablePathsByTool.set(toolCallId, reliable);
    }
    reliable.add(norm);
    const turnToken = turn.token;
    let raw: Promise<void>;
    try {
      raw = capture.recordKnownFilePreimage({
        sessionId: this.captureSessionId,
        provider: 'acp',
        cwd: this.cwd,
        targetPath,
        beforeExists: false,
        beforeText: '',
      });
    } catch (error) {
      raw = Promise.reject(error);
    }
    const promise = raw.catch((error: unknown) => {
      this.logger?.warn('acp: structured diff preimage capture failed', {
        toolCallId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (this.turn?.token === turnToken) {
        this.reliablePathsByTool.get(toolCallId)?.delete(norm);
        this.markToolOpaque(toolCallId);
      }
    }).finally(() => {
      if (this.inFlightCaptures.get(key) === promise) {
        this.inFlightCaptures.delete(key);
      }
    });
    this.inFlightCaptures.set(key, promise);
    return promise;
  }

  private startPermissionPathCapture(toolCallId: string, targetPath: string): Promise<void> {
    const turn = this.turn;
    const capture = this.turnChangeCapture;
    if (!turn || !capture) return Promise.resolve();
    const norm = this.normalizeCapturePath(targetPath);
    const key = this.captureKey(toolCallId, norm);
    const existing = this.inFlightCaptures.get(key);
    if (existing) return existing;
    let reliable = this.reliablePathsByTool.get(toolCallId);
    if (reliable?.has(norm)) return Promise.resolve();
    if (!reliable) {
      reliable = new Set();
      this.reliablePathsByTool.set(toolCallId, reliable);
    }
    reliable.add(norm);
    const turnToken = turn.token;
    let raw: Promise<void>;
    try {
      raw = capture.beforeKnownFileWrite({
        sessionId: this.captureSessionId,
        provider: 'acp',
        cwd: this.cwd,
        targetPath,
      });
    } catch (error) {
      raw = Promise.reject(error);
    }
    const promise = raw.catch((error: unknown) => {
      this.logger?.warn('acp: turn change capture before permission failed', {
        toolCallId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (this.turn?.token === turnToken) {
        this.reliablePathsByTool.get(toolCallId)?.delete(norm);
        this.markToolOpaque(toolCallId);
      }
    }).finally(() => {
      if (this.inFlightCaptures.get(key) === promise) {
        this.inFlightCaptures.delete(key);
      }
    });
    this.inFlightCaptures.set(key, promise);
    return promise;
  }

  private async captureBeforeAllowedToolCall(toolCall: AcpToolCallFields): Promise<void> {
    const turn = this.turn;
    const capture = this.turnChangeCapture;
    if (!turn || !capture) return;
    const turnToken = turn.token;
    this.rejectedTools.delete(toolCall.toolCallId);
    const kind = toolCall.kind;
    if (kind === 'execute') {
      this.markToolOpaque(toolCall.toolCallId);
      return;
    }
    const isMutation = kind !== undefined && ACP_FILE_MUTATION_KINDS.has(kind);
    const current = this.captureTargetsInMessage(toolCall);
    const targets = this.rememberCaptureTargets(toolCall.toolCallId, current);
    if (!isMutation && !targets.size) return;
    for (const target of current) {
      await this.startPermissionPathCapture(toolCall.toolCallId, target.path);
    }
    if (this.turn?.token !== turnToken) return;
    if (isMutation && !this.isToolReliablyCovered(toolCall.toolCallId, targets)) {
      this.pendingOpaqueTools.add(toolCall.toolCallId);
    } else {
      this.pendingOpaqueTools.delete(toolCall.toolCallId);
    }
  }

  private captureTargetsInMessage(toolCall: AcpToolCallFields): AcpCaptureTarget[] {
    const targets: AcpCaptureTarget[] = toolCall.kind && ACP_FILE_MUTATION_KINDS.has(toolCall.kind)
      ? extractAcpToolTargetPaths(toolCall).map(path => ({ path }))
      : [];
    for (const entry of toolCall.content ?? []) {
      const item = asRecord(entry);
      if (item.type !== 'diff') continue;
      const path = asNonEmptyString(item.path)?.trim();
      if (path) targets.push({ path, created: item.oldText === null });
    }
    return targets;
  }

  private rememberCaptureTargets(toolCallId: string, current: AcpCaptureTarget[]) {
    const targets = this.targetsByTool.get(toolCallId) ?? new Map<string, AcpCaptureTarget>();
    for (const target of current) {
      const key = this.normalizeCapturePath(target.path);
      const previous = targets.get(key);
      if (!previous || (target.created !== undefined && previous.created !== false)) {
        targets.set(key, target);
      }
    }
    if (targets.size) this.targetsByTool.set(toolCallId, targets);
    return targets;
  }

  private captureFromToolCallUpdate(toolCall: AcpToolCallFields): void {
    if (!this.turn || !this.turnChangeCapture) return;
    if (this.rejectedTools.has(toolCall.toolCallId)) return;
    const targets = this.rememberCaptureTargets(toolCall.toolCallId, this.captureTargetsInMessage(toolCall));
    if (toolCall.status === 'completed') {
      for (const target of targets.values()) {
        if (target.created) void this.startCreationCapture(toolCall.toolCallId, target.path);
      }
    }
    const kind = toolCall.kind;
    if (kind === 'execute') {
      if (toolCall.status === 'pending') {
        this.pendingOpaqueTools.add(toolCall.toolCallId);
      } else {
        this.markToolOpaque(toolCall.toolCallId);
      }
      return;
    }
    if ((!kind || !ACP_FILE_MUTATION_KINDS.has(kind)) && !targets.size) return;
    if (this.isToolReliablyCovered(toolCall.toolCallId, targets)) {
      this.pendingOpaqueTools.delete(toolCall.toolCallId);
    } else if (toolCall.status === 'completed' || toolCall.status === 'failed') {
      this.markToolOpaque(toolCall.toolCallId);
    } else {
      this.pendingOpaqueTools.add(toolCall.toolCallId);
    }
  }

  private policyForcesConfirmation(policy: TurnPermissionPolicy, toolName: string, input: Record<string, unknown>): boolean {
    try {
      return policy.forceConfirmToolCall(toolName, input) === true;
    } catch (error) {
      this.logger?.error('acp: turn permission policy failed; asking for confirmation', {
        toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }

  private cancelPermissions(): void {
    for (const controller of this.interactionControllers) controller.abort();
    this.interactionControllers.clear();
  }

  private async setConfigValue(configId: string, value: string, planModeAlreadyInvalidated = false): Promise<void> {
    let pending = configId === findModelOption(this.configOptions)?.id
      || configId === findEffortOption(this.configOptions)?.id;
    if (pending) this.contextSelectionPending++;
    const finish = () => {
      if (!pending) return;
      pending = false;
      this.contextSelectionPending--;
    };
    try {
      await this.connection.request(
        'session/set_config_option',
        { sessionId: this.id, configId, value },
        {
          onResult: (result) => {
            finish();
            if (Array.isArray(result.configOptions)) {
              this.replaceConfigOptions(result.configOptions, planModeAlreadyInvalidated ? 'none' : 'notify');
              return;
            }
            const prevPlanMode = this.getPlanMode();
            this.configOptions = this.configOptions.map((option) => option.id === configId ? { ...option, currentValue: value } : option);
            if (!planModeAlreadyInvalidated && this.getPlanMode() !== prevPlanMode) {
              this.invalidateSessionPermissions('plan_mode_changed');
            }
            this.generationTiming.setModel(this.model);
            this.refreshCapabilities();
          },
        },
      );
    } finally {
      finish();
    }
  }

  private recordObservedDefaultEffort(): void {
    if (this.effortOverridden) return;
    const modelId = this.model;
    if (!modelId || this.observedDefaultEfforts.has(modelId)) return;
    const effortOption = findEffortOption(this.configOptions);
    if (mapEffortValues(effortOption).length === 0) return;
    this.observedDefaultEfforts.set(modelId, currentEffort(effortOption));
  }

  private replaceConfigOptions(raw: unknown[], planModeInvalidation: 'none' | 'silent' | 'notify' = 'notify'): void {
    const prevPlanMode = this.getPlanMode();
    const prevModel = this.model;
    const prevEffort = findEffortOption(this.configOptions);
    const prevEffortValue = prevEffort?.currentValue;
    this.configOptions = normalizeConfigOptions(raw);
    const nextEffort = findEffortOption(this.configOptions);
    const nextEffortValue = nextEffort?.currentValue;
    if (
      this.model
      && this.model === prevModel
      && this.observedDefaultEfforts.has(prevModel)
      && prevEffortValue !== undefined
      && nextEffortValue !== prevEffortValue
    ) {
      this.effortOverridden = true;
    }
    if (prevEffortValue === undefined || currentEffort(prevEffort) !== currentEffort(nextEffort)) {
      this.recordObservedDefaultEffort();
    }
    this.rememberNonPlanMode();
    const planModeChanged = this.getPlanMode() !== prevPlanMode;
    if (planModeChanged) {
      if (planModeInvalidation === 'notify') {
        this.invalidateSessionPermissions('plan_mode_changed');
      } else if (planModeInvalidation === 'silent') {
        this.sessionPermissionGeneration += 1;
      }
    }
    if (planModeChanged || this.model !== prevModel) {
      this.invalidateReviewContext();
    }
    if (this.model !== prevModel) {
      this.generationTiming.setModel(this.model);
    }
    this.refreshCapabilities();
  }

  private applyCurrentModeUpdate(modeId: string, replay = false): void {
    const option = findModeOption(this.configOptions);
    if (!option || option.currentValue === modeId) return;
    if (!option.options.some((entry) => entry.value === modeId)) return;
    const prevPlanMode = this.getPlanMode();
    this.configOptions = this.configOptions.map((entry) => entry.id === option.id ? { ...entry, currentValue: modeId } : entry);
    this.rememberNonPlanMode();
    if (this.getPlanMode() !== prevPlanMode) {
      if (replay) {
        this.sessionPermissionGeneration += 1;
      } else {
        this.invalidateSessionPermissions('plan_mode_changed');
      }
    }
    this.invalidateReviewContext();
  }

  private buildCapabilities(): Capabilities {
    const capabilities = buildAcpCapabilities(
      { ...this.initializeResult, steering: this.steeringOffered },
      this.configOptions,
      this.agentCommands,
      this.observedDefaultEfforts,
    );
    const byokEfforts = this.byokModelEffort?.read().efforts;
    if (!byokEfforts) return capabilities;
    return {
      ...capabilities,
      effort: byokEfforts.length ? { supported: true } : { supported: false, reason: 'sdk-missing' },
      effortLevels: byokEfforts.map(id => ({ id, displayName: id })),
    };
  }

  private applyAgentCommands(names: readonly string[]): void {
    const hadCompact = this.agentCommands.has(ACP_COMPACT_COMMAND);
    this.agentCommands = new Set(names);
    this.agentCommandsReported = true;
    for (const wake of [...this.agentCommandWaiters]) wake();
    if (hadCompact !== this.agentCommands.has(ACP_COMPACT_COMMAND)) this.refreshCapabilities();
  }

  private refreshCapabilities(): void {
    const selection = this.contextSelection();
    if (selection !== this.reportedSelection) {
      if (this.turn) this.turn.contextSnapshot = undefined;
      this.reportedSelection = selection;
      this.reportedContextWindow = undefined;
      this.autoCompactBaseline = 0;
      this.publishReportedModelDetails();
    }
    this.capabilitiesSnapshot = this.buildCapabilities();
    for (const listener of this.capabilityListeners) {
      try {
        listener(this.capabilitiesSnapshot);
      } catch (error) {
        this.logger?.error('acp: capability listener failed', { error: String(error) });
      }
    }
  }

  private async toPrompt(message: UserMessage): Promise<AcpContentBlock[]> {
    if (typeof message.content === 'string') {
      return message.content.length > 0 ? [{ type: 'text', text: await this.expandText(message.content) }] : [];
    }
    const blocks: AcpContentBlock[] = [];
    const opening = message.content.findIndex((block) => block.type === 'text');
    let remainingImageBytes = this.imagePromptByteLimit;
    for (const [index, block] of message.content.entries()) {
      const converted: AcpContentBlock = index === opening && block.type === 'text'
        ? { type: 'text', text: await this.expandText(block.text) }
        : await this.toContentBlock(block, remainingImageBytes);
      if (converted.type === 'image' && remainingImageBytes !== undefined) remainingImageBytes -= converted.data.length;
      blocks.push(converted);
    }
    return blocks;
  }

  private async expandText(text: string): Promise<string> {
    if (!this.expandSlashInvocation || !text.trimStart().startsWith('/')) return text;
    return (await this.expandSlashInvocation(text)) ?? text;
  }

  private async toContentBlock(block: UserContentBlock, remainingImageBytes?: number): Promise<AcpContentBlock> {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text };
      case 'image': {
        const mimeType = block.mimeType ?? IMAGE_MIME_BY_EXTENSION[extname(block.path).toLowerCase()];
        const imageInputSupported = this.initializeResult.agentCapabilities.promptCapabilities.image;
        if (imageInputSupported && mimeType) {
          const source = await this.readImage(block.path);
          if (remainingImageBytes !== undefined && 4 * Math.ceil(source.byteLength / 3) > remainingImageBytes) {
            throw oversizedImagePrompt();
          }
          const bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
          return { type: 'image', data: bytes.toString('base64'), mimeType: detectSupportedImageMime(bytes) ?? mimeType };
        }
        const managedUrl = block.managedUrl && isManagedImageUrl(block.managedUrl) ? block.managedUrl : undefined;
        if (!managedUrl && block.pathOrigin !== 'desktop-host' && isAcpAttachmentPathInsideCwd(block.path, this.cwd)) {
          return {
            type: 'resource_link',
            uri: pathToFileURL(block.path).href,
            name: imageAttachmentName(block.path),
            ...(mimeType ? { mimeType } : {}),
          };
        }
        return {
          type: 'text',
          text: formatUnsupportedImageAttachmentText({
            name: imageAttachmentName(block.path),
            ...(mimeType ? { mimeType } : {}),
            ...(managedUrl ? { managedUrl } : {}),
            imageInputSupported,
          }),
        };
      }
      case 'file': {
        const ext = extname(block.path).toLowerCase();
        const declared = block.mimeType?.split(';', 1)[0]?.trim().toLowerCase();
        const mimeType = IMAGE_MIME_BY_EXTENSION[ext] ?? (declared?.startsWith('image/') ? declared : undefined);
        if (!this.initializeResult.agentCapabilities.promptCapabilities.image
          && (mimeType || getFileVisualKind({ name: block.path }) === 'image' || ['.apng', '.jfif', '.jxl'].includes(ext))
          && !isAcpAttachmentPathInsideCwd(block.path, this.cwd)
          && !this.boundAdditionalDirs.some(dir =>
            this.userReferenceDirs.includes(dir) && isAcpAttachmentPathInsideCwd(block.path, dir))) {
          return {
            type: 'text',
            text: formatUnsupportedImageAttachmentText({
              name: imageAttachmentName(block.path),
              ...(mimeType ? { mimeType } : {}),
              imageInputSupported: false,
            }),
          };
        }
        return { type: 'resource_link', uri: pathToFileURL(block.path).href, name: basename(block.path), ...(block.mimeType ? { mimeType: block.mimeType } : {}) };
      }
      case 'mention':
        if (block.kind === 'agent') return { type: 'text', text: `@${block.name}` };
        return { type: 'resource_link', uri: pathToFileURL(block.path).href, name: block.name };
    }
  }

  private connectionClosedOutcome(info: AcpTransportClosed): AcpTurnOutcome {
    if (info.hostStopReason === 'byok-model-relay-revoked') {
      return { error: byokModelRelayErrorMessage(info.byokBindingRemoved), reason: byokModelRelayErrorReason(info.byokBindingRemoved) };
    }
    return {
      error: info.hostStopReason === 'plugin-update'
        ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE
        : 'The agent process ended unexpectedly.',
      reason: 'acp-agent-exited',
    };
  }

  private handleConnectionClosed(info: AcpTransportClosed): void {
    if (info.reason !== 'closed-by-client') {
      this.logger?.warn('acp: agent connection ended', { reason: info.reason, ...(info.detail ? { detail: info.detail } : {}) });
    }
    this.discardPendingPrompts();
    const turn = this.turn;
    const relayRevoked = info.hostStopReason === 'byok-model-relay-revoked';
    if (turn) {
      this.finishTurn(turn.token, info.reason === 'closed-by-client' && !relayRevoked
        ? { stopReason: 'cancelled' }
        : this.connectionClosedOutcome(info));
    } else {
      this.emit(this.translator.flushPending());
      this.emit(this.translator.settleOpenTools('interrupted'));
    }
    if (relayRevoked && (!turn || turn.compaction)) {
      this.queue.push({ type: 'error', turnScope: 'background', data: {
        message: byokModelRelayErrorMessage(info.byokBindingRemoved), reason: byokModelRelayErrorReason(info.byokBindingRemoved), isTerminal: true,
      } });
    }
    this.clearBackgroundSegmentClose();
    this.clearInTurnTextIdleClose();
    this.clearOpenToolCap();
    if (info.reason === 'protocol-error') this.retireEndpoint();
  }

  private beginClose(action: () => Promise<void>): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (this.closing) return this.closing;
    this.turn?.verification?.abort();
    this.closing = Promise.resolve().then(action).finally(() => { this.closing = null; });
    return this.closing;
  }

  private retireEndpoint(): void {
    void this.beginClose(() => this.closeEndpoint()).catch((error: unknown) => {
      this.logger?.warn('acp: could not confirm endpoint exit', { error: String(error) });
    });
  }

  private async doClose(): Promise<void> {
    this.discardPendingPrompts();
    await this.abort();
    if (this.initializeResult.agentCapabilities.sessionCapabilities.close && !this.connection.closed) {
      try {
        await this.connection.request('session/close', { sessionId: this.id }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS });
      } catch (error) {
        this.logger?.debug('acp: session/close failed; closing the endpoint anyway', { error: String(error) });
      }
    }
    if (this.turn) this.finishTurn(this.turn.token, { stopReason: 'cancelled' });
    await this.closeEndpoint();
  }

  private async closeEndpoint(): Promise<void> {
    await this.connection.close();
    this.endEvents();
  }

  private endEvents(): void {
    if (this.ended) return;
    this.logSnapshotStartupFootprint();
    this.subagents.close();
    this.ended = true;
    this.generationTiming.dispose();
    this.invalidateReviewContext();
    this.notifyReportedModelDetails(undefined);
    this.modelDetailsListener = undefined;
    this.hostOperationSettledListeners.clear();
    this.clearBackgroundSegmentClose();
    this.clearInTurnTextIdleClose();
    this.clearOpenToolCap();
    this.detachTransportClose?.();
    this.queue.end();
    try {
      this.onEnded?.();
    } catch (error) {
      this.logger?.error('acp: onEnded hook failed', { error: String(error) });
    }
  }
}

export const asAcpSessionHandle = (session: AcpSession): AgentSessionHandle => session;
