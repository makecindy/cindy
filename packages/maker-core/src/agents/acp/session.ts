/**
 * One Cindy task running on one ACP agent endpoint.
 *
 * `openAcpSession` performs the v1 handshake (initialize → session/new, or
 * session/resume / session/load for an existing task) over a host-provided
 * transport and returns an `AcpSession` whose methods match the
 * `AgentSessionHandle` contract used by Cindy's built-in engines. Wiring it into
 * Maker / Desktop is a separate step; this module has no host dependencies.
 */

import { AcpSubagents } from './subagents.js';
import { randomUUID } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';
import { basename, extname, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Logger } from '../../interfaces/logger.js';
import {
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  MAIN_OWNED_SEND_CONTEXT,
  TurnDispatchRejectedError,
  TurnPermissionPolicyUnsupportedError,
  type AgentDeps,
  type AgentSessionHandle,
  type SendOptions,
  type StartSessionOptions,
  type TakeMcpToolResult,
  type TurnChangeCaptureHooks,
  type TurnPermissionPolicy,
} from '../base-agent.js';
import {
  ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE,
  ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE,
  ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE,
  ACP_SIGN_IN_REQUIRED_MESSAGE,
} from '@cindy/maker-shared/error-redaction';
import { NotSupportedError, type Capabilities, type ManualCompactResult } from '../../types/capabilities.js';
import type { Effort, PermissionMode, UserContentBlock, UserMessage } from '../../types/common.js';
import type { ContextUsageData } from '../../types/context-usage.js';
import type { AgentEvent, InteractionRequest, InteractionResolver, UsageSnapshot } from '../../types/events.js';
import { createAsyncQueue } from '../shared/async-queue.js';
import { detectSupportedImageMime } from '../shared/image-compressor.js';
import { getDefaultImageResizer } from '../shared/image-resizer.js';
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
  findEffortOption,
  findModelOption,
  mapEffortValues,
} from './capabilities.js';
import { AcpConnection, AcpConnectionClosedError, AcpHandlerError, AcpRpcError, methodNotFound } from './connection.js';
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
import type { AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import {
  ACP_ELICITATION_CREATE_METHOD,
  ACP_ERROR_AUTH_REQUIRED,
  ACP_PERMISSION_GATE_SCOPE,
  ACP_PROTOCOL_VERSION,
  ACP_STEERING_METHOD,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_METHOD_NOT_FOUND,
  acpCindyErrorSignals,
  asNonEmptyString,
  readAcpCindyError,
  readAcpCindyRequestUsage,
  type AcpCindyError,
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
import { acpToolDisplayName, AcpUpdateTranslator, type AcpTurnOutcome } from './translator.js';

const DEFAULT_CANCEL_GRACE_MS = 15_000;

function oversizedImagePrompt(): TurnDispatchRejectedError {
  return new TurnDispatchRejectedError('Send fewer images at once or reduce their size and try again.', {
    diagnostic: 'acp-image-prompt-too-large',
  });
}
const SESSION_CLOSE_TIMEOUT_MS = 5_000;
/** Matched by the host's no-active-turn handling, which then delivers the message as the next turn. */
const NO_ACTIVE_TURN_TO_STEER = 'No active turn to steer';
/**
 * Work an agent does after answering a prompt (between turns) counts as live for
 * this long after its last update, so the runtime is not reclaimed mid-task.
 */
export const ACP_BACKGROUND_QUIET_MS = 30_000;
/**
 * Tool calls still open between turns are settled after the agent has sent
 * nothing for this long. Agents that wait on purpose (for example a scheduled
 * check minutes later) keep a call open meanwhile; this bound only stops a lost
 * final status from leaving a call running forever.
 */
export const ACP_OPEN_TOOL_QUIET_CAP_MS = 30 * 60_000;
/**
 * A reply the agent writes between turns has no end-of-turn to close it. It is
 * closed once the agent pauses this long, so it is saved and shown like any reply
 * instead of streaming forever and being lost on reload.
 */
export const ACP_BACKGROUND_SEGMENT_IDLE_MS = 2_000;
/**
 * A reply segment emitted inside a long-running turn (for example before the agent
 * waits on an internal timer or background subagent) has no `done` yet. Closing the
 * open text segment after this much silence persists it without ending the turn or
 * splitting ordinary streaming pauses.
 */
export const ACP_IN_TURN_TEXT_IDLE_MS = 15_000;
/** A native `/compact` still running after this long is cancelled and reported as failed. */
export const ACP_COMPACT_TIMEOUT_MS = 10 * 60_000;
/**
 * Agents send `available_commands_update` right after a session opens (agy 1.5.20: within 10 ms
 * of the session/new or session/resume reply). A compaction asked for this soon after opening
 * waits for that list rather than deciding the agent has no `/compact`.
 */
export const ACP_COMMAND_LIST_GRACE_MS = 3_000;
/** Status label of manual compaction, as for Codex and Pi. */
const COMPACTING_STATUS = 'Compacting context…';

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** `session/update` kinds that describe session state rather than conversation content. */
const STATE_UPDATES: ReadonlySet<unknown> = new Set([
  'config_option_update',
  'usage_update',
  'session_info_update',
  'available_commands_update',
  'current_mode_update',
  'context_compacted',
]);

/** Heuristic thresholds for detecting context compaction from `usage_update` token drops. */
const ACP_COMPACT_MIN_PEAK_TOKENS = 40_000;
const ACP_COMPACT_PEAK_WINDOW_RATIO = 0.25;
const ACP_COMPACT_DROP_RATIO = 0.55;
const ACP_COMPACT_MIN_DROP_TOKENS = 25_000;

/** Persisted per-native-session usage watermark so cold resume preserves compaction awareness. */
export interface AcpContextWatermarkState {
  /** Highest context token usage seen since the last durable briefing delivery. */
  peakContextTokens: number;
  /** Context window size associated with `peakContextTokens` (0 if unknown). */
  contextWindow: number;
  /** True when compaction was observed and durable briefing has not yet been re-sent. */
  briefingRefreshPending: boolean;
}

/** Optional host persistence port for ACP compaction watermarks across idle release / restarts. */
export interface AcpContextWatermarkStore {
  read(nativeSessionId: string): AcpContextWatermarkState | undefined;
  write(nativeSessionId: string, state: AcpContextWatermarkState): void;
  delete?(nativeSessionId: string): void;
}

export interface AcpDurableBriefingRefreshResult {
  text: string;
  skillCommandNames?: readonly string[];
}

export interface AcpClientInfo {
  name: string;
  title?: string;
  version: string;
}

/** Display-only facts from the local ACP connection, never a model catalogue or budget. */
export interface AcpReportedModelDetails {
  modelId: string;
  imageInput?: boolean;
  contextWindow?: number;
}

export type AcpVerificationRecovery = (
  probe: () => Promise<AcpRecord>, signal: AbortSignal,
) => Promise<'ready' | 'cancelled' | 'unavailable' | 'unconfirmed'>;

export interface OpenAcpSessionOptions {
  recoverVerification?: AcpVerificationRecovery;
  /** Connected to a freshly started endpoint; the session owns and closes it. */
  transport: AcpLineTransport;
  /** Absolute task working directory. */
  cwd: string;
  clientInfo: AcpClientInfo;
  mcpServers?: readonly AcpMcpServer[];
  /** A remote application's sole MCP server and its host-assigned history directory. */
  hostToolsOnly?: { mcpName: string; storageDirectory: string };
  /**
   * Names in `mcpServers` the task cannot run without (for a task whose files are on another
   * computer, the server that replaces the agent's own file and command tools). An agent that
   * cannot connect to one of them is refused before any session is created.
   */
  requiredMcpServers?: readonly string[];
  getOrcaRole?: () => unknown;
  /** ACP session id persisted for this task; resumes instead of creating a session. */
  resumeSessionId?: string;
  /** Personal instructions to append to a supporting agent’s system prompt. */
  personalSystemPrompt?: string;
  model?: string;
  /** An explicit companion model must be accepted by this engine before it can receive a message. */
  requireSelectedModel?: boolean;
  effort?: Effort;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  /** Initial read-only extra reference directories granted to the task (also sent as `additionalDirectories` when supported). */
  extraDirs?: readonly string[];
  /** Initial extra writable directories granted to the task. */
  writableDirs?: readonly string[];
  /** Host-owned read-only plugin library root (`null` signals revoked). */
  libraryRoot?: string | null;
  /** Read-only `/review` sandbox; requires `init.permissionGate` and cannot be bypassed. */
  reviewMode?: boolean;
  /** Validated read-only review grants (`cwd` + `reviewReadPaths`). */
  reviewReadGrants?: readonly ReviewReadGrant[];
  logger?: Logger;
  requestTimeoutMs?: number;
  /** How long a cancelled prompt may take to settle before Cindy ends the turn itself. */
  cancelGraceMs?: number;
  readFile?: (path: string) => Promise<Uint8Array>;
  imagePromptByteLimit?: number;
  /**
   * Host text sent ahead of the first message of a newly created agent session (for example
   * collaboration role instructions). A resumed or
   * loaded session already has it in its own history, so it is not repeated. A function receives
   * the names of the MCP servers the agent accepted, so the text only names tools it really has.
   */
  briefing?: string | ((acceptedMcpServers: readonly string[]) => string);
  /**
   * Lazy builder invoked only after context compaction (or when a resumed session restores a
   * pending compaction refresh) to re-inject durable Cindy memory, plugin roster, and Skills.
   */
  refreshDurableBriefing?: (
    acceptedMcpServers: readonly string[],
  ) => Promise<AcpDurableBriefingRefreshResult | string>;
  /** Restored compaction watermark for a resumed/loaded native session (host-persisted). */
  initialContextWatermark?: AcpContextWatermarkState;
  /** Called when the session's compaction watermark or pending-refresh state changes. */
  onContextWatermarkChange?: (nativeSessionId: string, state: AcpContextWatermarkState) => void;
  bindOrcaDiscoveryBriefing?: StartSessionOptions['bindPluginEngineOrcaDiscoveryBriefing'];
  /** Current companion settings for the first prompt after restoring the native conversation. */
  resumedCompanionBriefing?: string;
  /** Host-owned one-shot role briefing, including when resuming after promotion. */
  readRoleBriefing?: () => { text: string; onSent: () => void } | undefined;
  /** Initial Orca role contract, read at send time so a revoked role cannot survive a queued refresh. */
  getPersistentRoleBriefing?: () => string | undefined;
  /** Lowercase Skill names discovered for this session, so host briefings defuse `/skill` mentions. */
  skillCommandNames?: readonly string[];
  /**
   * Rewrites a message whose text starts with `/<name>` (see skill-invocation.ts); null keeps the
   * text. Called only for such messages, so ordinary messages are sent without waiting on it.
   */
  expandSlashInvocation?: (text: string) => Promise<string | null>;
  /** Host-local observation of usage for the confirmed model, separate from display notifications. */
  observeContextWindow?: (modelId: string, size: number) => void;
  /** First successful transport write of a queued turn; carries only Host source kinds. */
  onPromptSent?: (
    origin?: NonNullable<SendOptions['origin']>['kind'],
    channel?: TurnPermissionPolicy['origin']['kind'],
    delegated?: true,
  ) => void;
  /** Optional callback to update the host MCP bridge's mutable vendorOptions in-place. */
  onVendorOptionsChange?: (patch: Record<string, unknown>) => void;
  /** Called once when the session's event stream ends (closed, or the endpoint exited). */
  onEnded?: () => void;
  /** Cindy session id used for host-side turn change capture (defaults to the ACP session id). */
  captureSessionId?: string;
  /** Cindy task session id used for host auto-review context resolution (distinct from ACP native sessionId). */
  cindySessionId?: string;
  /** Task provider id (`acp-plugin:<ghostId>:<harnessId>`) reported to auto-review requests. */
  providerId?: string | null;
  /** Working directory on the task's own computer when running as a device-hosted runtime. */
  deviceHostedWorkingDir?: string;
  /** Host-provided AI Auto-Review delegate for `auto` mode and Host-side permission checks. */
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  /** Host-provided MCP tool approval policy classifier. */
  getMcpToolApprovalPolicy?: AgentDeps['getMcpToolApprovalPolicy'];
  /** Host-provided MCP tool approval evidence extractor (for example, startup plugin tool unwrapping). */
  getMcpToolApprovalEvidence?: AgentDeps['getMcpToolApprovalEvidence'];
  /** Host-side file change capture callbacks for local ACP turns. */
  turnChangeCapture?: TurnChangeCaptureHooks;
  /** Backfills empty MCP tool results from the host HTTP MCP bridge when the engine omits them. */
  takeMcpToolResult?: TakeMcpToolResult;
  /** Overrides ACP_OPEN_TOOL_QUIET_CAP_MS (tests). */
  openToolQuietCapMs?: number;
  /** Overrides ACP_COMPACT_TIMEOUT_MS (tests). */
  compactTimeoutMs?: number;
  /** Overrides ACP_COMMAND_LIST_GRACE_MS (tests). */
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

/**
 * The agent refused to open a session because of its account (`error.data._meta.cindy`): used up,
 * signed out or overloaded. The message carries the stable account codes Cindy's failure policy
 * and the chat's error copy already know, never the agent's own text.
 */
export class AcpAccountError extends Error {
  readonly signals: Record<string, unknown>;
  constructor(readonly classified: AcpCindyError, readonly cause?: unknown) {
    super(classified.kind === 'usage-limit'
      ? '[SUBSCRIPTION_ACCOUNT_LIMITED] The plugin engine account has reached its usage limit'
        + (classified.resetsAt !== undefined ? `\nresetAtMs=${classified.resetsAt}` : '')
      : classified.kind === 'auth-required'
        ? '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The plugin engine account requires login'
        : 'The plugin engine service is currently overloaded');
    this.name = 'AcpAccountError';
    this.signals = acpCindyErrorSignals(classified);
  }
}

const ACP_NETWORK_ERRNO_RE = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN)\b/;
const ACP_DISPLAYABLE_PROXY_RE = /^(?:(?:https?|socks4a?|socks5h?):\/\/)?(?:localhost|\d+(?:\.\d+){3}|\[[0-9a-f:.]+\])(?::\d+)?$/i;

function formatAcpNetworkErrorMessage(classified: AcpCindyError, detail?: string): string {
  const proxy = classified.proxy;
  const endpoint = proxy && ACP_DISPLAYABLE_PROXY_RE.test(proxy) ? ` ${proxy}` : '';
  const message = proxy
    ? `upstream unreachable via outbound proxy${endpoint}`
    : 'Network error: upstream unreachable';
  const errno = detail?.match(ACP_NETWORK_ERRNO_RE)?.[0];
  return errno ? `${message} (${errno})` : message;
}

/**
 * The agent could not reach its upstream or outbound proxy (`error.data._meta.cindy.kind === 'network-error'`).
 * Kept separate from `AcpAccountError` so connectivity failures never cool an account or mark a
 * resumed conversation as unresumable.
 */
export class AcpNetworkError extends Error {
  readonly proxy?: string;
  constructor(classified: AcpCindyError, cause?: unknown) {
    const detail = cause instanceof AcpRpcError ? cause.peerMessage : undefined;
    super(formatAcpNetworkErrorMessage(classified, detail));
    this.name = 'AcpNetworkError';
    if (classified.proxy) this.proxy = classified.proxy;
  }
}

/**
 * The task requested an explicit model when opening a fresh ACP session, but the agent exposed no
 * usable model options and no active default model. Failing fast preserves the task's stored model
 * instead of dispatching a prompt into a model-less session.
 */
export class AcpModelCatalogUnavailableError extends Error {
  constructor(readonly requestedModel: string, readonly cause?: unknown) {
    super(
      `The plugin engine did not load any available models when starting this session, so model "${requestedModel}" could not be selected (network error or outbound proxy unreachable). Your selected model has been kept; check connectivity and retry.`,
    );
    this.name = 'AcpModelCatalogUnavailableError';
  }
}

/** The agent cannot connect to an MCP server this task depends on. */
export class AcpRequiredMcpUnavailableError extends Error {
  constructor(readonly servers: readonly string[]) {
    super(servers.includes('cindy_exec')
      ? '[PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED] This plugin engine cannot use the tools of the computer the task is on, so it cannot run this task from another computer.'
      : 'This collaboration task cannot run without its Cindy tools: ' + servers.join(', ') + '. Retry after the tool bridge is available.');
    this.name = 'AcpRequiredMcpUnavailableError';
  }
}

/** Worker must be able to report to the Lead and use Orca queue tools. */
export function requiredOrcaMcpServers(role: unknown): readonly string[] {
  return role === 'worker' ? ['cindy_orca', 'orca_worker_bridge'] : role === 'lead' ? ['cindy_orca'] : [];
}

/** Retains the task's native identity when its conversation cannot be restored. */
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

/** The wire shape: ACP has no label field, so `displayName` stays on Cindy's side. */
function toWireMcpServer(server: AcpMcpServer): AcpMcpServer {
  if (!server.displayName) return server;
  const { displayName: _label, ...wire } = server;
  return wire as AcpMcpServer;
}

/**
 * An agent that cannot start one of the MCP servers Cindy hands it often refuses the whole
 * `session/new` with a bare `-32603 Internal error`, naming the server only in `error.data.details`.
 * ACP has no field for it and peers word the reason differently, so the fix names a server only when
 * the peer's diagnostic contains a name Cindy sent itself — never the peer's wording
 * (docs/dev-rules/acp-plugin-harness.md §1: no CLI-specific handling here).
 */
export class AcpSessionSetupError extends Error {
  constructor(
    readonly code: number,
    readonly failedServer: string,
    readonly cause?: unknown,
    /** What the settings row shows, when the hidden wire id differs from it. */
    readonly failedServerLabel = failedServer,
  ) {
    // Only a user-defined MCP has a row in Settings → Tools → External tools; a built-in server
    // (cindy_memory, cindy, …) has none, so that route would send the user nowhere.
    super(`MCP server "${failedServerLabel}" could not connect or sync its tools, so the plugin engine did not start this task. ${failedServer.startsWith(USER_DEFINED_MCP_ID_PREFIX) ? 'Check that connection in Settings → Tools → External tools, then retry' : 'Retry'}, or run this task with another engine.`);
    this.name = 'AcpSessionSetupError';
  }
}

/** Ids the settings dialog mints for user-defined MCPs (renderer McpServerDialog.tsx). */
const USER_DEFINED_MCP_ID_PREFIX = 'custom_';

/** Words that name a role in the protocol, not a server Cindy sent. */
const MCP_ROLE_WORDS = new Set(['mcp', 'client', 'server']);

/** The server Cindy sent whose name the peer's diagnostic mentions, if it mentions one. */
function readFailedMcpServer(data: unknown, sent: readonly AcpMcpServer[]): AcpMcpServer | undefined {
  const details = asRecord(data).details;
  if (typeof details !== 'string' || details.length > 2000) return undefined;
  // Attribution needs an MCP marker as well as the name: the desktop's local-application server is
  // called `client`, so a model failure like `Unable to initialize API client` would otherwise be
  // rewritten as an MCP fault and send the user to External tools. `mcp` is the protocol's own
  // name, not a particular CLI's wording.
  if (!/\bmcp\b/i.test(details)) return undefined;
  // Longest first so `cindy_bridge` wins over `cindy`; ignore names too short to be a real mention.
  // A name must be a token of its own, never a substring of another word, and a name that is just
  // the protocol's role word (`MCP client: Unknown model`) identifies nothing.
  return [...sent]
    .sort((a, b) => b.name.length - a.name.length)
    .find(({ name }) => name.length >= 3 && !MCP_ROLE_WORDS.has(name.toLowerCase())
      && new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(name)}($|[^A-Za-z0-9_-])`).test(details));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function authAware(error: unknown, init: AcpInitializeResult): unknown {
  const classified = error instanceof AcpRpcError ? readAcpCindyError(error.data) : null;
  if (classified?.kind === 'network-error') return new AcpNetworkError(classified, error);
  if (classified && classified.kind !== 'auth-required') return new AcpAccountError(classified, error);
  return error instanceof AcpRpcError && (error.code === ACP_ERROR_AUTH_REQUIRED || classified?.kind === 'auth-required')
    ? new AcpAuthRequiredError(init.authMethods)
    : error;
}

/** Routes connection traffic to the session once it exists; earlier content updates are replay and dropped. */
class AcpRouter {
  private target: AcpSession | null = null;
  private buffered: AcpRecord[] = [];
  private replayCutoff = 0;
  private announced = new Set<string>();

  constructor(private readonly hostToolsOnly: boolean) {}

  notification(method: string, params: AcpRecord): void {
    if (this.target) {
      this.target.handleNotification(method, params);
      return;
    }
    if (method !== 'session/update') return;
    const update = asRecord(params.update);
    if (update.sessionUpdate === 'subagent_update') {
      const childId = asNonEmptyString(update.sessionId);
      if (childId && this.announced.size < 1024) this.announced.add(childId);
    }
    if (STATE_UPDATES.has(update.sessionUpdate) || update.sessionUpdate === 'subagent_update'
      || (this.hostToolsOnly && this.buffered.length < 2048
        && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'))
      || (this.buffered.length < 2048 && typeof params.sessionId === 'string' && this.announced.has(params.sessionId))) this.buffered.push(params);
  }

  async request(method: string, params: AcpRecord, signal: AbortSignal): Promise<unknown> {
    if (this.target) return this.target.handleRequest(method, params, signal);
    if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
    if (method === ACP_ELICITATION_CREATE_METHOD) return { action: 'cancel' };
    throw methodNotFound(method);
  }

  /** Marks where the session-open response arrived on the wire; later buffered updates are newer than it. */
  markSessionOpened(): void {
    this.replayCutoff = this.buffered.length;
  }

  attach(session: AcpSession, dropConfigUpdates: boolean): void {
    this.target = session;
    const buffered = this.buffered;
    const cutoff = this.replayCutoff;
    this.buffered = [];
    this.announced.clear();
    this.replayCutoff = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      const params = buffered[i]!;
      // The handshake response carries the newest configuration up to cutoff; only earlier updates are stale replay.
      const kind = asRecord(params.update).sessionUpdate;
      if (dropConfigUpdates && i < cutoff && (kind === 'config_option_update' || kind === 'current_mode_update')) continue;
      const history = session.resumeOutcome === 'loaded' && i < cutoff;
      if (history && params.sessionId !== session.id && kind !== 'subagent_update') continue;
      session.handleNotification('session/update', params, history);
    }
  }
}

/**
 * Strips the single host-owned plugin library slot occurrence from `extraDirs`
 * before binding ACP handshake `additionalDirectories`. Plugin library roots
 * follow window focus and are delivered per turn via `<cindy-library-native-read>`;
 * binding them into handshake `additionalDirectories` mutates the engine's system
 * prompt workspace list on every focus flip and wipes prompt caches. An explicit
 * user grant for the same directory keeps its second occurrence and stays bound.
 */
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

/**
 * One canonical spelling for the `cwd` every ACP handshake carries.
 *
 * Agents are free to compare `cwd` as an opaque string (Doubao CLI answers
 * `session/load` with "The session belongs to a different working directory" when the
 * spelling differs), while Cindy hands the same task in as `D:\…` on the first start and
 * as the stored `D:/…` on every later resume. Sending one form makes the two match.
 *
 * The rules mirror the storage normalization of the task's own workingDir
 * (apps/desktop/src/shared/workingDir.ts `normalizeWorkingDirForStorage`, duplicated here
 * because maker-core does not depend on the desktop app): drop the Windows long-path
 * prefix, use `/` for Windows-shaped paths, and trim trailing slashes except a drive root.
 * Pure string work, so the same input normalizes the same way on every platform.
 *
 * Whitespace is part of the name: only a blank value short-circuits, and the rest of the
 * conversion keeps the original string (`/repo ` stays `/repo `).
 */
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
  const router = new AcpRouter(!!opts.hostToolsOnly);
  const connection = new AcpConnection(opts.transport, {
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    onNotification: (method, params) => router.notification(method, params),
    onRequest: (method, params, signal) => router.request(method, params, signal),
  });
  try {
    const init = normalizeInitializeResult(await connection.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      // Phase 1 lets the agent read/write files and run commands itself;
      // advertise form elicitation so agents can present native Cindy question cards.
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(!opts.hostToolsOnly ? { subagents: {}, elicitation: { form: {} } } : {}),
      },
      clientInfo: { name: opts.clientInfo.name, version: opts.clientInfo.version, ...(opts.clientInfo.title ? { title: opts.clientInfo.title } : {}) },
    }));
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
    if (application && (accepted.length !== 1 || accepted[0]?.name !== application.mcpName)) {
      throw new AcpRequiredMcpUnavailableError([application.mcpName]);
    }
    const additionalDirs = !opts.reviewMode && init.agentCapabilities.sessionCapabilities.additionalDirectories
      ? userExtraDirsForHandshake(opts.extraDirs, opts.libraryRoot)
      : [];
    const additionalDirsField = additionalDirs.length > 0 ? { additionalDirectories: additionalDirs } : {};
    const sessionParams: AcpRecord = { cwd: canonicalAcpCwd(opts.cwd), mcpServers: accepted.map(toWireMcpServer), ...additionalDirsField };
    if (application) {
      sessionParams._meta = { cindy: { hostToolsOnly: true, storageDirectory: application.storageDirectory } };
    }
    if (init.agentCapabilities.sessionCapabilities.systemPrompt && opts.personalSystemPrompt) {
      sessionParams.systemPrompt = { mode: 'append', content: [{ type: 'text', text: opts.personalSystemPrompt }] };
    }

    let sessionId: string;
    let outcome: AcpResumeOutcome;
    let result: AcpRecord;
    const onSessionOpened = (): void => router.markSessionOpened();
    if (opts.resumeSessionId && !opts.reviewMode) {
      const method = init.agentCapabilities.sessionCapabilities.resume
        ? 'session/resume'
        : init.agentCapabilities.loadSession ? 'session/load' : null;
      if (!method) throw new AcpResumeUnavailableError(opts.resumeSessionId, 'unsupported');
      try {
        result = await connection.request(
          method,
          { ...sessionParams, sessionId: opts.resumeSessionId },
          { onResult: onSessionOpened },
        );
      } catch (error) {
        const mapped = authAware(error, init);
        if (mapped instanceof AcpAuthRequiredError || mapped instanceof AcpAccountError
          || mapped instanceof AcpNetworkError
          || error instanceof AcpConnectionClosedError) throw mapped;
        if (error instanceof AcpRpcError && error.peerMessage && isNetworkishErrorMessage(error.peerMessage)) throw error;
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
        const mapped = authAware(error, init);
        if (mapped !== error) throw mapped;
        if (!(error instanceof AcpRpcError) || error.code !== JSONRPC_INTERNAL_ERROR || accepted.length === 0) throw error;
        const failed = readFailedMcpServer(error.data, accepted);
        // Allowlisted fields only. The peer's sentence is untrusted and a credential can appear in it
        // in any shape — labelled, Bearer, a provider prefix the shared redactor does not know yet, or
        // a bare token with no marker — so enumerating shapes always lags. The peer's text stays on
        // the error, which is what the user sees and what the send path inspects.
        if (failed) {
          opts.logger?.warn('acp: agent refused session/new naming an MCP server Cindy sent', {
            code: error.code,
            failedServer: failed.name,
          });
        }
        // Anything else under the generic code (a model, config or directory failure, or a transient
        // network fault the send path must still recognise as retryable) keeps its own identity.
        if (!failed || isNetworkishErrorMessage(error.peerMessage ?? '')) throw error;
        throw new AcpSessionSetupError(error.code, failed.name, error, failed.displayName || failed.name);
      }
      const created = asNonEmptyString(result.sessionId);
      if (!created) throw new Error('ACP session/new returned no sessionId');
      sessionId = created;
      outcome = 'new';
    }

    if (application && asRecord(asRecord(result._meta).cindy).hostToolsOnly !== true) {
      throw new Error('[ACP_HOST_TOOLS_ONLY_UNCONFIRMED] The plugin engine did not confirm application tools only.');
    }
    const acceptedMcpServers = accepted.map((server) => server.name);
    const session = new AcpSession({
      connection,
      init,
      sessionId,
      configOptions: normalizeConfigOptions(result.configOptions),
      resumeOutcome: outcome,
      acceptedMcpServers,
      droppedMcpServers: dropped,
      briefing: outcome === 'new'
        ? typeof opts.briefing === 'function' ? opts.briefing(acceptedMcpServers) : opts.briefing ?? ''
        : '',
      options: opts,
    });
    router.attach(session, Array.isArray(result.configOptions));
    await session.applyInitialSelection(
      opts.model,
      opts.effort,
      opts.reviewMode ? 'ask' : opts.permissionMode,
      opts.reviewMode ? false : opts.planMode,
    );
    // Optional selections may tolerate an unsupported option, but never publish a
    // session whose endpoint exited during startup (including an attributed update).
    if (connection.closed) throw new AcpConnectionClosedError(connection.closed);
    return session;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}

/**
 * Host restrictions on one prompt, enforced through the agent's permission gate
 * (protocol.ts ACP_PERMISSION_GATE_SCOPE): the agent asks before every tool call.
 */
interface TurnGate {
  policy: TurnPermissionPolicy | null;
  /** Host text-only turn: every tool call is refused, Full access included. */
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
  /** Safe host summary until the root agent supplies its own reply after a denial. */
  pendingAutoDenial?: string;
  usageReceipts: AcpPromptUsageReceipt[];
  usage?: AcpTurnUsage;
  thoughtTokens?: number;
  allPromptsReportedThought: boolean;
  verification?: AbortController;
  token: number;
  permissionTurnId: string | null;
  contextSelection: string;
  settled: boolean;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  gate: TurnGate | null;
  /** Set on the host turn that runs the agent's own `/compact` (AcpSession.compactSession). */
  compaction?: AcpCompaction;
}

interface AcpCompaction {
  /** Context the agent last reported before compacting; unknown after a resume with no report yet. */
  tokensBefore: number | undefined;
  /** `used` of the agent's last `usage_update` during the compaction. */
  reportedUsed?: number;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ManualCompactResult) => void;
  reject: (error: Error) => void;
}

/** Tool names Cindy's channel rules know, for the ACP v1 tool kinds that have one. */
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
  // A steered message can add restrictions to the running turn, never remove the current ones.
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

interface AcpSessionInit {
  connection: AcpConnection;
  init: AcpInitializeResult;
  sessionId: string;
  configOptions: AcpConfigOption[];
  resumeOutcome: AcpResumeOutcome;
  acceptedMcpServers: string[];
  droppedMcpServers: string[];
  /** Briefing for a new session, resolved against the accepted MCP servers. */
  briefing: string;
  options: OpenAcpSessionOptions;
}

function selected(option: AcpPermissionOption | undefined): AcpPermissionOutcome {
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}

const ABORTED = Symbol('aborted');

/** Resolves with ABORTED as soon as the signal fires, even if `promise` never settles. */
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
  /** MCP servers the agent could not accept (transport not advertised). */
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
  private writableDirs: string[];
  private libraryRoot: string | null | undefined;
  private directoryGeneration = 0;
  private directoryGrantsDirty = false;
  private initialDirectoryBriefingPending: boolean;
  private compactionDirectoryBriefingPending = false;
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
  private readonly onEnded: (() => void) | undefined;
  private readonly queue = createAsyncQueue<AgentEvent>();
  private readonly translator: AcpUpdateTranslator;
  private readonly subagents: AcpSubagents;
  private readonly acceptedMcpServers: readonly string[];
  private readonly getOrcaRole: OpenAcpSessionOptions['getOrcaRole'];
  private readonly getPersistentRoleBriefing: OpenAcpSessionOptions['getPersistentRoleBriefing'];
  private readonly pendingPrompts: QueuedPrompt[] = [];
  private readonly inFlightCaptures = new Map<string, Promise<void>>();
  // ACP updates replace content and locations, but a tool can report files in separate batches.
  private readonly targetsByTool = new Map<string, Map<string, AcpCaptureTarget>>();
  private readonly reliablePathsByTool = new Map<string, Set<string>>();
  private readonly capturedOpaqueTools = new Set<string>();
  private readonly pendingOpaqueTools = new Set<string>();
  private readonly rejectedTools = new Set<string>();
  /** Sent once, ahead of the first prompt of a new session. */
  private pendingBriefing: string | null;
  private initialBriefingDelivered: boolean;
  private readonly refreshDurableBriefing?: OpenAcpSessionOptions['refreshDurableBriefing'];
  private readonly onContextWatermarkChange?: OpenAcpSessionOptions['onContextWatermarkChange'];
  private peakContextTokens = 0;
  private watermarkWindow = 0;
  /**
   * The agent's last context reading watched live in this session under the current model and
   * thinking selection, which an automatic compaction divider counts from (0: none). Readings
   * replayed while loading, and the first one after a resume, a selection change or the agent's
   * own manual `/compact`, find it unset, so they never produce a divider.
   */
  private autoCompactBaseline = 0;
  /**
   * Context size after the latest compaction (automatic or the agent's own manual `/compact`) while
   * it is still the current one (0: size not reported yet); null once a reading shows the context
   * grew past it. Compaction signals arriving before then report that same compaction.
   */
  private latestCompactedContext: number | null = null;
  private durableBriefingRefreshPending = false;
  private durableBriefingRefreshResolvedEmpty = false;
  private pendingDurableBriefingRefresh: string | null = null;
  private durableBriefingRefreshPromise: Promise<void> | null = null;
  private pumpRefreshWaiting = false;
  private readOrcaDiscoveryBriefing: OpenAcpSessionOptions['readRoleBriefing'];
  private pendingLegacyRoleBriefing: string | undefined;
  private lastDeliveredRoleBriefing: string | undefined;
  private readRoleBriefing: OpenAcpSessionOptions['readRoleBriefing'];
  /** Slash-command names advertised by Skills or `available_commands_update`. */
  private readonly commandNames = new Set<string>();
  /** The agent's own commands from its latest `available_commands_update`, without host Skills. */
  private agentCommands: ReadonlySet<string> = new Set();
  private agentCommandsReported = false;
  private readonly agentCommandWaiters = new Set<() => void>();
  private readonly openedAt: number;
  private readonly compactTimeoutMs: number;
  private readonly commandListGraceMs: number;
  private sendChain: Promise<void> = Promise.resolve();
  private stopGeneration = 0;
  private readonly interactionControllers = new Set<AbortController>();
  private readonly capabilityListeners = new Set<(capabilities: Capabilities) => void>();
  private configOptions: AcpConfigOption[];
  private reportedContextWindow: number | undefined;
  private reportedSelection = '';
  private contextSelectionPending = 0;
  private modelDetailsListener?: (details: AcpReportedModelDetails | undefined) => void;
  private readonly observeContextWindow?: OpenAcpSessionOptions['observeContextWindow'];
  private readonly onPromptSent?: OpenAcpSessionOptions['onPromptSent'];
  private readonly requireSelectedModel: boolean;
  private readonly initialModel: string;
  private capabilitiesSnapshot: Capabilities;
  /** Advertised `_session/steering`, and has not answered it with method-not-found. */
  private steeringOffered: boolean;
  private permissionMode: 'ask' | 'bypassPermissions' = 'ask';
  private lastNonPlanModeValue: string | null = null;
  /** The Cindy mode the task asked for, reported when a turn policy is refused. */
  private selectedPermissionMode: PermissionMode = 'ask';
  /** The most recent finished turn can still own permission requests while the session is idle. */
  private backgroundPermission: Pick<ActiveTurn, 'permissionTurnId' | 'gate'> | null = null;
  private resolver: InteractionResolver | null = null;
  private turn: ActiveTurn | null = null;
  private turnSeq = 0;
  private usage: UsageSnapshot = { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 };
  private lastTurnUsage: AcpTurnUsage | null = null;
  private readonly generationTiming: AcpGenerationTiming;
  private title: string | undefined;
  private closing: Promise<void> | null = null;
  private ended = false;
  private detachTransportClose?: () => void;
  private readonly now: () => number;
  private readonly openToolQuietCapMs: number;
  /** Last time the agent produced conversation output while no turn was running. */
  private lastBackgroundAt = 0;
  private openToolCapTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundSegmentTimer: ReturnType<typeof setTimeout> | null = null;
  private inTurnTextIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private currentAutoReviewIntent: AutoReviewUserIntent = '';
  private autoReviewIntentInitialized = false;
  private currentAutoReviewAuthority: TurnPermissionPolicy['autoReviewContext'] | null | undefined = undefined;
  private readonly autoReviewActionContext = createAutoReviewActionContext();
  private readonly autoReviewAgentText = createAutoReviewAgentTextTracker();
  private readonly autoReviewDecisionCache = new Map<string, Promise<AutoReviewDecision>>();
  private readonly autoReviewUnavailableNotice: ReturnType<typeof createAutoReviewUnavailableNotice>;
  private readonly autoReviewConfirmUndeliveredNotice: ReturnType<typeof createAutoReviewConfirmUndeliveredNotice>;

  constructor(init: AcpSessionInit) {
    this.connection = init.connection;
    this.imagePromptByteLimit = init.options.imagePromptByteLimit;
    this.cwd = init.options.cwd;
    this.reviewMode = init.options.reviewMode === true;
    this.hostToolsOnly = !!init.options.hostToolsOnly;
    this.reviewReadGrants = this.reviewMode ? [...(init.options.reviewReadGrants ?? [])] : [];
    this.extraDirs = this.reviewMode ? [] : [...new Set((init.options.extraDirs ?? []).map((dir) => dir.trim()).filter(Boolean))];
    this.boundAdditionalDirs = this.reviewMode || !init.init.agentCapabilities.sessionCapabilities.additionalDirectories
      ? []
      : userExtraDirsForHandshake(init.options.extraDirs, init.options.libraryRoot);
    this.writableDirs = this.reviewMode ? [] : [...new Set((init.options.writableDirs ?? []).map((dir) => dir.trim()).filter(Boolean))];
    this.libraryRoot = this.reviewMode || (init.resumeOutcome === 'new' && init.options.libraryRoot === null)
      ? undefined
      : init.options.libraryRoot;
    this.initialDirectoryBriefingPending = !this.reviewMode && init.resumeOutcome === 'new';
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
    this.getOrcaRole = init.options.getOrcaRole;
    this.getPersistentRoleBriefing = init.options.getPersistentRoleBriefing;
    this.configOptions = init.configOptions;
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
    this.pendingBriefing = briefing?.trim() ? briefing : null;
    this.initialBriefingDelivered = init.resumeOutcome !== 'new' || !this.pendingBriefing;
    this.refreshDurableBriefing = this.reviewMode ? undefined : init.options.refreshDurableBriefing;
    this.onContextWatermarkChange = this.reviewMode ? undefined : init.options.onContextWatermarkChange;
    if (!this.reviewMode && init.resumeOutcome !== 'new' && init.options.initialContextWatermark) {
      const restored = init.options.initialContextWatermark;
      if (Number.isFinite(restored.peakContextTokens) && restored.peakContextTokens > 0) {
        this.peakContextTokens = Math.floor(restored.peakContextTokens);
      }
      if (Number.isFinite(restored.contextWindow) && restored.contextWindow > 0) {
        this.watermarkWindow = Math.floor(restored.contextWindow);
      }
      if (restored.briefingRefreshPending && this.refreshDurableBriefing) {
        this.durableBriefingRefreshPending = true;
        if (this.extraDirs.length > 0 || this.writableDirs.length > 0) {
          this.compactionDirectoryBriefingPending = true;
        }
        void this.prefetchDurableBriefingRefresh();
      }
    }
    if (!this.getOrcaRole?.()) this.readOrcaDiscoveryBriefing = init.options.bindOrcaDiscoveryBriefing?.({
      nativeId: init.sessionId,
      fresh: init.resumeOutcome === 'new',
      hasOrca: init.acceptedMcpServers.includes('cindy_orca'),
    });
    this.readRoleBriefing = init.options.readRoleBriefing;
    for (const name of init.options.skillCommandNames ?? []) {
      const trimmed = name.trim().replace(/^\/+/, '').toLowerCase();
      if (trimmed) this.commandNames.add(trimmed);
    }
    const createTranslator = (blockIdPrefix: string) => new AcpUpdateTranslator({
      blockIdPrefix,
      ...(init.options.takeMcpToolResult ? { takeMcpToolResult: init.options.takeMcpToolResult } : {}),
      mcpServerNames: init.acceptedMcpServers,
    });
    this.translator = createTranslator(`acp-${init.sessionId}`);
    this.subagents = new AcpSubagents(events => this.emit(events), createTranslator);
    const emitAutoReviewRuntimeNotice = (message: string): void => this.emitDiagnosticNotice(message);
    this.autoReviewUnavailableNotice = createAutoReviewUnavailableNotice(emitAutoReviewRuntimeNotice);
    this.autoReviewConfirmUndeliveredNotice = createAutoReviewConfirmUndeliveredNotice(emitAutoReviewRuntimeNotice);
    if (this.reviewMode) this.applyPermissionMode('ask');
    else if (init.options.permissionMode) this.applyPermissionMode(init.options.permissionMode);
    this.connection.onClose((info) => this.handleConnectionClosed(info));
    // Logical RPC closure cancels requests. Only an endpoint exit can end
    // the product event stream and release the task for a replacement.
    this.detachTransportClose = init.options.transport.onClose((info) => {
      if (info.reason !== 'protocol-error') this.endEvents();
    });
  }

  /** Current model value as the agent reports it; empty when the agent exposes no model option. */
  get model(): string {
    const option = findModelOption(this.configOptions);
    return typeof option?.currentValue === 'string' ? option.currentValue : '';
  }

  /** Names the ACP endpoint advertised after session creation. */
  getPluginEngineCommandNames(): readonly string[] {
    return [...this.commandNames];
  }

  hasAcceptedMcpServer(name: string): boolean {
    return this.acceptedMcpServers.includes(name);
  }

  get capabilities(): Capabilities {
    return this.capabilitiesSnapshot;
  }

  /** AgentSessionHandle: Maker prefers these over the agent-level capabilities. */
  get negotiatedCapabilities(): Capabilities {
    return this.capabilitiesSnapshot;
  }

  /** Title the agent published through `session_info_update`, if any. */
  get sessionTitle(): string | undefined {
    return this.title;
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
    return currentEffort(findEffortOption(this.configOptions));
  }

  isTurnRunning(): boolean {
    return this.turn !== null;
  }

  /**
   * AgentSessionHandle: the agent is still working after answering its last
   * prompt — a tool call it has not finished, or output within the last
   * ACP_BACKGROUND_QUIET_MS. Runtime reclamation keeps the process meanwhile.
   */
  async hasLiveBackgroundWork(): Promise<boolean> {
    return this.hasBackgroundWork();
  }

  /** Synchronous mirror of `hasLiveBackgroundWork` for lock-held update guards. */
  hasActiveBackgroundWork(): boolean {
    return this.hasBackgroundWork();
  }

  /** The next send reopens this session with `session/resume` or `session/load`; without either a resume fails. */
  canResumeAfterClose(): boolean {
    const { loadSession, sessionCapabilities } = this.initializeResult.agentCapabilities;
    return sessionCapabilities.resume || loadSession;
  }

  private hasBackgroundWork(): boolean {
    if (this.ended || this.turn) return false;
    if (this.translator.openToolCount() > 0 || this.subagents.hasRunningChild) return true;
    return this.lastBackgroundAt > 0 && this.now() - this.lastBackgroundAt <= ACP_BACKGROUND_QUIET_MS;
  }

  setInteractionResolver(resolver: InteractionResolver): void {
    this.resolver = resolver;
  }

  /** AgentSessionHandle: reviews a Host-side permission action against the session's live authorization. */
  async reviewAutoPermissionAction(action: ReviewableAction): Promise<AutoReviewDecision> {
    const decision = await this.reviewAutoAction(action);
    if (decision.unavailable) this.autoReviewUnavailableNotice.notify(decision);
    return decision;
  }

  /**
   * AgentSessionHandle: refuses a host turn policy this agent cannot enforce before the turn is
   * accepted, like the built-in engines. Text-only turns on an agent without the permission gate
   * run as before.
   */
  validateSendOptions(opts: SendOptions): void {
    this.assertOrcaTools();
    this.turnGate(opts);
  }

  private assertOrcaTools(): void {
    const missing = requiredOrcaMcpServers(this.getOrcaRole?.()).filter((name) => !this.acceptedMcpServers.includes(name));
    if (missing.length > 0) throw new AcpRequiredMcpUnavailableError(missing);
  }

  private turnGate(opts: SendOptions | undefined): TurnGate | null {
    const policy = opts?.turnPermissionPolicy ?? null;
    const toolsDisabled = opts?.toolsDisabled === true;
    if (!policy && !toolsDisabled) return null;
    if (!this.initializeResult.permissionGate) {
      if (policy) throw new TurnPermissionPolicyUnsupportedError('acp', this.selectedPermissionMode);
      return null;
    }
    // Full access approves every request, so it cannot carry a policy's confirmations.
    if (policy && this.permissionMode === 'bypassPermissions') {
      throw new TurnPermissionPolicyUnsupportedError('acp', 'bypassPermissions');
    }
    return { policy, toolsDisabled };
  }

  /** Starts a turn, or queues it behind the running one (ACP allows one prompt per session). */
  async send(message: UserMessage, opts?: SendOptions): Promise<void> {
    if (this.ended || this.closing) throw new Error('ACP session is closed');
    this.assertOrcaTools();
    const gate = this.turnGate(opts);
    // Attachments are read asynchronously; chain conversions so turns keep the order they were sent in.
    const generation = this.stopGeneration;
    const accepted = this.sendChain.then(async () => {
      if (this.reviewMode) {
        await assertReviewMessageContentPaths(message.content, this.cwd, this.reviewReadGrants);
      }
      const prompt = await this.toPrompt(message);
      if (prompt.length === 0) throw new Error('Cannot send an empty message');
      if (this.ended || this.closing) throw new Error('ACP session is closed');
      // Stop also discards messages that were still being prepared, like queued ones.
      if (generation !== this.stopGeneration) return;
      if (this.durableBriefingRefreshPending && !this.pendingDurableBriefingRefresh && this.refreshDurableBriefing) {
        await this.prefetchDurableBriefingRefresh();
        if (this.ended || this.closing || generation !== this.stopGeneration) return;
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
    });
    this.sendChain = accepted.catch(() => {});
    return accepted;
  }

  /**
   * Adds the message to the running turn through ACP_STEERING_METHOD. Agents that do
   * not offer it get the message as the next turn, as ACP v1 allows one prompt at a time.
   *
   * Rejections tell the host what happened: no active turn (the agent's turn already
   * ended, so the host sends it as the next turn), "delivery uncertain" (sent, no
   * answer; the agent may have it, so it must not be sent again), or the agent's error.
   */
  async steer(message: UserMessage, opts?: SendOptions): Promise<void> {
    if (!this.steeringOffered) {
      await this.send(message, opts);
      return;
    }
    const gate = this.turnGate(opts);
    const turn = this.turn;
    if (this.ended || this.closing) throw new Error('ACP session is closed');
    // A compaction is not the user's turn: the message waits for its own turn after it.
    if (!turn || turn.cancelTimer || turn.verification || turn.compaction) throw new Error(NO_ACTIVE_TURN_TO_STEER);
    // The agent was not told to ask before each call of an ungated turn: the message waits for its own turn.
    if (gate && !turn.gate && !this.reviewMode) throw new Error(NO_ACTIVE_TURN_TO_STEER);
    if (this.reviewMode) {
      await assertReviewMessageContentPaths(message.content, this.cwd, this.reviewReadGrants);
    }
    const prompt = await this.toPrompt(message);
    if (prompt.length === 0) throw new Error('Cannot send an empty message');
    if (this.ended || this.closing || this.connection.closed) throw new Error('ACP session is closed');
    // Attachments are read asynchronously: the turn may have ended or been stopped meanwhile.
    if (this.turn !== turn || turn.cancelTimer || turn.verification) throw new Error(NO_ACTIVE_TURN_TO_STEER);
    // A host role change can also race attachment conversion or input screening.
    // Nothing crossed the transport, so the host can still send this in the next turn.
    if (this.readRoleBriefing?.() || requiredOrcaMcpServers(this.getOrcaRole?.()).some(name => !this.acceptedMcpServers.includes(name))) {
      throw new Error(NO_ACTIVE_TURN_TO_STEER);
    }
    const params = {
      sessionId: this.id,
      prompt,
      // Without this an agent whose turn just ended starts a turn of its own, which Cindy does not track.
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    };
    if (prompt.some(block => block.type === 'image')) this.checkImagePromptSize(ACP_STEERING_METHOD, params);
    // Before the agent can act on the message; a steer that is not taken leaves the turn stricter, never looser.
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
    const rollbackSteerIntent = (): void => {
      if (this.currentAutoReviewIntent !== appliedIntent) return;
      this.currentAutoReviewIntent = prevIntent;
      this.autoReviewIntentInitialized = prevInitialized;
      this.currentAutoReviewAuthority = prevAuthority;
      this.autoReviewDecisionCache.clear();
    };
    let result: AcpRecord;
    try {
      result = await this.connection.request(ACP_STEERING_METHOD, params, {
        onResult: (reply) => {
          // Finish the old segment before the decoder handles any following update.
          if (reply.outcome === 'injected' && this.turn === turn) {
            this.clearInTurnTextIdleClose();
            this.generationTiming.noteSteerInjected(this.now());
            this.emit(this.translator.flushPending());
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
      }
      throw error;
    }
    switch (result.outcome) {
      case 'injected':
        return;
      case 'queued':
        // Some ACP adapters (for example zcode-acp) accept steering by queueing it
        // internally when the active turn cannot inject mid-flight. Treat it as
        // accepted without flushing the current assistant segment so the host neither
        // reports a failure nor sends the message twice.
        this.logger?.info('acp: agent queued the steered message for delivery');
        return;
      case 'promptRequired':
        rollbackSteerIntent();
        throw new Error(NO_ACTIVE_TURN_TO_STEER);
      case 'startedNewTurn':
        // Agents older than the idle opt-in run it themselves; its output arrives as background work.
        this.logger?.info('acp: agent started the steered message as its own turn');
        return;
      default:
        throw new Error(`ACP agent did not take the steered message (outcome: ${String(result.outcome)})`);
    }
  }

  async abort(): Promise<void> {
    this.stopGeneration += 1;
    this.discardPendingPrompts();
    this.autoReviewDecisionCache.clear();
    const turn = this.turn;
    if (!turn) {
      this.backgroundPermission = null;
      this.cancelPermissions();
      // Agents that keep working after a prompt (DSH documents it) stop that work on cancel;
      // others ignore a cancel with no prompt in flight.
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

  /** Cancels the running prompt; queued messages stay queued. */
  private cancelActiveTurn(turn: ActiveTurn): void {
    if (turn.settled || turn.cancelTimer) return;
    turn.cancelTimer = setTimeout(() => {
      this.logger?.warn('acp: agent did not settle a cancelled prompt in time', { graceMs: this.cancelGraceMs });
      // Mark the handle as closing before emitting done so no queued or later prompt
      // can share the endpoint with the prompt that ignored cancellation.
      this.retireEndpoint();
      this.finishTurn(turn.token, { stopReason: 'cancelled' });
    }, this.cancelGraceMs);
    // ACP also expects cancelled responses to permission requests that arrive during the grace period.
    this.cancelPermissions();
    this.connection.notify('session/cancel', { sessionId: this.id });
  }

  close(): Promise<void> {
    return this.beginClose(() => this.doClose());
  }

  async setModel(model: string, opts?: { effort?: Effort }): Promise<void> {
    await this.selectModel(model);
    if (opts?.effort) {
      try {
        await this.setEffort(opts.effort);
      } catch (error) {
        // The new model may not offer that level; keep the agent's own default.
        this.logger?.debug('acp: effort not applied after model switch', { error: String(error) });
      }
    }
  }

  private async selectModel(model: string): Promise<void> {
    const option = findModelOption(this.configOptions);
    if (this.requireSelectedModel && model === 'default' && !option?.options.some(entry => entry.value === model)) {
      // This host choice delegates back to the model the endpoint selected when the session opened.
      if (!option || !this.initialModel) return;
      model = this.initialModel;
    }
    if (!option) throw new NotSupportedError('switchModel', { supported: false, reason: 'sdk-missing' });
    if (!option.options.some((entry) => entry.value === model)) throw new Error(`The agent does not offer model "${model}"`);
    if (option.currentValue !== model) {
      await this.setConfigValue(option.id, model);
      this.autoReviewDecisionCache.clear();
      this.autoReviewUnavailableNotice.reset();
      this.autoReviewConfirmUndeliveredNotice.reset();
    }
    if (this.requireSelectedModel && this.model !== model) throw new Error(`The agent did not select model "${model}"`);
  }

  async setEffort(effort: Effort): Promise<void> {
    const option = findEffortOption(this.configOptions);
    const mapped = mapEffortValues(option).find((entry) => entry.effort === effort);
    if (!option || !mapped) throw new NotSupportedError('effort', { supported: false, reason: 'sdk-missing' });
    if (option.currentValue !== mapped.value) await this.setConfigValue(option.id, mapped.value);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.reviewMode) return;
    if (mode === 'auto' && !this.capabilities.permissionModes.some((entry) => entry.id === 'auto')) {
      throw new NotSupportedError("permissionMode='auto'", { supported: false, reason: 'sdk-missing' });
    }
    const previousEffective = this.permissionMode;
    this.applyPermissionMode(mode);
    if (!this.initialDirectoryBriefingPending && previousEffective !== this.permissionMode) {
      this.directoryGrantsDirty = true;
    }
    await this.applyAgentMode(mode);
  }

  getPlanMode(): boolean | null {
    const option = findModeOption(this.configOptions);
    const planEntry = mapModeValues(option).find((entry) => entry.mode === 'plan');
    if (!option || !planEntry) return null;
    return option.currentValue === planEntry.value;
  }

  async setPlanMode(enabled: boolean): Promise<void> {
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
        await this.setConfigValue(option.id, planEntry.value);
        this.autoReviewDecisionCache.clear();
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
      await this.setConfigValue(option.id, targetValue);
      this.autoReviewDecisionCache.clear();
    }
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
    // ACP carries user `additionalDirectories` only on session/new, session/resume, and session/load.
    // Refuse live user directory changes when an engine relies on native `additionalDirectories`
    // but cannot resume its session on reload; library-slot-only updates stay in-process.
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
    if (unchanged) return;
    this.extraDirs = normalized;
    this.libraryRoot = nextLibraryRoot;
    this.directoryGeneration += 1;
    this.autoReviewDecisionCache.clear();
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
    this.autoReviewDecisionCache.clear();
    if (!this.initialDirectoryBriefingPending) this.directoryGrantsDirty = true;
  }

  requiresRuntimeRecycleForExtraDirs(): boolean {
    return this.initializeResult.agentCapabilities.sessionCapabilities.additionalDirectories;
  }

  async setVendorOptions(patch: Record<string, unknown>): Promise<void> {
    this.onVendorOptionsChange?.(patch);
    if (patch.orcaRole === 'lead' || patch.orcaRole === 'worker') {
      this.readOrcaDiscoveryBriefing?.()?.onSent();
      this.readOrcaDiscoveryBriefing = undefined;
    }
    if (patch.orcaRole === null) {
      this.readRoleBriefing = undefined;
      this.pendingLegacyRoleBriefing = undefined;
      this.lastDeliveredRoleBriefing = undefined;
      return;
    }
    const roleBriefing = patch.pluginEngineRoleBriefing;
    if (typeof roleBriefing === 'function') {
      this.readRoleBriefing = roleBriefing as OpenAcpSessionOptions['readRoleBriefing'];
    } else if (typeof roleBriefing === 'string' && roleBriefing.trim()) {
      // A serializable RPC applies only to this handle, never the local handoff.
      // A replay carrying a revoked role takes the branch above.
      this.pendingLegacyRoleBriefing = [this.pendingLegacyRoleBriefing, roleBriefing.trim()].filter(Boolean).join('\n\n');
    }
  }

  async getContextUsage(): Promise<ContextUsageData> {
    const { contextTokens, contextWindow } = this.usage;
    if (contextWindow <= 0) {
      throw new NotSupportedError('contextUsage', {
        supported: false,
        reason: 'sdk-missing',
        message: 'This plugin engine has not reported context window usage for the current session yet.',
      });
    }
    const percentage = Math.min(100, (contextTokens / contextWindow) * 100);
    return {
      categories: [],
      totalTokens: contextTokens,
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
            input_tokens: this.lastTurnUsage.inputTokens,
            output_tokens: this.lastTurnUsage.outputTokens,
            cache_creation_input_tokens: this.lastTurnUsage.cacheCreationTokens,
            cache_read_input_tokens: this.lastTurnUsage.cacheReadTokens,
          }
        : null,
    };
  }

  /**
   * AgentSessionHandle: compacts with the agent's own `/compact`, sent as a host turn in this
   * same session, so the agent keeps its conversation and prompt cache. The turn is not shown
   * as a message: the host sees a compacting status, a manual `compact_boundary` and the closing
   * status, all background-scoped like Pi's idle manual compaction.
   *
   * Throws NotSupportedError before doing anything when the agent has not advertised `compact`;
   * the Desktop host then rebuilds the task from its handoff instead. Focus instructions are
   * refused: what an ACP command does with text after it is up to the agent (`agy acp` answers
   * `/compact <message>` as a new request once compacted), so they are never appended.
   */
  async compactSession(instructions?: string, beforeDispatch?: () => Promise<void>): Promise<ManualCompactResult> {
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
    // Nothing to compact before the first turn of a new session; an agent may answer a bare
    // `/compact` there as an ordinary message (agy 1.5.20 does).
    if (this.resumeOutcome === 'new' && this.turnSeq === 0) return { noop: true };
    await beforeDispatch?.();
    this.assertOpenForCompaction();
    this.assertIdleForCompaction();
    return this.runCompaction();
  }

  private assertOpenForCompaction(): void {
    if (this.ended || this.closing || this.connection.closed) throw new Error('ACP session is closed');
  }

  private assertIdleForCompaction(): void {
    if (this.turn || this.pendingPrompts.length > 0 || this.hasBackgroundWork()) {
      throw Object.assign(new Error('Cannot compact while the plugin engine is working'), { code: 'SESSION_RUNNING' });
    }
  }

  /** Waits, only shortly after the session opened, for the agent's first command list. */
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

  private runCompaction(): Promise<ManualCompactResult> {
    // Output the agent wrote between turns is closed off first, as before an ordinary turn.
    this.emit(this.translator.flushPending());
    this.clearBackgroundSegmentClose();
    this.clearInTurnTextIdleClose();
    this.clearOpenToolCap();
    // The context after it is the manual compaction's to report; a later drop or a late signal of
    // it is not another one.
    this.autoCompactBaseline = 0;
    this.latestCompactedContext = 0;
    return new Promise<ManualCompactResult>((resolve, reject) => {
      const turn: ActiveTurn = {
        token: ++this.turnSeq,
        usageReceipts: [],
        allPromptsReportedThought: true,
        permissionTurnId: null,
        contextSelection: this.reportedSelection,
        settled: false,
        cancelTimer: null,
        gate: null,
        compaction: {
          tokensBefore: this.usage.contextTokens > 0 ? this.usage.contextTokens : undefined,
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
      this.turn = turn;
      this.backgroundPermission = null;
      this.resetTurnChangeCaptureState();
      const usageModel = this.model;
      const choices = findModelOption(this.configOptions)?.options.filter(choice => choice.value === usageModel);
      const usagePrice = choices?.length === 1 ? choices[0]?.referencePrice : undefined;
      this.pushCompactionEvent(this.compactionStatus(true));
      this.connection.request('session/prompt', {
        sessionId: this.id,
        prompt: [{ type: 'text', text: `/${ACP_COMPACT_COMMAND}` }],
      }, { timeoutMs: null }).then(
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
    // ACP defines `used` as the tokens now in context. A reading that did not go down is the
    // summarizing request itself (agy 1.5.20 reports that request's size here), not the result,
    // so the size after stays unknown until the agent reports its next turn.
    const tokensAfter = tokensBefore !== undefined && reportedUsed !== undefined && reportedUsed < tokensBefore
      ? reportedUsed
      : undefined;
    if (tokensAfter !== undefined) {
      this.usage = { ...this.usage, contextTokens: tokensAfter };
      this.latestCompactedContext = tokensAfter;
    }
    this.markCompacted(tokensAfter ?? 0, this.usage.contextWindow > 0 ? this.usage.contextWindow : undefined);
    this.pushCompactionEvent({
      type: 'compact_boundary',
      turnScope: 'background',
      data: {
        trigger: 'manual',
        ...(tokensBefore !== undefined ? { preTokens: tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { postTokens: tokensAfter } : {}),
      },
    });
    this.pushCompactionEvent(this.compactionStatus(false));
    compaction.resolve({
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { estimatedTokensAfter: tokensAfter } : {}),
    });
  }

  /** Background-scoped, so the host neither opens nor closes a product turn for it. */
  private compactionStatus(running: boolean): AgentEvent {
    const { contextTokens, contextWindow } = this.usage;
    return {
      type: 'status',
      turnScope: 'background',
      data: {
        status: running ? COMPACTING_STATUS : 'Done',
        isRunning: running,
        ...(running ? { manualCompact: true } : {}),
        // Only a usage the session knows: after a resume nothing is known until a turn reports it,
        // and a window from the compaction itself comes without one (settleCompaction). The task
        // keeps its saved usage instead of being set to zero.
        ...(contextWindow > 0 && contextTokens > 0 ? { contextTokens, contextWindow } : {}),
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

  /**
   * Switches the agent's own mode when it offers one standing for this Cindy mode (`ask` <-> `default`).
   * For Cindy's `auto` mode, an agent that does not declare its own `auto` mode falls back to its
   * `default`/`ask` mode so it leaves `plan`/`acceptEdits` and delegates permission checks to Cindy Auto-Review.
   */
  private async applyAgentMode(mode: PermissionMode): Promise<void> {
    const option = findModeOption(this.configOptions);
    const mappedModes = mapModeValues(option);
    const mapped = mappedModes.find((entry) => entry.mode === mode)
      ?? (mode === 'ask' ? mappedModes.find((entry) => entry.mode === 'default') : undefined)
      ?? (mode === 'default' ? mappedModes.find((entry) => entry.mode === 'ask') : undefined)
      ?? (mode === 'auto'
        ? mappedModes.find((entry) => entry.mode === 'default') ?? mappedModes.find((entry) => entry.mode === 'ask')
        : undefined);
    if (!option || !mapped || option.currentValue === mapped.value) return;
    if (mode === 'plan') this.rememberNonPlanMode();
    await this.setConfigValue(option.id, mapped.value);
    if (mode !== 'plan') this.rememberNonPlanMode();
  }

  /** @internal Apply the host selections after the engine handshake and before the first prompt. */
  async applyInitialSelection(
    model: string | undefined,
    effort: Effort | undefined,
    permissionMode?: PermissionMode,
    planMode?: boolean,
  ): Promise<void> {
    const requestedModel = model?.trim();
    if (requestedModel && requestedModel !== this.model) {
      try {
        await this.setModel(requestedModel);
      } catch (error) {
        const mapped = authAware(error, this.initializeResult);
        if (mapped instanceof AcpAuthRequiredError || mapped instanceof AcpAccountError
          || mapped instanceof AcpNetworkError || error instanceof AcpConnectionClosedError) {
          throw mapped;
        }
        if (this.requireSelectedModel) throw error;
        const modelOption = findModelOption(this.configOptions);
        if (
          this.resumeOutcome === 'new' &&
          requestedModel !== 'default' &&
          !this.model &&
          (!modelOption || modelOption.options.length === 0)
        ) {
          throw new AcpModelCatalogUnavailableError(requestedModel, error);
        }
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
    if (permissionMode === 'auto') {
      await this.setPermissionMode(permissionMode);
    } else if (permissionMode) {
      try {
        await this.applyAgentMode(permissionMode);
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
  }

  /** @internal Called by the connection router. */
  handleNotification(method: string, params: AcpRecord, replay = false): void {
    if (method !== 'session/update' || typeof params.sessionId !== 'string') return;
    const update = asRecord(params.update);
    if (this.hostToolsOnly) {
      if (this.closing || this.ended) return;
      if (update.sessionUpdate === 'subagent_update') {
        if (!replay) this.stopForHostToolsOnlyViolation();
        return;
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        if (!replay && (params.sessionId !== this.id || !this.isApplicationToolCall(update, update.sessionUpdate === 'tool_call_update'))) {
          this.stopForHostToolsOnlyViolation();
        }
        if (replay || this.closing || params.sessionId !== this.id) return;
      }
    }
    if (replay && update.sessionUpdate === 'subagent_update') {
      this.subagents.announce(this.id, params.sessionId, update, true);
      return;
    }
    if (this.subagents.handle(this.id, params.sessionId, update) || params.sessionId !== this.id) return;
    switch (update.sessionUpdate) {
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) this.replaceConfigOptions(update.configOptions);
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
        if (modeId) this.applyCurrentModeUpdate(modeId);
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
      default:
        if (STATE_UPDATES.has(update.sessionUpdate)) return;
        if (this.translator.isRejectedToolUpdate(update)) return;
        if (this.turn?.compaction) {
          // The agent's own compaction turn is not a reply: none of it is shown or saved.
          this.logger?.debug('acp: dropped output of the compaction turn', { update: String(update.sessionUpdate) });
          return;
        }
        this.emit(this.translator.handleUpdate(update));
        if (this.turn) {
          if (update.sessionUpdate === 'agent_message_chunk') {
            const block = asRecord(update.content);
            if (!replay && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              delete this.turn.pendingAutoDenial;
            }
            this.armInTurnTextIdleClose(this.turn);
          } else {
            this.clearInTurnTextIdleClose();
          }
          if (this.observeTurnSpeedUpdate(update)) {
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
        // Progress on a running call may change nothing on screen, yet it proves the agent
        // is still working: it keeps the runtime busy and restarts the open-call quiet bound.
        this.lastBackgroundAt = this.now();
        this.armOpenToolCap();
        this.armBackgroundSegmentClose();
    }
  }

  /** Closes the agent's text / thinking between turns once it pauses (see ACP_BACKGROUND_SEGMENT_IDLE_MS). */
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

  /** Closes an open in-turn text segment after prolonged silence so it persists without ending the turn. */
  private armInTurnTextIdleClose(turn: ActiveTurn): void {
    this.clearInTurnTextIdleClose();
    this.inTurnTextIdleTimer = setTimeout(() => {
      this.inTurnTextIdleTimer = null;
      if (!this.ended && this.turn === turn && !turn.settled && !turn.compaction) {
        this.emit(this.translator.flushPendingText());
      }
    }, ACP_IN_TURN_TEXT_IDLE_MS);
    this.inTurnTextIdleTimer.unref?.();
  }

  private clearInTurnTextIdleClose(): void {
    if (!this.inTurnTextIdleTimer) return;
    clearTimeout(this.inTurnTextIdleTimer);
    this.inTurnTextIdleTimer = null;
  }

  /** @internal Called by the connection router. */
  async handleRequest(method: string, params: AcpRecord, signal: AbortSignal): Promise<unknown> {
    if (method === 'session/request_permission' && (params.sessionId === this.id || this.subagents.get(params.sessionId))) {
      if (this.hostToolsOnly && (this.closing || !this.isApplicationToolCall(params.toolCall, true))) {
        return { outcome: selected(firstOfKind(normalizePermissionOptions(params.options), ['reject_once'])) };
      }
      return { outcome: await this.decidePermission(params, signal) };
    }
    if (!this.hostToolsOnly && method === ACP_ELICITATION_CREATE_METHOD
      && (params.sessionId === undefined || params.sessionId === this.id || this.subagents.get(params.sessionId))) {
      return this.handleElicitation(params, signal);
    }
    // fs/* and terminal/* are not advertised in phase 1.
    throw methodNotFound(method);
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

  private pump(refreshAttempted = false): void {
    if (this.turn || this.ended || this.closing) return;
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
      cancelTimer: null,
      gate: next.gate,
    };
    const firstText = next.blocks.find((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')?.text ?? '';
    const ordinary = !isLeadingSlashCommand(firstText);
    const roleBriefing = ordinary ? this.readRoleBriefing?.() : undefined;
    const discovery = ordinary ? this.readOrcaDiscoveryBriefing?.() : undefined;
    const consumedInitialBriefing = ordinary && Boolean(this.pendingBriefing);
    const refreshText = ordinary && this.durableBriefingRefreshPending ? this.pendingDurableBriefingRefresh : null;
    const consumedDurableRefresh = ordinary && this.durableBriefingRefreshPending
      && (Boolean(refreshText) || this.durableBriefingRefreshResolvedEmpty);
    const deliveredRoleText = [this.pendingLegacyRoleBriefing, roleBriefing?.text]
      .filter((part): part is string => Boolean(part?.trim()))
      .map((part) => part.trim())
      .join('\n\n');
    if (ordinary) {
      const baseBriefing = refreshText ?? this.pendingBriefing;
      const discoveryText = roleBriefing || this.pendingLegacyRoleBriefing || this.getOrcaRole?.() ? undefined : discovery?.text;
      const currentRoleText = this.lastDeliveredRoleBriefing ?? this.getPersistentRoleBriefing?.();
      const restoredRoleText = consumedDurableRefresh
        && !deliveredRoleText
        && this.getOrcaRole?.()
        && currentRoleText
        && !baseBriefing?.includes(currentRoleText)
        ? currentRoleText
        : undefined;
      const hostParts = [baseBriefing, discoveryText, this.pendingLegacyRoleBriefing, roleBriefing?.text, restoredRoleText];
      if (!this.reviewMode) {
        const grantOptions = { bypassPermissions: this.permissionMode === 'bypassPermissions' };
        if (this.initialDirectoryBriefingPending) {
          hostParts.push(formatPluginEngineDirectoryGrants(this.extraDirs, this.writableDirs, this.libraryRoot, grantOptions));
        } else if (this.directoryGrantsDirty) {
          hostParts.push(formatPluginEngineDirectoryGrantsUpdate(this.extraDirs, this.writableDirs, this.libraryRoot, grantOptions));
        } else if (this.compactionDirectoryBriefingPending) {
          hostParts.push(formatPluginEngineDirectoryGrants(this.extraDirs, this.writableDirs, this.libraryRoot, grantOptions));
        }
      }
      const briefing = hostParts.filter((part) => part?.trim()).join('\n\n');
      if (briefing) next.blocks.unshift({ type: 'text', text: defusePluginEngineSlashMentions(briefing, this.commandNames) });
    }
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
    if (turn.permissionTurnId) {
      params._meta = { permissionGate: {
        turnId: turn.permissionTurnId,
        ...(next.gate || this.reviewMode ? { scope: ACP_PERMISSION_GATE_SCOPE } : {}),
      } };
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
    // Only an admitted turn supersedes ongoing background work.
    this.emit(this.translator.flushPending());
    this.clearBackgroundSegmentClose();
    this.clearInTurnTextIdleClose();
    this.clearOpenToolCap();
    this.turn = turn;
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
      } catch { /* The turn was already written, regardless of telemetry. */ }
      if (!ordinary) return;
      this.pendingBriefing = null;
      if (consumedInitialBriefing) this.initialBriefingDelivered = true;
      if (consumedDurableRefresh) {
        this.durableBriefingRefreshPending = false;
        this.durableBriefingRefreshResolvedEmpty = false;
        this.pendingDurableBriefingRefresh = null;
        this.durableBriefingRefreshPromise = null;
        this.publishContextWatermark();
      }
      this.readOrcaDiscoveryBriefing = undefined;
      if (deliveredRoleText) this.lastDeliveredRoleBriefing = deliveredRoleText;
      this.pendingLegacyRoleBriefing = undefined;
      this.initialDirectoryBriefingPending = false;
      this.compactionDirectoryBriefingPending = false;
      this.directoryGrantsDirty = false;
      discovery?.onSent();
      roleBriefing?.onSent();
    });
  }

  private runPrompt(turn: ActiveTurn, params: AcpRecord, allowRecovery: boolean, onSent?: () => void): void {
    this.translator.beginPrompt();
    const usageModel = this.model;
    const choices = findModelOption(this.configOptions)?.options.filter(choice => choice.value === usageModel);
    const usagePrice = choices?.length === 1 ? choices[0]?.referencePrice : undefined;
    this.connection.request('session/prompt', params, { timeoutMs: null, onSent }).then(
      (result) => {
        if (this.turn !== turn) return;
        // Each native prompt reports its own tokens, including one interrupted by verification.
        const usage = normalizeTurnUsage(result);
        const thoughtTokens = normalizeTurnThoughtTokens(result);
        if (usage) {
          this.lastTurnUsage = usage;
          const prior = turn.usage;
          turn.usageReceipts.push({ usage, usageModel, ...(usagePrice && { usagePrice }) });
          turn.usage = prior ? {
            inputTokens: prior.inputTokens + usage.inputTokens,
            outputTokens: prior.outputTokens + usage.outputTokens,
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
        if (!turn.cancelTimer && this.recoverVerification && stopReason === 'end_turn' && this.translator.verificationWarning()) {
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
        if (!turn.cancelTimer && stopReason === 'end_turn' && this.translator.licenseWarning()) {
          // An account failure, not an answer: the pool cools the account and clients explain the license.
          this.finishTurn(turn.token, { error: ACP_ACCOUNT_LICENSE_REQUIRED_MESSAGE, reason: 'acp-auth-required' });
          return;
        }
        const denialSummary = !turn.cancelTimer && !this.closing && (stopReason === 'end_turn' || stopReason === 'cancelled')
          ? turn.pendingAutoDenial : undefined;
        this.finishTurn(turn.token, { stopReason, denialSummary });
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
      // The role may have changed while verification was pending. Do not
      // continue in a runtime that was started without the newly required tools.
      try {
        this.assertOrcaTools();
      } catch (error) {
        this.finishTurn(turn.token, this.errorOutcome(error));
        return;
      }
      // Preserve the native conversation, tool results and the original permission gate.
      this.emit(this.translator.finishVerificationWarning());
      this.runPrompt(turn, { ...params, prompt: [{ type: 'text', text:
        'Account verification succeeded. Continue the interrupted task from the existing conversation. Inspect prior tool results before acting. Never repeat completed actions.' }] }, false);
    } else {
      this.finishTurn(turn.token, outcome === 'cancelled' ? { stopReason: 'cancelled' }
        // Unavailable or unconfirmed (no card for this account): still an account failure, so the
        // pool can move the task and the user sees verification guidance rather than the warning.
        : { error: ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE, reason: 'acp-auth-required' });
    }
  }

  private finishTurn(token: number, outcome: AcpTurnOutcome): void {
    const turn = this.turn;
    if (!turn || turn.token !== token || turn.settled) return;
    turn.settled = true;
    this.clearInTurnTextIdleClose();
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
        : { usageParts: turn.usageReceipts }),
    } : undefined;
    if (turn.compaction) {
      this.backgroundPermission = null;
      this.settleCompaction(turn.compaction, outcome, receipt);
      this.pump();
      if (!this.turn) this.armOpenToolCap();
      return;
    }
    this.backgroundPermission = turn.cancelTimer || 'error' in outcome || outcome.stopReason === 'cancelled' || outcome.stopReason === 'refusal'
      ? null
      : { permissionTurnId: turn.permissionTurnId, gate: turn.gate };
    // Turn-closing events belong to the turn that just ended, so they are not tagged background.
    if (publishFinalStatus) {
      const finalStatus: AgentEvent = {
        type: 'status',
        data: { status: 'running', ...this.generationTiming.statusData(this.usage, finishNow), isRunning: true },
      };
      this.autoReviewAgentText.observe(finalStatus);
      this.queue.push(finalStatus);
    }
    for (const event of this.translator.finish(outcome, receipt, timing)) {
      this.autoReviewAgentText.observe(event);
      this.queue.push(event);
    }
    this.pump();
    // Calls the agent left running continue as background work.
    if (!this.turn) this.armOpenToolCap();
  }

  /** (Re)starts the quiet bound for tool calls left open between turns. */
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
    const classified = error instanceof AcpRpcError ? readAcpCindyError(error.data) : null;
    if (error instanceof AcpRpcError && (error.code === ACP_ERROR_AUTH_REQUIRED || classified?.kind === 'auth-required')) {
      return { error: 'The agent needs you to sign in again.', reason: 'acp-auth-required' };
    }
    if (classified?.kind === 'network-error') {
      const detail = error instanceof AcpRpcError ? error.peerMessage : undefined;
      return {
        error: formatAcpNetworkErrorMessage(classified, detail),
        reason: 'acp-request-failed',
      };
    }
    if (classified) {
      const detail = error instanceof AcpRpcError ? error.peerMessage : undefined;
      return {
        error: detail || (classified.kind === 'usage-limit'
          ? 'The plugin engine account has reached its usage limit.'
          : 'The plugin engine service is currently overloaded.'),
        reason: classified.kind === 'usage-limit' ? 'acp-usage-limit' : 'acp-overloaded',
        signals: acpCindyErrorSignals(classified),
      };
    }
    return { error: error instanceof Error ? error.message : String(error), reason: 'acp-request-failed' };
  }

  private emit(events: readonly AgentEvent[]): void {
    if (events.length === 0) return;
    const background = this.turn === null;
    for (const event of events) {
      const outgoing = background ? { ...event, turnScope: 'background' as const } : event;
      this.autoReviewAgentText.observe(outgoing);
      this.queue.push(outgoing);
    }
    if (!background) return;
    this.lastBackgroundAt = this.now();
    this.armOpenToolCap();
  }

  private emitRunningStatus(now = this.now()): void {
    this.emit([{
      type: 'status',
      data: { status: 'running', ...this.generationTiming.statusData(this.usage, now), isRunning: true },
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
        briefingRefreshPending: this.durableBriefingRefreshPending,
      });
    } catch (error) {
      this.logger?.warn('acp: context watermark observer failed', { error: String(error) });
    }
  }

  private markCompacted(nextUsed: number, nextWindow?: number): void {
    this.peakContextTokens = nextUsed > 0 ? Math.floor(nextUsed) : 0;
    if (nextWindow !== undefined && nextWindow > 0) this.watermarkWindow = nextWindow;
    if (!this.reviewMode && this.refreshDurableBriefing && this.initialBriefingDelivered) {
      this.durableBriefingRefreshPending = true;
      this.durableBriefingRefreshResolvedEmpty = false;
      this.pendingDurableBriefingRefresh = null;
      this.durableBriefingRefreshPromise = null;
      if (this.extraDirs.length > 0 || this.writableDirs.length > 0) {
        this.compactionDirectoryBriefingPending = true;
      }
      void this.prefetchDurableBriefingRefresh();
    }
    this.publishContextWatermark();
  }

  /**
   * Shows a compaction the agent did on its own (`compacted`) as an automatic compaction divider,
   * the same `compact_boundary` the built-in engines report, and keeps the reading the next one
   * counts from. Only a compaction watched live in this session gets a divider (autoCompactBaseline):
   * none for replayed history, the first reading after a resume or a model or thinking switch,
   * the agent's own manual `/compact` (the caller skips that turn), review mode or a closing session.
   * One compaction gets one divider, whatever signals report it (latestCompactedContext).
   */
  private trackAgentContext(used: number, compacted: boolean, replay: boolean): void {
    const reading = Math.floor(used);
    if (replay) {
      this.autoCompactBaseline = 0;
      this.latestCompactedContext = null;
      return;
    }
    const latest = this.latestCompactedContext;
    if (!compacted) {
      // A momentary zero is not a reading (the drop heuristic ignores it too).
      if (reading <= 0) return;
      this.autoCompactBaseline = reading;
      // Only a context that grew past the compacted size can be compacted again; a lower reading is
      // its real size (the one reported with the compaction may be the summarizing request).
      if (latest !== null) this.latestCompactedContext = latest > 0 && reading > latest ? null : reading;
      return;
    }
    const before = this.autoCompactBaseline;
    // Only a reading below the one before is the size after: like agy's manual `/compact`, a
    // reading that did not go down may be the summarizing request itself.
    const dropped = reading > 0 && reading < before;
    if (latest === null && before > 0 && this.contextSelectionPending === 0 && !this.closing && !this.ended) {
      this.emitAutoCompactBoundary(reading === 0 || dropped ? before : undefined, dropped ? reading : undefined);
    }
    // A later signal before the context grows again reports this same compaction (for example a
    // drop followed by `context_compacted`, or the flagged reading sent twice).
    this.latestCompactedContext = latest === null || latest === 0 ? Math.max(reading, 0)
      : reading > 0 ? Math.min(latest, reading) : latest;
    // Unknown after a compaction with no usable reading, so a later drop is not counted twice.
    this.autoCompactBaseline = dropped ? reading : 0;
  }

  private emitAutoCompactBoundary(preTokens: number | undefined, postTokens: number | undefined): void {
    this.logger?.info('acp: the agent compacted its context; showing an automatic compaction divider', {
      sessionId: this.id,
      preTokens: preTokens ?? null,
      postTokens: postTokens ?? null,
      inTurn: this.turn !== null,
    });
    // The open reply and thinking end here, so the divider sits between what came before and after.
    this.emit(this.translator.flushPending());
    this.queue.push({
      type: 'compact_boundary',
      // Mid-turn it stays where it happened in the running turn, as Claude Code's does; between
      // turns it is background work, so the host neither opens nor ends a turn for it. No `done`.
      ...(this.turn ? {} : { turnScope: 'background' as const }),
      data: {
        trigger: 'auto',
        ...(preTokens !== undefined ? { preTokens } : {}),
        ...(postTokens !== undefined ? { postTokens } : {}),
      },
    });
  }

  private prefetchDurableBriefingRefresh(): Promise<void> {
    if (!this.durableBriefingRefreshPending || !this.refreshDurableBriefing || this.reviewMode || this.ended) {
      return Promise.resolve();
    }
    if (this.durableBriefingRefreshPromise) return this.durableBriefingRefreshPromise;
    const promise = Promise.resolve()
      .then(() => this.refreshDurableBriefing!(this.acceptedMcpServers))
      .then((result) => {
        if (!this.durableBriefingRefreshPending || this.ended) return;
        const text = typeof result === 'string' ? result : result.text;
        const skillNames = typeof result === 'string' ? [] : (result.skillCommandNames ?? []);
        for (const name of skillNames) {
          const trimmed = name.trim().replace(/^\/+/, '').toLowerCase();
          if (trimmed) this.commandNames.add(trimmed);
        }
        const trimmedText = text.trim();
        this.pendingDurableBriefingRefresh = trimmedText ? text : null;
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
            this.logger?.info('acp: detected context compaction from usage drop; scheduling durable briefing refresh', {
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
      // A reading taken while compacting is judged when the compaction ends (settleCompaction).
      contextTokens: compaction ? this.usage.contextTokens : used,
      contextWindow: size,
      ...(cost.currency === 'USD' && typeof cost.amount === 'number' ? { costUsd: cost.amount } : {}),
    };
    if (this.turn && !this.turn.compaction) this.emitRunningStatus(now);
  }

  private applyPermissionMode(mode: PermissionMode): void {
    const changed = mode !== this.selectedPermissionMode;
    this.selectedPermissionMode = mode;
    // Modes Cindy cannot enforce for ACP fall back to asking, never to auto-approval.
    // `auto` stays `'ask'` on this fast path and is evaluated via Cindy Auto-Review in decidePermission.
    this.permissionMode = mode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
    if (changed) {
      this.autoReviewDecisionCache.clear();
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
    );
    if (newUserInput) this.autoReviewAgentText.beginUserInput();
    this.currentAutoReviewIntent = normalizeAutoReviewUserIntent(content);
    this.autoReviewIntentInitialized = true;
    this.currentAutoReviewAuthority = nextAuthority ? { ...nextAuthority } : nextAuthority;
    this.autoReviewDecisionCache.clear();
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

  private reviewAutoAction(
    action: ReviewableAction,
    opts?: {
      hostAutoApprove?: boolean;
      hostShortcutOnly?: boolean;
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
        || request.authorizationContext !== (this.currentAutoReviewAuthority ?? undefined)) {
        return Promise.resolve({
          verdict: 'block',
          reason: 'User instructions changed; retry against the current request.',
          policyReason: true,
        });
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
        || this.autoReviewDecisionCache.get(cacheKey) !== pending) {
        return {
          verdict: 'block',
          reason: 'User instructions changed; retry against the latest authorization.',
          policyReason: true,
        };
      }
      if (directoryGeneration !== this.directoryGeneration) {
        return {
          verdict: 'block',
          reason: 'Directory permissions changed; retry with the current scope.',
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

  /**
   * Preserves the real cause of an ACP permission rejection in logs and Cindy's UI notice channel.
   * ACP `session/request_permission` responses only carry an optionId (`reject_once`), so external
   * engines flatten every rejection into "user denied permission". Diagnostics carry
   * host-authored causes and scope flags.
   */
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
    // Compacting runs no tools on the user's behalf, so nothing is put to the user meanwhile.
    if (signal.aborted || this.closing || this.turn?.cancelTimer || this.turn?.compaction) return { outcome: 'cancelled' };
    const options = normalizePermissionOptions(params.options);
    const reject = firstOfKind(options, ['reject_once']);
    const allowOnce = firstOfKind(options, ['allow_once']);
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
      if (!child && this.turn && this.generationTiming.observeToolCall(scopedId, 'failed', this.now())) {
        this.emitRunningStatus();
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
      if (!child && this.turn && this.generationTiming.observeToolCall(scopedId, 'failed', this.now())) {
        this.emitRunningStatus();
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
    // A relative path in a different child cwd cannot be authorized as a path in the root.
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
    const { events, toolCall: nativeCall } = (child?.translator ?? this.translator)
      .noteToolCall(fields ?? { toolCallId: `acp-permission-${randomUUID()}` });
    if (child) this.subagents.tools(child, events);
    else this.emit(events);
    const toolCall = child ? { ...nativeCall, toolCallId: child.taskId + '/' + nativeCall.toolCallId } : nativeCall;
    if (!child && this.turn && this.generationTiming.observeToolCall(toolCall.toolCallId, toolCall.status, this.now())) {
      this.emitRunningStatus();
    }
    const mcpTarget = resolveAcpMcpApprovalTarget(toolCall, this.acceptedMcpServers);
    const rejectDecision = (denialText: string): AcpPermissionOutcome => {
      this.notePermissionRejected(toolCall.toolCallId);
      const settled = (child?.translator ?? this.translator).rejectToolCall(nativeCall.toolCallId, denialText);
      if (child) this.subagents.tools(child, settled);
      else this.emit(settled);
      if (!child && this.turn && this.generationTiming.observeToolCall(toolCall.toolCallId, 'failed', this.now())) {
        this.emitRunningStatus();
      }
      return selected(reject);
    };
    const rejectAutoReview = (reason: string | undefined, policyCause?: string): AcpPermissionOutcome => {
      this.reportPermissionDenial({
        source: 'auto-review', cause: 'MCP_APPROVAL_AUTO_BLOCKED', logLevel: 'info',
        noticeCode: 'MCP_APPROVAL_AUTO_BLOCKED', policyCause,
      });
      if (!child && this.turn && this.turn === permission) {
        // A turn summary can be forwarded outside the tool transcript. Only promote host-authored causes.
        this.turn.pendingAutoDenial = policyCause ? formatPermissionDenial('auto', policyCause)
          : 'Cindy Auto-review blocked a tool call. The failed tool result contains the reason.';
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
    const allowDecision = async (): Promise<AcpPermissionOutcome> => {
      if (!allowOnce) return rejectMissingAllowOption();
      await this.captureBeforeAllowedToolCall(toolCall);
      if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };
      return selected(allowOnce);
    };
    if (this.reviewMode) {
      const allowed = await isAcpReviewToolCallAllowed(toolCall, this.cwd, this.reviewReadGrants);
      if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };
      if (!allowed) {
        this.reportPermissionDenial({
          source: 'system',
          cause: 'review-mode-blocked',
          logLevel: 'info',
        });
        return rejectDecision(formatPermissionDenial('system', 'Read-only review mode does not allow this tool call.'));
      }
      return allowOnce ? selected(allowOnce) : rejectMissingAllowOption();
    }
    if (this.permissionMode === 'bypassPermissions') {
      return allowDecision();
    }
    const input = toolCall.rawInput;
    const hasInputRecord = input !== null && typeof input === 'object' && !Array.isArray(input);
    const requestInput = hasInputRecord ? input as AcpRecord : input === undefined ? {} : { value: input };
    const policyToolName = toolCall.kind && Object.hasOwn(ACP_KIND_POLICY_NAMES, toolCall.kind)
      ? ACP_KIND_POLICY_NAMES[toolCall.kind]
      : undefined;
    const toolName = (gate?.policy ? policyToolName : undefined) ?? acpToolDisplayName(toolCall);
    // The channel must be able to classify the operation and its input before a routine call can run unasked.
    // A shell approval without a command would also leave the channel's destructive-command check blind.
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
    // An IM policy can defer authorization to the normal approval chain, including the
    // owner's review of guest writes. Only explicitly read-only kinds can skip that chain.
    const canRunRoutine = gate?.policy?.origin.kind !== 'im'
      || toolCall.kind === 'read' || toolCall.kind === 'search';
    const turnPolicyForcePrompt = Boolean(
      gate?.policy && (
        (policyToolName && this.policyForcesConfirmation(gate.policy, policyToolName, requestInput))
        || (toolCall.name && toolCall.name !== policyToolName
          && this.policyForcesConfirmation(gate.policy, toolCall.name, requestInput))
        || (!policyToolName && !toolCall.name
          && this.policyForcesConfirmation(gate.policy, acpToolDisplayName(toolCall), requestInput))
      ),
    );
    if (gate?.policy && canRunRoutine && policyToolName && hasInputRecord && requestGate.routine === true
      && !turnPolicyForcePrompt) {
      let writeOutsideAllowedDirs = false;
      let verifiedGeneration: number | undefined;
      if (isAcpWriteToolKind(toolCall.kind)) {
        let verifiedWithin = false;
        // Bind every async realpath check to the directoryGeneration snapshot it verified.
        // If writableDirs changes while an async check is in flight, re-verify against the
        // new snapshot; fail closed (never auto-approve) if generations keep changing.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const checkedGeneration = this.directoryGeneration;
          const writableSnapshot = [...this.writableDirs];
          const within = await isAcpWriteWithinAllowedDirs(
            toolCall,
            this.cwd,
            writableSnapshot,
            this.libraryRoot,
          );
          if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };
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
        if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };
        if (verifiedGeneration === undefined || this.directoryGeneration === verifiedGeneration) {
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
      // Path normalization awaits realpath. A directory grant revoked during that
      // await must not be paired with the old writable roots and a new generation.
      const normalizationGeneration = this.directoryGeneration;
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
      if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };
      if (normalizationGeneration !== this.directoryGeneration) {
        const policyCause = 'Directory permissions changed; retry with the current scope.';
        return rejectAutoReview(policyCause, policyCause);
      }

      const actionToReview = turnPolicyForcePrompt || nonOwnerImAction
        ? toolAutoReviewAction(toolName, reviewInput, undefined, normalizedAction)
        : normalizedAction;

      const decision = await this.reviewAutoAction(actionToReview, {
        hostAutoApprove,
        hostShortcutOnly: !inAutoReview,
        toolDescription: toolCall.title,
      });
      if (signal.aborted || this.closing || this.turn?.cancelTimer) return { outcome: 'cancelled' };

      // Re-check live permission and plan mode after async review (hot-switch invariant).
      const livePermissionMode = this.selectedPermissionMode;
      if (livePermissionMode === 'bypassPermissions') {
        return allowDecision();
      }
      const modeChanged = livePermissionMode !== reviewPermissionMode
        || (inAutoReview && this.getPlanMode() === true);
      if (!modeChanged) {
        if (decision.verdict === 'allow') {
          return allowDecision();
        }
        if (inAutoReview && decision.verdict === 'block') {
          const policyCause = decision.policyReason === true ? decision.reason : undefined;
          return rejectAutoReview(decision.reason, policyCause);
        }
        if (inAutoReview) {
          if (decision.unavailable) this.autoReviewUnavailableNotice.notify(decision);
          autoReviewDecision = decision;
        }
      }
    }

    const resolver = this.resolver;
    if (!resolver) {
      if (autoReviewDecision?.unavailable) this.autoReviewConfirmUndeliveredNotice.notify();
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
    // Desktop indexes pending interactions globally by requestId across sessions.
    const baseRequest: InteractionRequest = {
      kind: 'permission',
      requestId: `acp-permission-${randomUUID()}`,
      toolUseId: toolCall.toolCallId,
      // A gated turn's confirmation goes through the channel's checks, which know tools by these names.
      toolName,
      input: requestInput,
      ...(toolCall.title ? { title: toolCall.title } : {}),
      displayName: acpToolDisplayName(toolCall),
      metadata: {
        ...(toolCall.kind ? { acpToolKind: toolCall.kind } : {}),
        ...(policyToolName ? { acpPolicyToolName: policyToolName } : {}),
        ...(toolCall.name ? { acpReportedToolName: toolCall.name } : {}),
        ...(toolCall.locations?.length ? { acpLocations: toolCall.locations } : {}),
        acpOptions: options.map((option) => ({ name: option.name, kind: option.kind })),
      },
    };
    const request = annotatePermissionRequestForAutoReview(baseRequest, autoReviewDecision);
    const pauseId = request.requestId;
    if (this.turn && this.generationTiming.pauseInteraction(pauseId, this.now())) {
      this.emitRunningStatus();
    }
    try {
      // Stop must answer the agent at once, even while a confirmation card is still open.
      const decision = await untilAborted(resolver(request, controller.signal), controller.signal);
      if (decision === ABORTED || controller.signal.aborted) return { outcome: 'cancelled' };
      if (decision.kind !== 'permission' || decision.behavior !== 'allow') {
        const denialReason = decision.kind === 'permission' ? decision.reason : undefined;
        const isSystemDenial = decision.kind !== 'permission' || isSystemPermissionDenialReason(denialReason);
        if (autoReviewDecision?.unavailable && isSystemDenial) {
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
      return await allowDecision();
    } catch {
      if (controller.signal.aborted) return { outcome: 'cancelled' };
      if (autoReviewDecision?.unavailable) this.autoReviewConfirmUndeliveredNotice.notify();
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
    if (signal.aborted || this.closing || this.turn?.cancelTimer || this.turn?.compaction) return { action: 'cancel' };
    const form = parseAcpElicitationForm(params);
    if (!form) {
      // Reject unsupported modes (e.g. `url`) or schemas with INVALID_PARAMS so the agent can fall back.
      throw new AcpHandlerError(JSONRPC_INVALID_PARAMS, 'Unsupported ACP elicitation form');
    }
    const resolver = this.resolver;
    if (!resolver) return { action: 'cancel' };

    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    signal.addEventListener('abort', forwardAbort, { once: true });
    this.interactionControllers.add(controller);
    const toolCallId = asNonEmptyString(params.toolCallId);
    // Desktop indexes pending interactions globally by requestId across sessions.
    const request: InteractionRequest = {
      kind: 'ask_user_question',
      requestId: `acp-elicitation-${randomUUID()}`,
      ...(toolCallId ? { toolUseId: toolCallId } : {}),
      questions: form.questions,
    };
    const pauseId = request.requestId;
    if (this.turn && this.generationTiming.pauseInteraction(pauseId, this.now())) {
      this.emitRunningStatus();
    }
    try {
      const decision = await untilAborted(resolver(request, controller.signal), controller.signal);
      if (decision === ABORTED || controller.signal.aborted) return { action: 'cancel' };
      const encoded = encodeAcpElicitationResponse(form, decision);
      if (encoded.action === 'accept' && decision.kind === 'ask_user_question') {
        const clarifications = form.fields.flatMap((field) => {
          const answer = decision.answers[field.id] ?? decision.answers[field.questionText];
          return typeof answer === 'string' && answer.trim()
            ? [{ question: field.questionText, answer }]
            : [];
        });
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
    // Only snapshot paths in the tool call being authorized. A path seen solely
    // in an earlier update may already have been edited before this pause.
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
      // A path alone adds no evidence about prior existence. Conflicting diffs
      // cannot prove absence, so only consistently declared creations qualify.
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
    // A path alone cannot establish a baseline once execution has started.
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
      // A failing safety rule cannot become an approval.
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

  private async setConfigValue(configId: string, value: string): Promise<void> {
    // A usage update carries no model id. Don't attribute it while a selection RPC is in flight.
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
              this.replaceConfigOptions(result.configOptions);
              return;
            }
            // Agents that omit the response state still applied the change.
            this.configOptions = this.configOptions.map((option) => option.id === configId ? { ...option, currentValue: value } : option);
            this.generationTiming.setModel(this.model);
            this.refreshCapabilities();
          },
        },
      );
    } finally {
      finish();
    }
  }

  private replaceConfigOptions(raw: unknown[]): void {
    const prevPlanMode = this.getPlanMode();
    const prevModel = this.model;
    this.configOptions = normalizeConfigOptions(raw);
    this.rememberNonPlanMode();
    if (this.getPlanMode() !== prevPlanMode || this.model !== prevModel) {
      this.autoReviewDecisionCache.clear();
    }
    if (this.model !== prevModel) {
      this.generationTiming.setModel(this.model);
    }
    this.refreshCapabilities();
  }

  private applyCurrentModeUpdate(modeId: string): void {
    const option = findModeOption(this.configOptions);
    if (!option || option.currentValue === modeId) return;
    if (!option.options.some((entry) => entry.value === modeId)) return;
    this.configOptions = this.configOptions.map((entry) => entry.id === option.id ? { ...entry, currentValue: modeId } : entry);
    this.rememberNonPlanMode();
    this.autoReviewDecisionCache.clear();
  }

  private buildCapabilities(): Capabilities {
    return buildAcpCapabilities({ ...this.initializeResult, steering: this.steeringOffered }, this.configOptions, this.agentCommands);
  }

  /** `available_commands_update` replaces the agent's command list; `/compact` decides manual compaction. */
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
      this.reportedSelection = selection;
      this.reportedContextWindow = undefined;
      // Another model or thinking level may count the same context differently: not a compaction.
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
    // Only the message's opening text can be a slash invocation: its first text block, the same text
    // the host keeps its notes off (desktop `shouldPrependMobileClientPromptNote`).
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
        if (this.initializeResult.agentCapabilities.promptCapabilities.image && mimeType) {
          const source = await this.readImage(block.path);
          if (remainingImageBytes !== undefined && 4 * Math.ceil(source.byteLength / 3) > remainingImageBytes) {
            throw oversizedImagePrompt();
          }
          const bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
          return { type: 'image', data: bytes.toString('base64'), mimeType: detectSupportedImageMime(bytes) ?? mimeType };
        }
        return { type: 'resource_link', uri: pathToFileURL(block.path).href, name: basename(block.path), ...(mimeType ? { mimeType } : {}) };
      }
      case 'file':
        return { type: 'resource_link', uri: pathToFileURL(block.path).href, name: basename(block.path), ...(block.mimeType ? { mimeType: block.mimeType } : {}) };
      case 'mention':
        if (block.kind === 'agent') return { type: 'text', text: `@${block.name}` };
        return { type: 'resource_link', uri: pathToFileURL(block.path).href, name: block.name };
    }
  }

  private connectionClosedOutcome(info: AcpTransportClosed): AcpTurnOutcome {
    return {
      error: info.hostStopReason === 'plugin-update'
        ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE
        : 'The agent process ended unexpectedly.',
      // Preserve accepted-turn continuation and source recovery classification.
      reason: 'acp-agent-exited',
    };
  }

  private handleConnectionClosed(info: AcpTransportClosed): void {
    if (info.reason !== 'closed-by-client') {
      this.logger?.warn('acp: agent connection ended', { reason: info.reason, ...(info.detail ? { detail: info.detail } : {}) });
    }
    this.discardPendingPrompts();
    const turn = this.turn;
    if (turn) {
      this.finishTurn(turn.token, info.reason === 'closed-by-client'
        ? { stopReason: 'cancelled' }
        : this.connectionClosedOutcome(info));
    } else {
      // Work between turns ends with the connection: keep what the agent already wrote,
      // and mark calls it left running as interrupted.
      this.emit(this.translator.flushPending());
      this.emit(this.translator.settleOpenTools('interrupted'));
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
    this.subagents.close();
    this.ended = true;
    this.generationTiming.dispose();
    this.autoReviewDecisionCache.clear();
    this.notifyReportedModelDetails(undefined);
    this.modelDetailsListener = undefined;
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

/**
 * Compile-time contract: an AcpSession is an AgentSessionHandle for the 'acp' engine kind.
 */
export const asAcpSessionHandle = (session: AcpSession): AgentSessionHandle => session;
