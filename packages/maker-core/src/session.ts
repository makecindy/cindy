import { isOrcaWorkerVendorOptions, ORCA_WORKER_USER_QUESTION_DENIAL } from '@cindy/maker-shared/session-identity';
import { ACP_ACTION_REQUIRED_REASON, readAcpActionRequiredDetails, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import {
  REMOTE_RUN_ENDED_REASON,
  REMOTE_RUN_MANUAL_RECOVERY_REASON,
  buildToolLoopRecoveryNote,
  type ToolLoopRecoverySummary,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  matchSupportedPermissionMode,
  parseOutputLimitDetails,
  type OutputLimitDetails,
} from '@cindy/maker-shared';

import { appendAutoReviewUserIntent, type AutoReviewUserIntent } from './agents/shared/auto-review-decision.js';
import { bindSessionSendOwner, readSessionSendTerminalOwner } from './session-send-terminal.js';
export { markSessionSendTerminal, readSessionSendTerminalStatus } from './session-send-terminal.js';
import { randomUUID } from 'node:crypto';
import { ToolLoopGuard } from './agents/shared/loop-guard.js';
import { AsyncUserQuestions } from './agents/shared/async-user-questions.js';
import {
  ToolLoopMonitor,
  type HardToolLoopVerdict,
  type ToolLoopReviewer,
} from './agents/shared/tool-loop-review.js';
import type { ReviewableAction } from './agents/shared/auto-review.js';
import type { AutoReviewDecision } from './agents/shared/auto-review-decision.js';

import {
  extractNonSecretErrorSignals,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import type { SessionGracefulStopState } from '@cindy/maker-shared/session-activity';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import type { CodexAccountReadRetryIdentity } from './interfaces/auth-adapter.js';
export type { SessionGracefulStopState } from '@cindy/maker-shared/session-activity';
import type {
  Effort,
  PermissionMode,
  AgentKind,
  EngineKind,
  UserMessage,
} from './types/common.js';
import type {
  Capabilities,
  ManualCompactReading,
  ManualCompactResult,
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  ActiveNativeTurn,
  SessionTreeSnapshot,
} from './types/capabilities.js';
import { NotSupportedError } from './types/capabilities.js';
import type {
  AgentEvent,
  AskUserQuestionItem,
  InteractionRequest,
  InteractionDecision,
  RewindCommitOptions,
  RewindCommitResult,
  UsageSnapshot,
  RewindFilesResult,
  SendOrigin,
} from './types/events.js';
import {
  ERROR_DRAIN_COMPLETE,
  isTerminalAgentErrorEvent,
  isTerminalTurnEvent,
  parseToolLoopErrorDetails,
  isTurnWatchdogLivenessEvent,
} from './types/events.js';
import type { ContextUsageData } from './types/context-usage.js';
import type { PiRuntimeCapabilityManifest } from './types/pi-runtime-capabilities.js';
import type {
  AgentMcpServerToolsReport,
  AgentMcpSyncResult,
  AgentSessionHandle,
  ExtraDirsUpdateOptions,
  PiModelSwitchPreview,
  AgentSessionTeardownOptions,
  BackgroundTaskSnapshot,
  SendOptions,
  StartSessionOptions,
  TurnContinuationState,
  TurnContinuationCancellationReason,
} from './agents/base-agent.js';
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  ASYNC_QUESTION_ANSWER,
  SUPERSEDE_ASYNC_QUESTIONS,
  AUTO_REVIEW_USER_INTENT,
  TurnDispatchCancelledError,
  TurnDispatchRejectedError,
  TurnPermissionPolicyUnsupportedError,
  TurnDispatchUnconfirmedError,
} from './agents/base-agent.js';
import type { Logger } from './interfaces/logger.js';

export type SessionStatus = 'active' | 'aborting' | 'closed' | 'error';

export interface PermissionModeState {
  mode: PermissionMode | null;
  generation: number;
}

export type SessionEventListener = (event: AgentEvent) => void;
export type SessionStatusListener = (status: SessionStatus) => void;
export type InteractionRequestListener = (req: InteractionRequest, signal?: AbortSignal) => Promise<InteractionDecision>;

const DEFAULT_TURN_STALL_MS = 45 * 60_000;
const PERSISTENT_TURN_STALL_MS = 24 * 60 * 60_000;

export const STALL_ABORT_RECOVERY_GRACE_MS = 10_000;

export const MANUAL_ABORT_RECOVERY_GRACE_MS = 15_000;
export const EVENT_STREAM_HOLD_MS = 20_000;
const CODEX_BURST_REPEAT_GAP_MS = 2_000;

const GRACEFUL_STOP_CONFIRMATION_TIMEOUT_MS = 5_000;

export const SESSION_CLOSED_MID_TURN_MESSAGE = 'Session closed before the current turn delivered a terminal event';
type SessionCloseOptions = AgentSessionTeardownOptions & { origin?: 'orca-archive' };

export const SESSION_UNAVAILABLE_CODES = [
  'SESSION_CLOSED',
  'SESSION_CLOSING',
  'SESSION_ERROR',
] as const;

export type SessionUnavailableCode = (typeof SESSION_UNAVAILABLE_CODES)[number];

export function createSessionUnavailableError(
  code: SessionUnavailableCode,
  message: string,
): Error & { code: SessionUnavailableCode } {
  const err = new Error(message) as Error & { code: SessionUnavailableCode };
  err.code = code;
  return err;
}

const TURN_STALL_SLICE_MS = 60_000;

const TURN_STALL_SUSPEND_GAP_MS = 30_000;
const TERMINAL_ERROR_DRAIN_GRACE_MS = 250;

function parseTurnStallMs(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_TURN_STALL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TURN_STALL_MS;
  return Math.floor(n);
}

export type SessionStartupPreferences = Readonly<Pick<StartSessionOptions,
  'userPrompt' | 'makerMemoryEnabled' | 'displayReasoning'>>;

export interface SessionOptions {
  vendorOptions?: Readonly<Record<string, unknown>>;
  beforeTurn?: (session: Session, signal?: AbortSignal) => Promise<void>;
  onMcpRequiresRecycle?: (session: Session) => void;
  assertUserInputSupported?: (session: Session, message: UserMessage) => void;
  hostStartupPreferences?: SessionStartupPreferences;
  id: string;
  sessionInstanceId?: string;
  imProjectQuery?: StartSessionOptions['imProjectQuery'];
  agentKind: EngineKind;
  workDir: string;
  projectDir?: string | null;
  workspaceKind?: 'project' | 'dialogue';
  handle: AgentSessionHandle;
  capabilities: Capabilities;
  logger: Logger;
  permissionMode?: PermissionMode;
  resumedFromNativeSession?: boolean;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  turnStallMs?: number;
  eventStreamHoldMs?: number;
  isHostShuttingDown?: () => boolean;
  toolLoopReviewer?: ToolLoopReviewer;
}

function redactFailedToolResult(text: string): string {
  const redacted = redactSensitiveText(text);
  if (redacted === text || text.length > 1024 * 1024) return redacted;
  const diagnostics = (value: string) => extractToolResultDiagnostics(
    value.trimStart().startsWith('<tool_use_error>') ? value : `<tool_use_error>${value}</tool_use_error>`,
  );
  if (diagnostics(redacted)?.errorCode) return redacted;
  const original = diagnostics(text);
  if (original?.ok !== false || !original.errorCode) return redacted;
  return JSON.stringify({ type: 'tool_result_redacted', ...original, isError: true, message: redacted });
}

function redactEventForListeners(event: AgentEvent): AgentEvent {
  if (!event.data || typeof event.data !== 'object') return event;

  const data = event.data as Record<string, unknown>;
  let safeData: Record<string, unknown> | null = null;
  const ensureSafeData = (): Record<string, unknown> => {
    if (!safeData) safeData = { ...data };
    return safeData;
  };
  if (event.type === 'error' && !data.processExit && typeof data.message === 'string') {
    const signals = extractNonSecretErrorSignals(data.message);
    if (data.errorStatus == null && signals.errorStatus !== undefined) {
      ensureSafeData().errorStatus = signals.errorStatus;
    }
    if (data.usageLimit == null && signals.usageLimit) {
      ensureSafeData().usageLimit = true;
    }
  }
  const redactField = (key: string, redact = redactSensitiveText): void => {
    const value = data[key];
    if (typeof value !== 'string') return;
    const redacted = redact(value);
    if (redacted !== value) {
      ensureSafeData()[key] = redacted;
    }
  };
  redactField('message');
  redactField('sdkError');
  redactField('summary');
  if (event.type === 'tool_result_full' && data.isError === true) {
    redactField('fullText', redactFailedToolResult);
  }

  if (
    event.type === 'agent_task_update' &&
    data.status === 'failed' &&
    data.raw &&
    typeof data.raw === 'object'
  ) {
    let nestedChanged = false;
    const redactedRaw = redactNestedStrings(data.raw, () => {
      nestedChanged = true;
    });
    if (nestedChanged) ensureSafeData().raw = redactedRaw;
  }

  if (event.type === 'done' && data.raw && typeof data.raw === 'object') {
    const rawSource = data.raw as Record<string, unknown>;
    let safeRaw: Record<string, unknown> | null = null;
    if (rawSource.error && typeof rawSource.error === 'object') {
      let errorChanged = false;
      const redactedError = redactNestedStrings(rawSource.error, () => {
        errorChanged = true;
      });
      if (errorChanged) safeRaw = { ...rawSource, error: redactedError };
    }
    if (rawSource.status === 'failed' && Array.isArray(rawSource.items)) {
      let itemsChanged = false;
      const redactedItems = redactNestedStrings(rawSource.items, () => {
        itemsChanged = true;
      });
      if (itemsChanged) safeRaw = { ...(safeRaw ?? rawSource), items: redactedItems };
    }
    if (safeRaw) ensureSafeData().raw = safeRaw;
  }

  return safeData ? ({ ...event, data: safeData } as AgentEvent) : event;
}

function redactNestedStrings(value: unknown, onChange: () => void): unknown {
  if (typeof value === 'string') {
    const redacted = redactSensitiveText(value);
    if (redacted !== value) onChange();
    return redacted;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactNestedStrings(item, onChange));
  }
  if (!value || typeof value !== 'object') return value;

  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    copy[key] = redactNestedStrings(child, onChange);
  }
  return copy;
}

export interface SessionSendOptions extends SendOptions {
  resolveAutoReviewUserIntent?: () => Promise<AutoReviewUserIntent | undefined>;
  afterTurnReserved?: () => void | Promise<void>;
  beforeProviderStart?: () => void | Promise<void>;
  onAccepted?: (signal?: AbortSignal) => void | Promise<void>;
  onTurnReserved?: (turnGeneration: number) => void;
  onDispatching?: () => void;
  onProviderDispatch?: () => void;
  onProviderDispatchRejected?: (message?: string) => void;
}

export interface SessionTurnLifecycleObserver {
  onTurnReserved?(generation: number): ((dispatched: boolean) => void) | void;
  onDispatching?(): void;
  beforeProviderStart(turnGeneration: number, signal?: AbortSignal): void | Promise<void>;
  onUndispatched(turnGeneration: number): void | Promise<void>;
  onTerminal(input: {
    turnGeneration: number;
    event: AgentEvent;
    isCurrentGeneration: boolean;
  }): void | Promise<void>;
  onProviderInitiatedTurn?(turnGeneration: number): void;
}

export type SessionSendResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: 'cancelled-before-dispatch' | 'provider-rejected-before-dispatch';
      diagnostic?: TurnDispatchRejectedError['diagnostic'];
      upstreamStatus?: number;
    };

export interface SessionTurnControlSnapshot {
  active: boolean;
  turnGeneration: number | null;
  activeToolCount: number;
  pendingInteractionCount: number;
  gracefulStopState: SessionGracefulStopState;
}

export type SessionGracefulStopResult =
  | { status: 'no-active-turn' }
  | { status: 'unsupported'; reason: 'provider-not-supported' }
  | { status: 'waiting-for-safe-point'; turnGeneration: number }
  | { status: 'requested'; turnGeneration: number }
  | { status: 'unconfirmed'; turnGeneration: number; reason: string };

const MAX_STALL_DIAGNOSTIC_TOOLS = 5;
const SAFE_TOOL_LABEL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ACP_TOOL_KIND_ALLOWLIST: ReadonlySet<string> = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
]);

function safeActiveToolLabel(agentKind: EngineKind, data: Record<string, unknown>): string | null {
  if (agentKind === 'acp' || typeof data.acpKind === 'string') {
    const acpKind = typeof data.acpKind === 'string' ? data.acpKind.trim().toLowerCase() : '';
    return ACP_TOOL_KIND_ALLOWLIST.has(acpKind) ? acpKind : null;
  }
  const toolName = typeof data.toolName === 'string' ? data.toolName.trim() : '';
  if (toolName && SAFE_TOOL_LABEL_RE.test(toolName)) return toolName;
  return null;
}

type TurnControlState = {
  generation: number;
  piPlanTurn: boolean;
  acpPlanTurnId?: string;
  toolLoopMonitor: ToolLoopMonitor | null;
  pendingToolLoop: { toolUseId: string; verdict: HardToolLoopVerdict } | null;
  awaitingToolResultSummaries: Set<string>;
  activeToolIds: Set<string>;
  activeToolLabels: Map<string, string>;
  anonymousActiveTools: number;
  pendingInteractionToolIds: Map<string | null, number>;
  gracefulStopState: SessionGracefulStopState;
  gracefulStopPromise: Promise<SessionGracefulStopResult> | null;
};

type SendReservation = {
  generation: number;
  phase: 'accepting' | 'dispatching';
  accepted: boolean;
  cancelled: boolean;
  abortController: AbortController;
  settled: Promise<SendReservationOutcome>;
  settle(outcome: SendReservationOutcome): void;
  gracefulStopPromise: Promise<SessionGracefulStopResult> | null;
};

type SendReservationOutcome = 'accepted' | 'undispatched' | 'unconfirmed';

function createSendReservation(generation: number): SendReservation {
  let resolveSettled!: (outcome: SendReservationOutcome) => void;
  const settled = new Promise<SendReservationOutcome>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    generation,
    phase: 'accepting',
    accepted: false,
    cancelled: false,
    abortController: new AbortController(),
    settled,
    settle: resolveSettled,
    gracefulStopPromise: null,
  };
}

function capabilitiesForRemoteHandle(base: Capabilities, handle: AgentSessionHandle): Capabilities {
  const overrides: Partial<Capabilities> = {};
  let changed = false;
  if (base?.rewind?.supported && typeof handle.commitRewindFiles !== 'function') {
    overrides.rewind = {
      supported: false,
      reason: 'platform-limited',
      message: 'Update Cindy on the computer running the agent to rewind this task',
    };
    changed = true;
  }
  if (base?.extraDirs?.supported && typeof handle.setExtraDirs !== 'function') {
    overrides.extraDirs = {
      supported: false,
      reason: 'platform-limited',
      message: 'Update Cindy on the computer running the agent to change extra directories',
    };
    changed = true;
  }
  if (base?.writableDirs?.supported && typeof handle.setWritableDirs !== 'function') {
    overrides.writableDirs = {
      supported: false,
      reason: 'platform-limited',
      message: 'Update Cindy on the computer running the agent to change writable directories',
    };
    changed = true;
  }
  if (base?.manualCompact?.supported && typeof handle.compactSession !== 'function') {
    overrides.manualCompact = {
      supported: false,
      reason: 'platform-limited',
      message: 'Update Cindy on the computer running the agent to compact this task',
    };
    changed = true;
  }
  return changed ? { ...base, ...overrides } : base;
}

export class Session {
  readonly hostStartupPreferences?: SessionStartupPreferences;
  readonly id: string;
  readonly instanceId: string;
  readonly agentKind: EngineKind;
  private get eventSource(): AgentKind | undefined {
    return this.agentKind === 'acp' ? undefined : this.agentKind;
  }
  readonly workDir: string;
  readonly imProjectQuery?: StartSessionOptions['imProjectQuery'];
  readonly projectDir?: string | null;
  readonly workspaceKind?: 'project' | 'dialogue';
  private readonly initialCapabilities: Capabilities;
  get capabilities(): Capabilities {
    const base = this.agentKind === 'acp'
      ? this.handle.negotiatedCapabilities ?? this.initialCapabilities
      : this.initialCapabilities;
    return this.agentDeviceId ? capabilitiesForRemoteHandle(base, this.handle) : base;
  }

  getPluginEngineCommandNames(): readonly string[] {
    return this.handle.getPluginEngineCommandNames?.() ?? [];
  }
  hasAcceptedMcpServer(name: string): boolean | undefined {
    return this.handle.hasAcceptedMcpServer?.(name);
  }
  readonly remoteHostId: string | null;
  readonly agentDeviceId: string | null;
  readonly resumedFromNativeSession: boolean;

  private readonly handle: AgentSessionHandle;
  private readonly logger: Logger;
  private readonly toolLoopReviewer: ToolLoopReviewer | undefined;
  private toolLoopUserIntent: AutoReviewUserIntent | undefined;
  private pendingToolLoopRecovery: ToolLoopRecoverySummary | null = null;
  private permissionModeStateValue: PermissionModeState;
  private permissionModeChangeChain: Promise<void> = Promise.resolve();
  private permissionModeChangesInFlight = 0;
  private planModeGeneration = 0;
  private completedPiPlanTurnGeneration: number | null = null;
  private planModeChangesInFlight = 0;
  private externalPermissionModeChangeChain: Promise<void> = Promise.resolve();
  private externalPermissionModeChangesInFlight = 0;
  private readonly hostTurnLeases = new Set<Promise<void>>();
  private readonly eventListeners = new Set<SessionEventListener>();
  private readonly runtimeRecoveryListeners = new Set<SessionEventListener>();
  private readonly statusListeners = new Set<SessionStatusListener>();
  private interactionListener: InteractionRequestListener | null = null;
  private turnLifecycleObserver: SessionTurnLifecycleObserver | null = null;
  private unsolicitedTurnGeneration: number | null = null;
  private providerInitiatedTurnRevision = 0;
  private steerAcceptedGeneration: number | null = null;
  private status: SessionStatus = 'active';
  private closePromise: Promise<void> | null = null;
  private terminationStarted = false;
  private readonly isHostShuttingDown: () => boolean;
  private runtimeInitiatedClose = false;
  private eventLoopStarted = false;
  private terminalEventObservedGeneration: number | null = null;
  private terminalEventObservedKind: 'done' | 'error' | null = null;
  private terminalEventObservedErrorMessage: string | null = null;
  private terminalEventObservedErrorSignals: {
    reason?: string;
    sdkError?: string;
    errorStatus?: number;
    toolLoop?: import('./types/events.js').ToolLoopErrorDetails;
    outputLimit?: OutputLimitDetails;
    actionRequired?: AcpActionRequiredDetails;
    codexErrorInfo?: string;
  } | null = null;
  private lastObservedTerminalGeneration: number | null = null;
  private lastObservedTerminalKind: 'done' | 'error' | null = null;
  private terminalObservedDuringReservation: {
    kind: 'done' | 'error';
    message: string | null;
    signals: {
      reason?: string;
      sdkError?: string;
      errorStatus?: number;
    } | null;
  } | null = null;
  private terminalErrorDrainGeneration: number | null = null;
  private terminalErrorDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private sendReservation: SendReservation | null = null;
  private unacceptedSendGeneration: number | null = null;
  private eventLoopAwaiting = false;
  private eventLoopEnded = false;
  private readonly observedTerminalEvents = new WeakSet<AgentEvent>();
  private readonly terminalEventWaiters = new Map<AgentEvent, () => void>();
  private holdableFanOutEvent: AgentEvent | null = null;
  private pendingEventStreamHold: {
    source: AgentEvent;
    followUps: Promise<readonly AgentEvent[]>;
  } | null = null;
  private releaseEventStreamHoldWait: (() => void) | null = null;
  private eventStreamHoldFence = false;
  private readonly eventStreamHoldMs: number;
  private inFlightSendOwnsBlockedWait = false;
  private lastResolvedInFlightSend = false;
  private insideProviderSendSync = false;
  private staleTerminalQueuedGeneration: number | null = null;
  private pendingPriorGeneration: number | null = null;
  private sawCurrentTurnRunningGeneration: number | null = null;
  private currentTurnOrigin: SendOrigin | null = null;
  private currentTurnAttemptToken: number | null = null;
  private readonly turnStallMs: number;
  private readonly hasExplicitTurnStallMs: boolean;
  private readonly projectImportWaits = new Set<{ generation: number; deadline: number }>();
  private armedTurnStallMs = 0;
  private turnStallTimer: ReturnType<typeof setTimeout> | null = null;
  private turnStallDiagnosticState = 'idle';
  private turnStallLastDiagnosticAt = 0;
  private turnStallRemainingMs = 0;
  private turnStallSliceStartedAt = 0;
  private turnStallSliceMs = 0;
  private turnStallLastActivityAt = 0;
  private pendingInteractions = 0;
  private lastEventAt = 0;
  private turnGeneration = 0;
  private abortRecoveryScheduledFor: number | null = null;
  private abortRecoveryEpoch = 0;
  private abortRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private providerTerminalObservedGeneration: number | null = null;
  private lastEventType: string | null = null;
  private turnControlState: TurnControlState | null = null;
  private readonly asyncUserQuestions: AsyncUserQuestions;

  private readonly beforeTurn?: (session: Session, signal?: AbortSignal) => Promise<void>;
  private readonly onMcpRequiresRecycle?: (session: Session) => void;
  private readonly assertUserInputSupported?: (session: Session, message: UserMessage) => void;
  private pendingMcpSyncGeneration: number | null = null;
  private appliedMcpSyncGeneration = 0;
  private mcpSyncInFlight = false;
  private mcpSyncChain: Promise<void> = Promise.resolve();
  private lastMcpSyncResult: AgentMcpSyncResult = { status: 'unchanged' };

  private orcaQuestionReleaseNoticePending = false;
  private readonly questionVendorOptions: { orcaRole: unknown; orcaRemoteWorker: unknown };

  constructor(opts: SessionOptions) {
    this.questionVendorOptions = {
      orcaRole: opts.vendorOptions?.orcaRole,
      orcaRemoteWorker: opts.vendorOptions?.orcaRemoteWorker,
    };
    this.beforeTurn = opts.beforeTurn;
    this.onMcpRequiresRecycle = opts.onMcpRequiresRecycle;
    this.assertUserInputSupported = opts.assertUserInputSupported;
    this.hostStartupPreferences = opts.hostStartupPreferences
      ? Object.freeze({ ...opts.hostStartupPreferences }) : undefined;
    this.id = opts.id;
    this.instanceId = opts.sessionInstanceId ?? generateSessionId();
    this.agentKind = opts.agentKind;
    this.workDir = opts.workDir;
    this.imProjectQuery = opts.imProjectQuery;
    this.projectDir = opts.projectDir;
    this.workspaceKind = opts.workspaceKind;
    this.handle = opts.handle;
    this.initialCapabilities = opts.capabilities;
    this.remoteHostId = opts.remoteHostId ?? null;
    this.agentDeviceId = opts.agentDeviceId ?? null;
    this.resumedFromNativeSession = opts.resumedFromNativeSession === true;
    this.logger = opts.logger.child(`s:${this.id}`);
    this.permissionModeStateValue = {
      mode: opts.permissionMode ?? null,
      generation: 0,
    };
    this.hasExplicitTurnStallMs =
      opts.turnStallMs !== undefined
      || (process.env.XDT_SESSION_TURN_STALL_MS !== undefined && process.env.XDT_SESSION_TURN_STALL_MS !== '');
    this.turnStallMs =
      opts.turnStallMs ?? parseTurnStallMs(process.env.XDT_SESSION_TURN_STALL_MS);
    this.eventStreamHoldMs = opts.eventStreamHoldMs ?? EVENT_STREAM_HOLD_MS;
    this.isHostShuttingDown = opts.isHostShuttingDown ?? (() => false);
    this.toolLoopReviewer = opts.toolLoopReviewer;
    this.asyncUserQuestions = new AsyncUserQuestions({
      currentOrigin: () => this.currentTurnOrigin,
      isActive: (generation) => this.status === 'active' && !this.terminationStarted
        && generation === this.turnGeneration,
      isLateAnswer: (generation) => generation !== this.turnGeneration || !this.handle.isTurnRunning?.()
        || !this.capabilities.sameTurnSteer.supported,
      resolve: (request) => this.interactionListener!(request),
      deliver: async (text, signal, requestId, displayText, origin, autoReviewText, attachments, channelReply) => {
        if (this.asyncQuestionAnswerDispatcher) {
          const answerOrigin = channelReply?.origin ?? origin;
          return attachments?.length
            ? this.asyncQuestionAnswerDispatcher(text, signal, requestId, displayText, answerOrigin, attachments)
            : this.asyncQuestionAnswerDispatcher(text, signal, requestId, displayText, answerOrigin);
        }
        const imageBlocks = (attachments ?? []).map((img) => ({
          type: 'image' as const,
          path: img.url || img.path,
          mimeType: img.mimeType,
          ...(img.pathOrigin ? { pathOrigin: img.pathOrigin } : {}),
        }));
        const options = {
          signal,
          [ASYNC_QUESTION_ANSWER]: true as const,
          [AUTO_REVIEW_SOURCE_CONTENT]: imageBlocks.length
            ? [...(autoReviewText ? [{ type: 'text' as const, text: autoReviewText }] : []), ...imageBlocks]
            : autoReviewText,
        };
        const payload: UserMessage | string = imageBlocks.length
          ? {
              type: 'user',
              content: [
                ...(text ? [{ type: 'text' as const, text }] : []),
                ...imageBlocks,
              ],
            }
          : text;
        if (this.handle.isTurnRunning?.()) {
          try { await this.steer(payload, options); return; } catch (error) {
            if (!/has no active turn to steer/.test(String(error))) throw error;
          }
        }
        if (signal.aborted) return;
        let cancel: (() => void) | undefined;
        try {
          const result = await this.send(payload, channelReply ? {
            ...options, origin: channelReply.origin, onDispatching: () => { cancel = channelReply.onDispatching(); },
          } : options);
          if (!result.accepted) throw new Error('Async question answer was not accepted');
        } catch (error) { cancel?.(); throw error; }
      },
      dismiss: (requestId, reason, withdrawalReason) => this.fanOutEvent({
        type: 'interaction_dismissed', data: { requestId, reason, resolvedAs: 'deny', ...(withdrawalReason ? { withdrawalReason } : {}) }, source: this.eventSource,
      }),
      reportError: () => this.fanOutEvent({ type: 'error', source: this.eventSource,
        data: { message: 'Async question answer delivery failed.', isTerminal: false } }),
    });

    this.handle.setInteractionResolver((req, signal) => {
      if (req.kind === 'ask_user_question' && this.blocksOrcaUserQuestions()) {
        return Promise.resolve({ kind: 'ask_user_question' as const, answers: {}, dismissed: true });
      }
      if (req.kind === 'ask_user_question' && req.delivery === 'async' && this.interactionListener) {
        this.asyncUserQuestions.ask(req.questions, this.turnGeneration, req.requestId);
        return Promise.resolve({ kind: 'ask_user_question' as const, answers: {}, dismissed: true });
      }
      return this.runHostInteraction(req, async () => {
        if (!this.interactionListener) {
          this.logger.warn('interaction request received but no listener attached, denying', { kind: req.kind, requestId: req.requestId });
          if (req.kind === 'ask_user_question') {
            return { kind: 'ask_user_question', answers: {}, dismissed: true };
          }
          if (req.kind === 'plan_review') {
            return { kind: 'plan_review', behavior: 'deny', reason: 'no_listener_attached', dismissed: true };
          }
          return { kind: req.kind, behavior: 'deny', reason: 'no_listener_attached' } as InteractionDecision;
        }
        return await (signal ? this.interactionListener(req, signal) : this.interactionListener(req));
      });
    });
  }

  getTurnGeneration(): number {
    return this.turnGeneration;
  }

  getProviderInitiatedTurnRevision(): number {
    return this.providerInitiatedTurnRevision;
  }

  getObservedCurrentTurnTerminal(): {
    kind: 'none' | 'done' | 'error';
    generation?: number;
    message?: string;
    reason?: string;
    sdkError?: string;
    errorStatus?: number;
    toolLoop?: import('./types/events.js').ToolLoopErrorDetails;
    outputLimit?: OutputLimitDetails;
    actionRequired?: AcpActionRequiredDetails;
    codexErrorInfo?: string;
  } {
    if (
      this.turnGeneration <= 0 ||
      this.terminalEventObservedGeneration !== this.turnGeneration ||
      this.terminalEventObservedKind == null
    ) {
      return { kind: 'none' };
    }
    if (this.terminalEventObservedKind === 'error') {
      return {
        kind: 'error',
        generation: this.turnGeneration,
        ...(this.terminalEventObservedErrorMessage
          ? { message: redactSensitiveText(this.terminalEventObservedErrorMessage) }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.reason
          ? { reason: this.terminalEventObservedErrorSignals.reason }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.sdkError
          ? { sdkError: redactSensitiveText(this.terminalEventObservedErrorSignals.sdkError) }
          : {}),
        ...(typeof this.terminalEventObservedErrorSignals?.errorStatus === 'number'
          ? { errorStatus: this.terminalEventObservedErrorSignals.errorStatus }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.actionRequired
          ? { actionRequired: this.terminalEventObservedErrorSignals.actionRequired }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.toolLoop
          ? { toolLoop: this.terminalEventObservedErrorSignals.toolLoop }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.outputLimit
          ? { outputLimit: this.terminalEventObservedErrorSignals.outputLimit }
          : {}),
        ...(this.terminalEventObservedErrorSignals?.codexErrorInfo
          ? { codexErrorInfo: this.terminalEventObservedErrorSignals.codexErrorInfo }
          : {}),
      };
    }
    return { kind: 'done', generation: this.turnGeneration };
  }

  private readRedactedTerminalErrorSnapshot(listenerEvent: AgentEvent): {
    message: string | null;
    signals: {
      reason?: string;
      sdkError?: string;
      errorStatus?: number;
      toolLoop?: import('./types/events.js').ToolLoopErrorDetails;
      outputLimit?: OutputLimitDetails;
      actionRequired?: AcpActionRequiredDetails;
      codexErrorInfo?: string;
    } | null;
  } {
    const errorData = (listenerEvent.data ?? null) as {
      message?: unknown;
      reason?: unknown;
      sdkError?: unknown;
      errorStatus?: unknown;
      toolLoop?: unknown;
      outputLimit?: unknown;
      actionRequired?: unknown;
      codexErrorInfo?: unknown;
    } | null;
    const errorMessage = errorData?.message;
    const signals: {
      reason?: string;
      sdkError?: string;
      errorStatus?: number;
      toolLoop?: import('./types/events.js').ToolLoopErrorDetails;
      outputLimit?: OutputLimitDetails;
      actionRequired?: AcpActionRequiredDetails;
      codexErrorInfo?: string;
    } = {};
    if (typeof errorData?.reason === 'string' && errorData.reason.length > 0) {
      signals.reason = errorData.reason;
      if (signals.reason === ACP_ACTION_REQUIRED_REASON) {
        signals.actionRequired = readAcpActionRequiredDetails(errorData.actionRequired);
      }
    }
    if (typeof errorData?.sdkError === 'string' && errorData.sdkError.length > 0) {
      signals.sdkError = redactSensitiveText(errorData.sdkError);
    }
    if (typeof errorData?.errorStatus === 'number' && Number.isFinite(errorData.errorStatus)) {
      signals.errorStatus = errorData.errorStatus;
    }
    const toolLoop = parseToolLoopErrorDetails(errorData?.toolLoop);
    if (toolLoop) signals.toolLoop = toolLoop;
    const outputLimit = parseOutputLimitDetails(errorData?.outputLimit);
    if (outputLimit) signals.outputLimit = outputLimit;
    if (typeof errorData?.codexErrorInfo === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(errorData.codexErrorInfo)) {
      signals.codexErrorInfo = errorData.codexErrorInfo;
    }
    return {
      message: typeof errorMessage === 'string' && errorMessage.length > 0 ? errorMessage : null,
      signals:
        signals.reason ||
        signals.sdkError ||
        signals.errorStatus !== undefined ||
        signals.toolLoop ||
        signals.outputLimit ||
        signals.codexErrorInfo
          ? signals
          : null,
    };
  }

  private rememberReservationWindowPriorTerminal(
    event: AgentEvent,
    listenerEvent: AgentEvent,
  ): void {
    if (event.type === 'error') {
      const snapshot = this.readRedactedTerminalErrorSnapshot(listenerEvent);
      this.terminalObservedDuringReservation = {
        kind: 'error',
        message: snapshot.message,
        signals: snapshot.signals,
      };
      return;
    }
    if (event.type !== 'done') return;
    if (this.terminalObservedDuringReservation?.kind === 'error') return;
    this.terminalObservedDuringReservation = {
      kind: 'done',
      message: null,
      signals: null,
    };
  }

  private consumeReservationWindowPriorTerminal(): {
    kind: 'done' | 'error';
    message: string | null;
    signals: {
      reason?: string;
      sdkError?: string;
      errorStatus?: number;
      toolLoop?: import('./types/events.js').ToolLoopErrorDetails;
      outputLimit?: OutputLimitDetails;
      actionRequired?: AcpActionRequiredDetails;
    } | null;
  } | null {
    const snapshot = this.terminalObservedDuringReservation;
    this.terminalObservedDuringReservation = null;
    return snapshot;
  }

  private asyncQuestionAnswerDispatcher?: (
    text: string,
    signal: AbortSignal,
    requestId: string,
    displayText: string,
    origin: SendOrigin | null,
    attachments?: import('./types/events.js').AskUserQuestionImageAttachment[],
  ) => Promise<void>;

  setAsyncQuestionAnswerDispatcher(
    dispatch: (
      text: string,
      signal: AbortSignal,
      requestId: string,
      displayText: string,
      origin: SendOrigin | null,
      attachments?: import('./types/events.js').AskUserQuestionImageAttachment[],
    ) => Promise<void>,
  ): void {
    this.asyncQuestionAnswerDispatcher = dispatch;
  }

  submitAsyncQuestionAnswer(requestId: string, decision: InteractionDecision): Promise<boolean> {
    return this.asyncUserQuestions.submit(requestId, decision);
  }

  dismissAsyncQuestionsForUserInput(): void { this.asyncUserQuestions.expire('superseded'); }

  hasPendingAsyncQuestions(): boolean {
    return this.asyncUserQuestions.hasPending();
  }

  manageAsyncUserQuestions(input: { action: 'list' } | { action: 'withdraw'; request_ids: string[]; reason: string }) {
    if (this.getStatus() !== 'active' || this.terminationStarted) throw new Error('No active question session');
    return input.action === 'list'
      ? { questions: this.asyncUserQuestions.list() }
      : { results: this.asyncUserQuestions.withdraw(input.request_ids, input.reason) };
  }

  async send(message: UserMessage | string, opts?: SessionSendOptions): Promise<SessionSendResult> {
    const pending = this.asyncUserQuestions.snapshot();
    const result = await this.dispatchSend(message, opts, false);
    if (result.accepted && opts?.[SUPERSEDE_ASYNC_QUESTIONS] && !opts[ASYNC_QUESTION_ANSWER]) this.asyncUserQuestions.expire('superseded', pending);
    return result;
  }

  async sendHostTurnContinuation(
    message: UserMessage | string,
    opts?: SessionSendOptions,
  ): Promise<SessionSendResult> {
    return this.dispatchSend(message, opts, true);
  }

  private async dispatchSend(
    message: UserMessage | string,
    opts: SessionSendOptions | undefined,
    allowRetirementContinuation: boolean,
  ): Promise<SessionSendResult> {
    const {
      afterTurnReserved,
      beforeProviderStart,
      onAccepted,
      onDispatching,
      onProviderDispatch,
      onProviderDispatchRejected,
      onTurnReserved,
      resolveAutoReviewUserIntent,
      ...handleOpts
    } = opts ?? {};
    const cancelledBeforeReservation = (): SessionSendResult | null =>
      handleOpts.signal?.aborted === true
        ? { accepted: false, reason: 'cancelled-before-dispatch' }
        : null;
    const alreadyCancelled = cancelledBeforeReservation();
    if (alreadyCancelled !== null) return alreadyCancelled;
    while (this.hostTurnLeases.size > 0) {
      if (await this.waitForGateOrAbort(Promise.all([...this.hostTurnLeases]), handleOpts.signal)) {
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      }
    }
    while (this.externalPermissionModeChangesInFlight > 0) {
      if (await this.waitForGateOrAbort(this.externalPermissionModeChangeChain, handleOpts.signal)) {
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      }
    }
    while (this.permissionModeChangesInFlight > 0) {
      if (await this.waitForGateOrAbort(this.permissionModeChangeChain, handleOpts.signal)) {
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      }
    }
    const msg: UserMessage = typeof message === 'string'
      ? { type: 'user', content: message }
      : message;
    this.logger.debug('send', summarizeUserMessage(msg));
    this.ensureActive();
    if (this.retirementRequested
      && (this.retirementContinuationGeneration !== this.turnGeneration
        || !allowRetirementContinuation)) {
      throw createSessionUnavailableError(
        'SESSION_CLOSING', `Session ${this.id} is closing`,
      );
    }
    if (this.terminalErrorDrainGeneration !== null) {
      throw this.createSessionRunningError();
    }
    if (this.currentTurnAttemptToken !== null && !this.isTurnRunning()) {
      throw this.createSessionRunningError();
    }
    if (this.isTurnRunning()) {
      throw this.createSessionRunningError();
    }
    if (this.sendReservation !== null) {
      throw this.createSessionRunningError();
    }
    const previousTurnGeneration = this.turnGeneration;
    const previousProviderTerminalObservedGeneration = this.providerTerminalObservedGeneration;
    const previousSawCurrentTurnRunningGeneration = this.sawCurrentTurnRunningGeneration;
    const previousTerminalObservation = {
      generation: this.terminalEventObservedGeneration,
      kind: this.terminalEventObservedKind,
      message: this.terminalEventObservedErrorMessage,
      signals: this.terminalEventObservedErrorSignals
        ? { ...this.terminalEventObservedErrorSignals }
        : null,
    };
    this.turnGeneration += 1;
    if (
      previousTurnGeneration > 0 &&
      this.terminalEventObservedGeneration !== previousTurnGeneration
    ) {
      this.pendingPriorGeneration = previousTurnGeneration;
    } else {
      this.pendingPriorGeneration = null;
    }
    const reservedTurnGeneration = this.turnGeneration;
    const reservation = createSendReservation(reservedTurnGeneration);
    this.sendReservation = reservation;
    this.unacceptedSendGeneration = reservedTurnGeneration;
    this.terminalObservedDuringReservation = null;
    let releaseReservation: ((dispatched: boolean) => void) | void = undefined;
    const cleanupExternalAbort = this.attachExternalCancellation(reservation, handleOpts.signal);
    let originInstalled = false;
    let turnDispatched = false;
    let dispatchConfirmedUndispatched = false;
    let observedCancelledTerminal = false;
    let dispatchUnconfirmed = false;
    let previousTurnOrigin: SendOrigin | null = null;
    let previousTurnAttemptToken: number | null = null;
    const turnLifecycleObserver = this.turnLifecycleObserver;
    let turnLifecyclePrepared = false;
    const finishCancelledBeforeDispatch = (): SessionSendResult | null => {
      if (!reservation.cancelled && !this.terminationStarted && this.sendReservation === reservation) return null;
      if (this.sendReservation === reservation) this.sendReservation = null;
      if (this.unacceptedSendGeneration === reservedTurnGeneration) {
        this.unacceptedSendGeneration = null;
      }
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    };
    try {
      releaseReservation = turnLifecycleObserver?.onTurnReserved?.(reservedTurnGeneration);
      onTurnReserved?.(reservedTurnGeneration);
      const cancelledBeforePreparation = finishCancelledBeforeDispatch();
      if (cancelledBeforePreparation !== null) return cancelledBeforePreparation;
      if (afterTurnReserved) {
        await afterTurnReserved();
        const cancelled = finishCancelledBeforeDispatch();
        if (cancelled !== null) return cancelled;
      }
      while (
        this.pendingMcpSyncGeneration !== null
        && this.pendingMcpSyncGeneration > this.appliedMcpSyncGeneration
      ) {
        const targetGeneration = this.pendingMcpSyncGeneration;
        let syncResult: AgentMcpSyncResult;
        try {
          syncResult = this.handle.syncMcpServers
            ? await this.handle.syncMcpServers({ signal: reservation.abortController.signal })
            : (this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' });
        } catch (error) {
          const cancelled = finishCancelledBeforeDispatch();
          if (cancelled !== null) return cancelled;
          this.logger.warn('pre-turn MCP hot-mount sync failed; continuing with existing tools', {
            generation: targetGeneration,
            error: String(error),
          });
          syncResult = { status: 'unsupported' };
        }
        const cancelledAfterMcpSync = finishCancelledBeforeDispatch();
        if (cancelledAfterMcpSync !== null && syncResult.status !== 'synced') return cancelledAfterMcpSync;
        this.appliedMcpSyncGeneration = Math.max(this.appliedMcpSyncGeneration, targetGeneration);
        if (this.pendingMcpSyncGeneration !== null && this.pendingMcpSyncGeneration <= this.appliedMcpSyncGeneration) {
          this.pendingMcpSyncGeneration = null;
        }
        this.lastMcpSyncResult = syncResult;
        if (cancelledAfterMcpSync !== null) return cancelledAfterMcpSync;
        if (syncResult.status === 'requires-recycle' && this.canResumeAfterClose()) {
          this.onMcpRequiresRecycle?.(this);
          throw createSessionUnavailableError(
            'SESSION_CLOSING',
            `Session ${this.id} is recycling to apply updated MCP configuration`,
          );
        }
      }
      if (this.beforeTurn) {
        try {
          await this.beforeTurn(this, reservation.abortController.signal);
        } catch (error) {
          const cancelled = finishCancelledBeforeDispatch();
          if (cancelled !== null) return cancelled;
          throw error;
        }
      }
      const cancelledAfterReservation = finishCancelledBeforeDispatch();
      if (cancelledAfterReservation !== null) return cancelledAfterReservation;
      this.assertUserInputSupported?.(this, msg);
      const remotePolicyMode = handleOpts.turnPermissionPolicy && this.agentDeviceId && this.agentKind === 'acp'
        ? this.permissionModeStateValue.mode ?? 'ask' : null;
      if (remotePolicyMode && this.handle.negotiatedCapabilities?.turnPermissionPolicy?.supported?.supported === false) {
        throw new TurnPermissionPolicyUnsupportedError(this.agentKind, remotePolicyMode);
      }
      this.handle.validateSendOptions?.(handleOpts);
      if (turnLifecycleObserver) {
        try {
          await turnLifecycleObserver.beforeProviderStart(
            reservedTurnGeneration,
            reservation.abortController.signal,
          );
        } catch (error) {
          const cancelled = finishCancelledBeforeDispatch();
          if (cancelled !== null) return cancelled;
          throw error;
        }
        turnLifecyclePrepared = true;
      }
      const cancelledAfterPreparation = finishCancelledBeforeDispatch();
      if (cancelledAfterPreparation !== null) return cancelledAfterPreparation;
      if (beforeProviderStart) await beforeProviderStart();
      const cancelledBeforeAcceptance = finishCancelledBeforeDispatch();
      if (cancelledBeforeAcceptance !== null) return cancelledBeforeAcceptance;
      await onAccepted?.(reservation.abortController.signal);
      this.ensureActive();
      const cancelledAfterAcceptance = finishCancelledBeforeDispatch();
      if (cancelledAfterAcceptance !== null) return cancelledAfterAcceptance;
      const autoReviewSourceContent = handleOpts[AUTO_REVIEW_SOURCE_CONTENT] ?? msg.content;
      if (resolveAutoReviewUserIntent) {
        const intent = await resolveAutoReviewUserIntent();
        if (intent !== undefined) handleOpts[AUTO_REVIEW_USER_INTENT] = intent;
        const cancelledAfterAuthorization = finishCancelledBeforeDispatch();
        if (cancelledAfterAuthorization !== null) return cancelledAfterAuthorization;
      }
      reservation.phase = 'dispatching';
      previousTurnOrigin = this.currentTurnOrigin;
      this.currentTurnOrigin = handleOpts.origin ?? null;
      if (this.terminalErrorDrainGeneration === null) {
        this.terminalEventObservedGeneration = null;
        this.terminalEventObservedKind = null;
        this.terminalEventObservedErrorMessage = null;
        this.terminalEventObservedErrorSignals = null;
      }
      previousTurnAttemptToken = this.currentTurnAttemptToken;
      this.currentTurnAttemptToken =
        typeof handleOpts.turnAttemptToken === 'number' ? handleOpts.turnAttemptToken : null;
      originInstalled = true;
      this.startEventLoopIfNeeded();
      try {
        this.beginTurnControl(reservedTurnGeneration, handleOpts.planMode);
        onDispatching?.();
        try {
          turnLifecycleObserver?.onDispatching?.();
        } catch (error) {
          dispatchConfirmedUndispatched = true;
          throw error;
        }
        this.insideProviderSendSync = true;
        const previousLoopIntent = this.toolLoopUserIntent;
        const loopIntent = appendAutoReviewUserIntent(previousLoopIntent, autoReviewSourceContent, handleOpts);
        try {
          this.toolLoopUserIntent = loopIntent;
          const providerOptions = bindSessionSendOwner({
            ...handleOpts,
            [AUTO_REVIEW_SOURCE_CONTENT]: autoReviewSourceContent,
            signal: reservation.abortController.signal,
          }, reservedTurnGeneration, () => {
            if (reservedTurnGeneration !== this.turnGeneration) return undefined;
            return this.terminalEventObservedGeneration === reservedTurnGeneration
              && this.unsolicitedTurnGeneration !== reservedTurnGeneration ? 'settled' : 'unsettled';
          });
          onProviderDispatch?.();
          const runtimeSlashInput = isRuntimeSlashInput(msg.content, this.handle);
          const releaseNotice = this.orcaQuestionReleaseNoticePending
            && !handleOpts.toolsDisabled && !runtimeSlashInput;
          const recoverySummary = !runtimeSlashInput ? this.pendingToolLoopRecovery : null;
          const recoveryNote = recoverySummary ? buildToolLoopRecoveryNote(recoverySummary) : null;
          const outbound: UserMessage = releaseNotice ? {
            ...msg,
            content: [
              ...(typeof msg.content === 'string' ? [{ type: 'text' as const, text: msg.content }] : msg.content),
              { type: 'text', text: '[Cindy host policy] Your Orca Worker assignment has ended. The earlier restriction on user questions has ended. This notice carries no user instruction or permission.' },
            ],
          } : msg;
          await this.handle.send(
            recoveryNote ? withToolLoopRecoveryNote(outbound, recoveryNote) : outbound,
            providerOptions,
          );
          if (recoverySummary && this.pendingToolLoopRecovery === recoverySummary) this.pendingToolLoopRecovery = null;
          if (releaseNotice) this.orcaQuestionReleaseNoticePending = false;
        } catch (error) {
          if (this.toolLoopUserIntent === loopIntent) this.toolLoopUserIntent = previousLoopIntent;
          throw error;
        } finally {
          this.insideProviderSendSync = false;
        }
      } catch (e) {
        if (e instanceof TurnDispatchRejectedError) {
          dispatchConfirmedUndispatched = true;
          onProviderDispatchRejected?.(e.message);
          if (e instanceof TurnDispatchCancelledError) {
            if (e.terminalEvent) {
              if (!this.sendReservation) this.sendReservation = reservation;
              await this.waitForObservedTerminalEvent(e.terminalEvent);
              observedCancelledTerminal =
                this.observedTerminalEvents.has(e.terminalEvent) &&
                this.terminalEventObservedGeneration === reservedTurnGeneration;
            }
            return { accepted: false, reason: 'cancelled-before-dispatch' };
          }
          if (remotePolicyMode && !reservation.cancelled) {
            const unsupported = new TurnPermissionPolicyUnsupportedError(this.agentKind, remotePolicyMode);
            if (e.message === unsupported.message) throw unsupported;
          }
          return {
            accepted: false,
            reason: reservation.cancelled ? 'cancelled-before-dispatch' : 'provider-rejected-before-dispatch',
            ...(!reservation.cancelled && e.diagnostic ? { diagnostic: e.diagnostic } : {}),
            ...(!reservation.cancelled && e.upstreamStatus !== undefined
              ? { upstreamStatus: e.upstreamStatus }
              : {}),
          };
        }
        if (e instanceof TurnDispatchUnconfirmedError) throw e;
        if (reservation.cancelled) {
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        }
        throw e;
      }
      if (reservation.cancelled && (this.terminationStarted || this.closePromise)) {
        throw new TurnDispatchUnconfirmedError(
          `Session ${this.id} terminated before provider acceptance could be reconciled`,
        );
      }
      turnDispatched = true;
      reservation.accepted = true;
      this.unacceptedSendGeneration = null;
      this.armTurnStallWatchdog();
      return { accepted: true };
    } catch (e) {
      if (this.sendReservation === reservation) {
        this.sendReservation = null;
      }
      if (this.unacceptedSendGeneration === reservedTurnGeneration) {
        this.unacceptedSendGeneration = null;
      }
      if (e instanceof TurnDispatchUnconfirmedError) {
        dispatchUnconfirmed = true;
        if (originInstalled && !turnDispatched) {
          this.currentTurnOrigin = previousTurnOrigin;
          this.currentTurnAttemptToken = previousTurnAttemptToken;
          this.turnGeneration = previousTurnGeneration;
          this.pendingPriorGeneration = null;
          originInstalled = false;
        }
        await this.closeFromRuntime();
      }
      throw e;
    } finally {
      cleanupExternalAbort();
      if (this.sendReservation === reservation) {
        this.sendReservation = null;
      }
      if (this.unacceptedSendGeneration === reservedTurnGeneration) {
        this.unacceptedSendGeneration = null;
      }
      if (!turnDispatched) {
        if (originInstalled) {
          this.currentTurnOrigin = previousTurnOrigin;
          this.currentTurnAttemptToken = previousTurnAttemptToken;
          originInstalled = false;
          if (!dispatchConfirmedUndispatched) {
            this.armTerminalErrorDrain(previousTurnGeneration);
          }
        }
        this.retireAbortRecoveryForGeneration(reservedTurnGeneration);
        if (observedCancelledTerminal) {
          this.terminalObservedDuringReservation = null;
          this.pendingPriorGeneration = null;
        } else {
          this.turnGeneration = previousTurnGeneration;
          if (this.providerTerminalObservedGeneration === reservedTurnGeneration) {
            this.providerTerminalObservedGeneration = previousProviderTerminalObservedGeneration;
          }
          if (this.sawCurrentTurnRunningGeneration === reservedTurnGeneration) {
            this.sawCurrentTurnRunningGeneration = previousSawCurrentTurnRunningGeneration;
          }
          const reservationWindowTerminal = this.consumeReservationWindowPriorTerminal();
          if (
            !dispatchUnconfirmed &&
            reservationWindowTerminal &&
            previousTurnGeneration > 0
          ) {
            this.terminalEventObservedGeneration = previousTurnGeneration;
            this.terminalEventObservedKind = reservationWindowTerminal.kind;
            this.terminalEventObservedErrorMessage = reservationWindowTerminal.message;
            this.terminalEventObservedErrorSignals = reservationWindowTerminal.signals;
          } else {
            this.terminalEventObservedGeneration = previousTerminalObservation.generation;
            this.terminalEventObservedKind = previousTerminalObservation.kind;
            this.terminalEventObservedErrorMessage = previousTerminalObservation.message;
            this.terminalEventObservedErrorSignals = previousTerminalObservation.signals;
          }
          this.lastObservedTerminalGeneration = this.terminalEventObservedGeneration;
          this.lastObservedTerminalKind = this.terminalEventObservedKind;
          if (
            this.terminalEventObservedKind === 'error' &&
            typeof this.terminalEventObservedGeneration === 'number' &&
            this.terminalEventObservedGeneration > 0
          ) {
            this.armTerminalErrorDrain(this.terminalEventObservedGeneration);
          }
          if (
            previousTurnGeneration > 0 &&
            this.terminalEventObservedGeneration !== previousTurnGeneration
          ) {
            this.pendingPriorGeneration = previousTurnGeneration;
          } else {
            this.pendingPriorGeneration = null;
          }
        }
      } else {
        this.terminalObservedDuringReservation = null;
      }
      try {
        releaseReservation?.(turnDispatched);
      } catch (error) {
        this.logger.warn('turn reservation observer cleanup failed', {
          turnGeneration: reservedTurnGeneration,
          error: String(error),
        });
      }
      if (turnLifecyclePrepared && !turnDispatched) {
        try {
          await turnLifecycleObserver?.onUndispatched(reservedTurnGeneration);
        } catch (error) {
          this.logger.warn('turn lifecycle undispatched cleanup failed', {
            turnGeneration: reservedTurnGeneration,
            error: String(error),
          });
        }
      }
      if (!turnDispatched) this.clearTurnControl(reservedTurnGeneration);
      reservation.settle(
        turnDispatched ? 'accepted' : dispatchUnconfirmed ? 'unconfirmed' : 'undispatched',
      );
      this.finishRetirementIfSettled();
    }
  }

  async steer(
    message: UserMessage | string,
    opts?: SendOptions & Pick<SessionSendOptions, 'beforeProviderStart' | 'onProviderDispatch'>,
  ): Promise<void> {
    const msg: UserMessage = typeof message === 'string'
      ? { type: 'user', content: message }
      : message;
    const pendingQuestions = this.asyncUserQuestions.snapshot();
    this.logger.debug('steer', summarizeUserMessage(msg));
    this.ensureActive();
    if (!this.capabilities.sameTurnSteer.supported) {
      throw new NotSupportedError('sameTurnSteer', this.capabilities.sameTurnSteer);
    }
    if (!this.handle.isTurnRunning?.()) {
      throw new Error(`Session ${this.id} has no active turn to steer`);
    }
    this.assertUserInputSupported?.(this, msg);
    const steerTurnGeneration = this.getTurnGeneration();
    const autoReviewSourceContent = opts?.[AUTO_REVIEW_SOURCE_CONTENT] ?? msg.content;
    const { beforeProviderStart, onProviderDispatch, ...handleOpts } = opts ?? {};
    if (beforeProviderStart) {
      await beforeProviderStart();
      this.ensureActive();
    }
    if (this.getTurnGeneration() !== steerTurnGeneration || !this.handle.isTurnRunning?.()) {
      throw new Error(`Session ${this.id} has no active turn to steer`);
    }
    this.startEventLoopIfNeeded();
    const previousSteerGeneration = this.steerAcceptedGeneration;
    this.steerAcceptedGeneration = steerTurnGeneration;
    const previousLoopIntent = this.toolLoopUserIntent;
    const loopIntent = appendAutoReviewUserIntent(previousLoopIntent, autoReviewSourceContent, handleOpts);
    try {
      this.toolLoopUserIntent = loopIntent;
      const payload = withSteerContextNote(msg, this.handle);
      onProviderDispatch?.();
      await this.handle.steer(payload, { ...handleOpts, [AUTO_REVIEW_SOURCE_CONTENT]: autoReviewSourceContent });
      if (opts?.[SUPERSEDE_ASYNC_QUESTIONS] && !opts[ASYNC_QUESTION_ANSWER]) this.asyncUserQuestions.expire('superseded', pendingQuestions);
    } catch (error) {
      if (this.getTurnGeneration() === steerTurnGeneration && this.toolLoopUserIntent === loopIntent) {
        this.toolLoopUserIntent = previousLoopIntent;
      }
      if (this.steerAcceptedGeneration === steerTurnGeneration) {
        this.steerAcceptedGeneration = previousSteerGeneration;
      }
      throw error;
    }
  }

  cancelPendingSend(): boolean {
    const reservation = this.sendReservation;
    if (!reservation || reservation.accepted || reservation.phase !== 'accepting') return false;
    this.cancelSendReservation(reservation);
    return true;
  }

  async abort(): Promise<void> {
    if (this.status === 'closed') return;
    if (this.status === 'error') return;
    this.releaseEventStreamHold();
    const abortGeneration = this.turnGeneration;
    this.cancelSendReservation(this.sendReservation);
    this.clearTurnStallWatchdog();
    this.scheduleAbortRecoveryCheck(MANUAL_ABORT_RECOVERY_GRACE_MS, 'manual-abort');
    this.setStatus('aborting');
    try {
      const aborting = this.handle.abort();
      this.settleHostTurnContinuation(abortGeneration);
      await aborting;
    } finally {
      this.releaseSendReservationIfObserved();
      if (this.status === 'aborting') {
        this.setStatus('active');
      }
      if (
        this.turnGeneration === abortGeneration &&
        this.providerTerminalObservedGeneration === abortGeneration &&
        !this.isTurnRunning() &&
        !this.hasUnsettledTurn()
      ) {
        this.retireAbortRecoveryForGeneration(abortGeneration);
      }
      this.settleHostTurnContinuation(abortGeneration);
    }
  }

  wasStopRejected(): boolean {
    return this.handle.wasStopRejected?.() ?? false;
  }

  getTurnControlSnapshot(): SessionTurnControlSnapshot {
    const control = this.turnControlState;
    if (!control) {
      return {
        active: false,
        turnGeneration: null,
        activeToolCount: 0,
        pendingInteractionCount: 0,
        gracefulStopState: 'none',
      };
    }
    return {
      active: true,
      turnGeneration: control.generation,
      activeToolCount: control.activeToolIds.size + control.anonymousActiveTools,
      pendingInteractionCount: [...control.pendingInteractionToolIds.values()]
        .reduce((sum, count) => sum + count, 0),
      gracefulStopState: control.gracefulStopState,
    };
  }

  reconcileStaleIdleTurnBoundary(): boolean {
    if (this.status !== 'active' || this.isTurnRunning()) return false;
    const control = this.turnControlState;
    if (!control) return false;
    this.clearTurnControl(control.generation);
    this.currentTurnOrigin = null;
    this.currentTurnAttemptToken = null;
    this.clearTurnStallWatchdog();
    this.cancelAbortRecovery();
    this.clearTerminalErrorDrain();
    return true;
  }

  async requestGracefulStop(): Promise<SessionGracefulStopResult> {
    const reservation = this.sendReservation;
    if (reservation) return this.requestGracefulStopForReservation(reservation);
    const control = this.turnControlState;
    if (!control || control.generation !== this.turnGeneration || !this.isHandleTurnRunning()) {
      return { status: 'no-active-turn' };
    }
    if (!this.handle.requestGracefulStop) {
      return { status: 'unsupported', reason: 'provider-not-supported' };
    }
    if (control.gracefulStopPromise) return control.gracefulStopPromise;
    if (control.gracefulStopState === 'requested') {
      return { status: 'requested', turnGeneration: control.generation };
    }
    if (control.gracefulStopState === 'unconfirmed') {
      return {
        status: 'unconfirmed',
        turnGeneration: control.generation,
        reason: 'provider-did-not-confirm',
      };
    }
    if (!this.isGracefulStopSafePoint(control)) {
      control.gracefulStopState = 'waiting-for-safe-point';
      return { status: 'waiting-for-safe-point', turnGeneration: control.generation };
    }
    return this.issueGracefulStop(control);
  }

  private requestGracefulStopForReservation(
    reservation: SendReservation,
  ): Promise<SessionGracefulStopResult> {
    if (reservation.gracefulStopPromise) return reservation.gracefulStopPromise;
    this.cancelSendReservation(reservation);
    const control = this.turnControlState;
    if (control?.generation === reservation.generation) control.gracefulStopState = 'requesting';

    const result = this.waitForSendReservationSettlement(reservation).then(async (outcome) => {
      const currentControl = this.turnControlState;
      if (outcome === 'undispatched') {
        if (currentControl?.generation === reservation.generation) {
          currentControl.gracefulStopState = 'requested';
        }
        return { status: 'requested', turnGeneration: reservation.generation } as const;
      }
      if (outcome === 'unconfirmed' || outcome === 'timeout') {
        if (currentControl?.generation === reservation.generation) {
          currentControl.gracefulStopState = 'unconfirmed';
        }
        return {
          status: 'unconfirmed',
          turnGeneration: reservation.generation,
          reason: outcome === 'timeout'
            ? 'provider-acceptance-timeout'
            : 'provider-acceptance-unconfirmed',
        } as const;
      }

      if (
        !currentControl ||
        currentControl.generation !== reservation.generation ||
        !this.isHandleTurnRunning()
      ) {
        return { status: 'requested', turnGeneration: reservation.generation } as const;
      }
      if (!this.handle.requestGracefulStop) {
        return { status: 'unsupported', reason: 'provider-not-supported' } as const;
      }
      if (!this.isGracefulStopSafePoint(currentControl)) {
        currentControl.gracefulStopState = 'waiting-for-safe-point';
        return {
          status: 'waiting-for-safe-point',
          turnGeneration: currentControl.generation,
        } as const;
      }
      return this.issueGracefulStop(currentControl);
    });
    reservation.gracefulStopPromise = result;
    return result;
  }

  private waitForSendReservationSettlement(
    reservation: SendReservation,
  ): Promise<SendReservationOutcome | 'timeout'> {
    return new Promise((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve('timeout');
      }, GRACEFUL_STOP_CONFIRMATION_TIMEOUT_MS);
      (timeout as unknown as { unref?: () => void }).unref?.();
      void reservation.settled.then((outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(outcome);
      });
    });
  }

  async stopBackgroundTask(taskId: string): Promise<void> {
    if (this.status === 'closed' || this.status === 'error') return;
    if (!this.handle.stopBackgroundTask) {
      throw new NotSupportedError('stopBackgroundTask', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.stopBackgroundTask(taskId);
  }

  async resumeBackgroundTask(taskId: string, message: string, childId?: string,
    assertWriteAuthority?: () => void): Promise<void> {
    if (this.status === 'closed' || this.status === 'error') {
      throw new NotSupportedError('resumeBackgroundTask', { supported: false, reason: 'not-implemented' });
    }
    if (!this.handle.resumeBackgroundTask) {
      throw new NotSupportedError('resumeBackgroundTask', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.resumeBackgroundTask(taskId, message, childId, assertWriteAuthority);
  }

  listBackgroundTasks(): BackgroundTaskSnapshot[] {
    if (this.status === 'closed' || this.status === 'error') return [];
    return this.handle.listBackgroundTasks?.() ?? [];
  }

  findBackgroundTaskOutputFile(taskId: string): string | undefined {
    if (this.status === 'closed' || this.status === 'error') return undefined;
    if (this.handle.findBackgroundTaskOutputFile) {
      return this.handle.findBackgroundTaskOutputFile(taskId);
    }
    return this.listBackgroundTasks().find((task) => task.taskId === taskId)?.outputFile;
  }

  hasPendingHostOperation(): boolean {
    if (this.status === 'closed' || this.status === 'error') return false;
    return this.handle.hasPendingHostOperation?.() ?? false;
  }

  canResumeAfterClose(): boolean {
    return this.handle.canResumeAfterClose?.() ?? this.agentKind !== 'acp';
  }

  isRuntimeRefreshRequested(): boolean {
    return this.handle.isRuntimeRefreshRequested?.() ?? false;
  }

  onRuntimeRefreshRequest(listener: () => void): () => void {
    return this.handle.onRuntimeRefreshRequest?.(listener) ?? (() => {});
  }

  async hasLiveBackgroundWork(): Promise<boolean> {
    if (this.status === 'closed' || this.status === 'error') return false;
    const probe = this.handle.hasLiveBackgroundWork;
    if (!probe) return false;
    try {
      return await probe.call(this.handle);
    } catch (error) {
      this.logger.warn('hasLiveBackgroundWork probe failed; treating runtime as busy', { error: String(error) });
      return true;
    }
  }

  countPendingWakeContinuations(): number {
    if (this.status === 'closed' || this.status === 'error') return 0;
    return this.handle.countPendingWakeContinuations?.() ?? 0;
  }

  isAwaitingBackgroundTasks(): boolean {
    return this.status === 'active' && this.handle.isAwaitingBackgroundTasks?.() === true;
  }

  beginTurnContinuationWait(continuationId?: number): TurnContinuationState | null {
    if (this.status === 'closed' || this.status === 'error') return null;
    if (continuationId === undefined) return null;
    return this.handle.beginTurnContinuationWait?.(continuationId) ?? null;
  }

  onTurnContinuationChange(
    listener: (continuationId: number, state: TurnContinuationState, reason?: TurnContinuationCancellationReason) => void,
  ): () => void {
    return this.handle.onTurnContinuationChange?.(listener) ?? (() => undefined);
  }

  getTurnContinuationCancellationReason(continuationId: number): TurnContinuationCancellationReason | undefined {
    if (this.status === 'closed' || this.status === 'error') return undefined;
    return this.handle.getTurnContinuationCancellationReason?.(continuationId);
  }

  hasStartedClosing(): boolean {
    return this.terminationStarted;
  }

  wasClosedByRuntime(): boolean {
    return this.runtimeInitiatedClose;
  }

  private closeFromRuntime(crashMessage?: string): Promise<void> {
    if (!this.terminationStarted && this.status !== 'closed') this.runtimeInitiatedClose = true;
    return this.beginClose({ reason: 'navigation' }, crashMessage);
  }

  close(opts?: SessionCloseOptions): Promise<void> {
    return this.beginClose(opts ?? { reason: 'navigation' });
  }

  private beginClose(teardown: SessionCloseOptions, crashMessage?: string): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.status === 'closed') return Promise.resolve();

    this.terminationStarted = true;
    this.resolveTerminalEventWaiters();
    this.asyncUserQuestions.expire('session_closed');
    this.releaseEventStreamHold();
    this.turnControlState?.toolLoopMonitor?.dispose();
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const closing = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    this.closePromise = closing;
    void this.performClose(teardown, crashMessage).then(resolve, reject);
    return closing;
  }

  async closeAfterCurrentTurn(opts?: { failureEvent?: () => AgentEvent }): Promise<'closed' | 'deferred'> {
    this.retirementRequested = true;
    if (!this.retirementFailureEvent && opts?.failureEvent) {
      const createEvent = opts.failureEvent;
      const generation = this.turnGeneration;
      this.retirementFailureEvent = () => ({
        ...createEvent(),
        runtimeRecovery: true,
        sessionInstanceId: this.instanceId,
        sessionTurnGeneration: generation,
      });
    }
    if (this.hasUnsettledTurn() || this.sendReservation !== null
      || this.hostTurnLeases.size > 0
      || this.retirementContinuationGeneration === this.turnGeneration) {
      return 'deferred';
    }
    await this.close();
    return 'closed';
  }

  private retirementRequested = false;
  private retirementContinuationGeneration: number | null = null;
  private retirementFailureEvent: (() => AgentEvent) | undefined;

  claimHostTurnContinuation(generation: number): void {
    if (this.terminationStarted || generation !== this.turnGeneration
      || this.terminalEventObservedGeneration !== generation) return;
    this.retirementContinuationGeneration = generation;
  }

  settleHostTurnContinuation(generation: number): void {
    if (generation !== this.turnGeneration || this.retirementContinuationGeneration !== generation) return;
    this.retirementContinuationGeneration = null;
    this.finishRetirementIfSettled();
  }

  private hasUnsettledTurn(): boolean {
    return this.turnControlState?.generation === this.turnGeneration
      && this.terminalEventObservedGeneration !== this.turnGeneration;
  }

  private finishRetirementIfSettled(): void {
    if (this.terminationStarted) return;
    if (this.retirementRequested) {
      if (this.hasUnsettledTurn()
        || this.sendReservation !== null || this.hostTurnLeases.size > 0
        || this.retirementContinuationGeneration === this.turnGeneration) return;
      void this.close().catch((error) => {
        this.logger.warn('runtime retirement close failed', { error: String(error) });
      });
      return;
    }
    this.flushPendingMcpSyncIfSettled();
  }

  private isSettledForMcpSync(): boolean {
    return this.status === 'active'
      && !this.terminationStarted
      && !this.closePromise
      && !this.retirementRequested
      && !this.isTurnRunning()
      && !this.hasUnsettledTurn()
      && this.sendReservation === null
      && this.hostTurnLeases.size === 0
      && this.retirementContinuationGeneration !== this.turnGeneration
      && !this.hasPendingHostOperation();
  }

  private flushPendingMcpSyncIfSettled(): void {
    if (
      this.mcpSyncInFlight
      || this.pendingMcpSyncGeneration === null
      || this.pendingMcpSyncGeneration <= this.appliedMcpSyncGeneration
      || !this.isSettledForMcpSync()
    ) return;
    const generation = this.pendingMcpSyncGeneration;
    void this.syncMcpServers(generation, { autoRecycle: true }).catch((error) => {
      this.logger.warn('deferred MCP hot-mount sync failed', {
        generation,
        error: String(error),
      });
    });
  }

  async syncMcpServers(
    generation: number,
    opts?: { signal?: AbortSignal; autoRecycle?: boolean },
  ): Promise<AgentMcpSyncResult | { status: 'deferred' }> {
    if (this.status !== 'active' || this.terminationStarted || this.closePromise || this.retirementRequested) {
      return { status: 'unsupported' };
    }
    this.pendingMcpSyncGeneration = Math.max(this.pendingMcpSyncGeneration ?? 0, generation);
    if (this.mcpSyncInFlight) {
      await this.mcpSyncChain;
      if (this.appliedMcpSyncGeneration >= generation) return this.lastMcpSyncResult;
      if (this.status !== 'active' || this.terminationStarted || this.closePromise || this.retirementRequested) {
        return { status: 'unsupported' };
      }
    }
    if (!this.isSettledForMcpSync()) {
      return { status: 'deferred' };
    }
    const releaseLease = this.acquireTurnLease();
    this.mcpSyncInFlight = true;
    let resolveChain!: () => void;
    this.mcpSyncChain = new Promise<void>((resolve) => {
      resolveChain = resolve;
    });
    let result: AgentMcpSyncResult = { status: 'unchanged' };
    try {
      while (
        this.pendingMcpSyncGeneration !== null
        && this.pendingMcpSyncGeneration > this.appliedMcpSyncGeneration
        && this.status === 'active'
        && !this.terminationStarted
        && !this.retirementRequested
      ) {
        const target = this.pendingMcpSyncGeneration;
        try {
          result = this.handle.syncMcpServers
            ? await this.handle.syncMcpServers(opts?.signal ? { signal: opts.signal } : undefined)
            : (this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' });
        } catch (error) {
          this.logger.warn('MCP hot-mount sync threw', {
            generation: target,
            error: String(error),
          });
          result = this.canResumeAfterClose() ? { status: 'requires-recycle' } : { status: 'unsupported' };
        }
        this.appliedMcpSyncGeneration = Math.max(this.appliedMcpSyncGeneration, target);
        this.lastMcpSyncResult = result;
        if (this.pendingMcpSyncGeneration !== null && this.pendingMcpSyncGeneration <= this.appliedMcpSyncGeneration) {
          this.pendingMcpSyncGeneration = null;
        }
        if (result.status === 'requires-recycle') break;
      }
      if (result.status === 'requires-recycle' && opts?.autoRecycle && this.canResumeAfterClose()) {
        this.onMcpRequiresRecycle?.(this);
      }
      return result;
    } finally {
      this.mcpSyncInFlight = false;
      resolveChain();
      releaseLease();
    }
  }

  closeIfIdle(): Promise<boolean> {
    if (!this.isIdleForRuntimeRecycling()) return Promise.resolve(false);
    return this.close().then(() => true);
  }

  private isIdleForRuntimeRecycling(): boolean {
    if (this.status !== 'active' || this.closePromise || this.isTurnRunning() || this.hasUnsettledTurn()
      || this.retirementContinuationGeneration === this.turnGeneration
      || this.hasPendingHostOperation()) {
      return false;
    }
    try {
      if (this.listBackgroundTasks().length > 0 || this.countPendingWakeContinuations() > 0) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  private async performClose({ origin, ...teardown }: SessionCloseOptions, crashMessage?: string): Promise<void> {
    let closeSucceeded = false;
    try {
      const interruptedCompaction = teardown.reason === 'navigation' && this.handle.isCompactingDeliveredReply?.();
      if (crashMessage !== undefined) {
        if (this.terminalEventObservedGeneration !== this.turnGeneration) {
          this.emitUnfinishedTurn(crashMessage, 'session_event_loop_crashed', interruptedCompaction);
        }
      } else if (origin === 'orca-archive') {
        this.settleUnfinishedTurn(`${SESSION_CLOSED_MID_TURN_MESSAGE} (Orca Lead requested Worker archive)`,
          'orca_worker_archived_mid_turn', interruptedCompaction);
      } else {
        this.settleUnfinishedTurn(SESSION_CLOSED_MID_TURN_MESSAGE, 'session_closed_mid_turn', interruptedCompaction);
      }
      this.clearTurnStallWatchdog();
      this.clearTerminalErrorDrain();
      this.cancelAbortRecovery();
      this.cancelSendReservation(this.sendReservation);
      await this.handle.close(teardown);
      closeSucceeded = true;
    } catch (error) {
      const failureEvent = this.retirementFailureEvent;
      this.retirementFailureEvent = undefined;
      if (failureEvent) {
        try { this.dispatchRuntimeRecovery(failureEvent()); } catch (notificationError) {
          this.logger.warn('runtime retirement recovery receipt failed', { error: String(notificationError) });
        }
      }
      throw error;
    } finally {
      this.sendReservation = null;
      this.unacceptedSendGeneration = null;
      this.currentTurnOrigin = null;
      this.currentTurnAttemptToken = null;
      this.turnControlState?.toolLoopMonitor?.dispose();
      this.turnControlState = null;
      this.eventListeners.clear();
      this.runtimeRecoveryListeners.clear();
      this.interactionListener = null;
      if (closeSucceeded) {
        this.setStatus('closed');
        this.statusListeners.clear();
      } else {
        this.closePromise = null;
        this.setStatus('error');
      }
    }
  }

  private settleUnfinishedTurn(message: string, reason: string, interruptedCompaction = false): void {
    if (!this.hasUnsettledTurn()) return;
    this.emitUnfinishedTurn(message, reason, interruptedCompaction);
  }

  private emitUnfinishedTurn(message: string, reason: string, interruptedCompaction = false): void {
    const usage = this.handle.getPendingTurnUsage?.();
    if (interruptedCompaction || this.abortRecoveryScheduledFor === this.turnGeneration) {
      this.fanOutEvent({ type: 'done', data: {
        status: 'cancelled',
        ...(interruptedCompaction ? { replyDelivered: true } : {}),
        ...(usage ? { usage } : {}),
      }, source: this.eventSource });
    } else {
      this.fanOutEvent({ type: 'error', data: {
        message, isTerminal: true, reason,
        ...(usage ? { usage } : {}),
      }, source: this.eventSource, sessionTurnGeneration: this.turnGeneration });
    }
  }

  prepareForHostShutdown(): void {
    if (this.terminationStarted || this.status === 'closed') return;
    this.terminationStarted = true;
    this.resolveTerminalEventWaiters();
    this.turnControlState?.toolLoopMonitor?.dispose();
    this.clearTurnStallWatchdog();
    this.clearTerminalErrorDrain();
    this.abortRecoveryEpoch += 1;
    this.clearAbortRecoveryTimer();
  }

  async detach(opts?: AgentSessionTeardownOptions): Promise<void> {
    const teardown: AgentSessionTeardownOptions = opts ?? { reason: 'account-boundary' };
    if (this.status === 'closed') return;
    if (teardown.reason === 'app-quit') this.prepareForHostShutdown();
    this.terminationStarted = true;
    this.resolveTerminalEventWaiters();
    this.clearTurnStallWatchdog();
    this.abortRecoveryEpoch += 1;
    this.clearAbortRecoveryTimer();
    this.asyncUserQuestions.expire('session_closed');
    this.releaseEventStreamHold();
    this.turnControlState?.toolLoopMonitor?.dispose();
    this.cancelSendReservation(this.sendReservation);
    let detachSucceeded = false;
    try {
      if (teardown.reason === 'app-quit'
        && (this.agentKind === 'claude-code' || this.agentKind === 'pi') && this.hasUnsettledTurn()) {
        const usage = this.handle.getPendingTurnUsage?.();
        this.fanOutEvent({ type: 'done', source: this.agentKind,
          data: { status: 'cancelled', ...(usage ? { usage } : {}) } });
      }
      if (this.handle.detach) {
        await this.handle.detach(teardown);
      } else {
        if (this.handle.getPendingTurnUsage) this.settleUnfinishedTurn(SESSION_CLOSED_MID_TURN_MESSAGE, 'session_closed_mid_turn');
        await this.handle.close(teardown);
      }
      detachSucceeded = true;
    } finally {
      this.sendReservation = null;
      this.unacceptedSendGeneration = null;
      this.currentTurnOrigin = null;
      this.currentTurnAttemptToken = null;
      this.turnControlState?.toolLoopMonitor?.dispose();
      this.turnControlState = null;
      this.clearTurnStallWatchdog();
      this.clearTerminalErrorDrain();
      this.cancelAbortRecovery();
      this.eventListeners.clear();
      this.runtimeRecoveryListeners.clear();
      this.interactionListener = null;
      if (detachSucceeded) {
        this.setStatus('closed');
        this.statusListeners.clear();
      } else {
        this.setStatus('error');
      }
    }
  }

  async getCodexContextWindowInfo() {
    return this.handle.getCodexContextWindowInfo?.() ?? null;
  }

  readCurrentContext() {
    return this.handle.readCurrentContext?.();
  }

  getUsageSnapshot(): UsageSnapshot {
    return this.handle.getUsageSnapshot();
  }

  retryFailedRuntimeCapabilityCapture(): void {
    this.handle.retryFailedRuntimeCapabilityCapture?.();
  }

  guardRemoteRunForArchive(runId: string, phase: 'check' | 'seal'): boolean {
    return this.handle.guardRemoteRunForArchive?.(runId, phase) === true;
  }

  getRuntimeCapabilities(): PiRuntimeCapabilityManifest | undefined {
    return this.handle.getRuntimeCapabilities?.();
  }

  getDisabledSkillPaths(): readonly string[] | undefined {
    return this.handle.disabledSkillPaths;
  }

  onRuntimeCapabilitiesChange(
    listener: (manifest: PiRuntimeCapabilityManifest | undefined) => void,
  ): () => void {
    return this.handle.onRuntimeCapabilitiesChange?.(listener) ?? (() => undefined);
  }

  onCapabilitiesChange(listener: (capabilities: Capabilities) => void): () => void {
    return this.handle.onCapabilitiesChange?.((next) => {
      listener(this.agentDeviceId ? capabilitiesForRemoteHandle(next, this.handle) : next);
    }) ?? (() => undefined);
  }

  async getContextUsage(): Promise<ContextUsageData> {
    this.ensureActive();
    if (!this.handle.getContextUsage) {
      throw new NotSupportedError('contextUsage', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.getContextUsage();
  }

  async readMcpServerTools(serverName: string): Promise<AgentMcpServerToolsReport | null> {
    this.ensureActive();
    return await this.handle.readMcpServerTools?.(serverName) ?? null;
  }

  async callNativeToolCatalog(method: string, args: unknown[]): Promise<unknown> {
    this.ensureActive();
    if (!this.handle.callNativeToolCatalog) throw new Error('UNSUPPORTED_CAPABILITY');
    return this.handle.callNativeToolCatalog(method, args);
  }

  getStatus(): SessionStatus {
    return this.status;
  }

  get sdkSessionId(): string {
    return this.handle.id;
  }

  revalidateCodexAccountReadRetry(identity: CodexAccountReadRetryIdentity): Promise<() => void> | undefined {
    return this.handle.revalidateCodexAccountReadRetry?.(identity);
  }

  get requestSessionId(): string {
    return this.handle.requestSessionId ?? this.handle.id;
  }

  get model(): string {
    return this.handle.model;
  }

  getProviderId(): string | null | undefined {
    return this.handle.getProviderId?.();
  }

  onModelRouteReconciled(
    listener: (route: { model: string; providerId: string | null }) => void,
  ): () => void {
    return this.handle.onModelRouteReconciled?.(listener) ?? (() => {});
  }

  get codexHostKey(): string | undefined {
    return this.handle.codexHostKey;
  }

  get codexProxyActive(): boolean | undefined {
    return this.handle.codexProxyActive;
  }

  get codexThreadModelProviderId(): string | undefined {
    return this.handle.codexThreadModelProviderId;
  }

  get codexThreadMayHaveRollout(): boolean | undefined {
    return this.handle.codexThreadMayHaveRollout;
  }

  get codexCindyRemoteCompactionCompatible(): boolean | undefined {
    return this.handle.codexCindyRemoteCompactionCompatible;
  }

  get appliedClaudeToolSearch(): string | undefined {
    return this.handle.appliedClaudeToolSearch;
  }

  get permissionModeState(): PermissionModeState {
    return { ...this.permissionModeStateValue };
  }

  get stablePermissionModeState(): PermissionModeState | null {
    if (this.status !== 'active' || this.terminationStarted) return null;
    return this.settledPermissionModeState;
  }

  private get settledPermissionModeState(): PermissionModeState | null {
    if (
      this.permissionModeChangesInFlight > 0 ||
      this.externalPermissionModeChangesInFlight > 0
    ) {
      return null;
    }
    return this.permissionModeState;
  }

  get stablePlanModeState(): { enabled: boolean; generation: number } | null {
    if (this.status !== 'active' || this.terminationStarted) return null;
    return this.settledPlanModeState;
  }

  get stoppingDeliveryState() {
    if (!this.terminationStarted && this.status !== 'aborting') return null;
    const permission = this.settledPermissionModeState;
    const plan = this.settledPlanModeState;
    return permission && plan ? { permission, plan } : null;
  }

  private get settledPlanModeState(): { enabled: boolean; generation: number } | null {
    if (this.planModeChangesInFlight > 0) return null;
    const enabled = this.capabilities.planMode?.supported
      ? (this.handle.getExecutionPlanMode ? this.handle.getExecutionPlanMode() : this.getPlanMode())
      : false;
    return enabled === null ? null : { enabled, generation: this.planModeGeneration };
  }

  get hasCompletedPiPlanTurn(): boolean {
    return this.completedPiPlanTurnGeneration === this.turnGeneration
      && this.getObservedCurrentTurnTerminal().kind === 'done' && !this.isTurnRunning();
  }

  get autoReviewOwner(): 'native' | 'cindy' {
    return this.stablePermissionModeState?.mode === 'auto'
      && this.stablePlanModeState?.enabled === false
      ? this.handle.getAutoReviewOwner?.() ?? 'cindy'
      : 'cindy';
  }

  async reviewHostPermissionAction(action: ReviewableAction): Promise<AutoReviewDecision> {
    const permission = this.stablePermissionModeState;
    if (!permission) return { verdict: 'block', reason: 'Session permissions are changing or the task has closed.' };
    const plan = this.stablePlanModeState;
    if (!plan || plan.enabled || permission.mode === 'plan') {
      return { verdict: 'block', reason: 'Plan mode is active or changing; Host side effects are not allowed.' };
    }
    if (permission.mode === 'bypassPermissions') return { verdict: 'allow' };
    if (permission.mode !== 'auto') return { verdict: 'ask' };
    const turnControl = this.turnControlState;
    const gracefulStop = turnControl?.gracefulStopState ?? 'none';
    let invalidated = false;
    const unsubscribe = this.onStatusChange((status) => { if (status !== 'active') invalidated = true; });
    let decision: AutoReviewDecision;
    try {
      decision = await this.handle.reviewAutoPermissionAction?.(action)
        ?? { verdict: 'ask', unavailable: true };
    } catch {
      decision = { verdict: 'ask', unavailable: true };
    } finally {
      unsubscribe();
    }
    const current = this.stablePermissionModeState;
    const currentPlan = this.stablePlanModeState;
    if (invalidated || !current || current.generation !== permission.generation
      || !currentPlan || currentPlan.enabled || currentPlan.generation !== plan.generation
      || (turnControl?.gracefulStopState ?? 'none') !== gracefulStop
      || (this.turnControlState?.gracefulStopState ?? 'none') !== gracefulStop) {
      return { verdict: 'block', reason: 'Task or permissions changed; retry with the current scope.' };
    }
    return decision;
  }

  acquireTurnLease(): () => void {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    this.hostTurnLeases.add(gate);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.hostTurnLeases.delete(gate);
      resolveGate();
      this.finishRetirementIfSettled();
    };
  }

  async setModel(
    model: string,
    opts?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1],
  ): Promise<void> {
    if (!this.capabilities.switchModel.supported) {
      throw new NotSupportedError('switchModel', this.capabilities.switchModel);
    }
    if (!this.handle.setModel) {
      throw new NotSupportedError('switchModel', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setModel(model, opts);
  }

  async previewModelSwitch(
    model: string,
    opts?: { providerId?: string | null; contextWindowBudget?: number | null },
  ): Promise<PiModelSwitchPreview | undefined> {
    return this.handle.previewModelSwitch?.(model, opts);
  }

  async requiresModelSwitchRebuild(
    model: string,
    opts?: Parameters<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>[1],
  ): Promise<boolean> {
    return await this.handle.requiresModelSwitchRebuild?.(model, opts) ?? false;
  }

  async setEffort(effort: Effort): Promise<void> {
    if (!this.capabilities.effort.supported) {
      throw new NotSupportedError('effort', this.capabilities.effort);
    }
    if (!this.handle.setEffort) {
      throw new NotSupportedError('effort', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setEffort(effort);
  }

  async setPermissionMode(mode: PermissionMode, assertCurrent?: () => void): Promise<void> {
    this.resolveSupportedPermissionMode(mode);
    this.externalPermissionModeChangesInFlight += 1;
    const operation = this.externalPermissionModeChangeChain.catch(() => undefined).then(async () => {
      await this.setPermissionModeTracked(mode, assertCurrent);
    });
    const tracked = operation.finally(() => {
      this.externalPermissionModeChangesInFlight -= 1;
    });
    this.externalPermissionModeChangeChain = tracked.then(
      () => undefined,
      () => undefined,
    );
    await tracked;
  }

  async setPermissionModeTracked(mode: PermissionMode, assertCurrent?: () => void): Promise<PermissionModeState> {
    const resolvedMode = this.resolveSupportedPermissionMode(mode);
    this.permissionModeChangesInFlight += 1;
    const operation = this.permissionModeChangeChain.catch(() => undefined).then(async () => {
      this.ensureActive();
      const fromMode = this.permissionModeStateValue.mode;
      assertCurrent?.();
      await this.handle.setPermissionMode!(resolvedMode);
      this.permissionModeStateValue = {
        mode,
        generation: this.permissionModeStateValue.generation + 1,
      };
      this.logger.info('audit: session permission mode changed', {
        operation: 'session_permission_mode_change',
        sessionId: this.id,
        agentKind: this.agentKind,
        fromMode,
        toMode: mode,
        generation: this.permissionModeStateValue.generation,
        widenedToBypass: mode === 'bypassPermissions' && fromMode !== 'bypassPermissions',
      });
      return this.permissionModeState;
    });
    const tracked = operation.finally(() => {
      this.permissionModeChangesInFlight -= 1;
    });
    this.permissionModeChangeChain = tracked.then(
      () => undefined,
      () => undefined,
    );
    return tracked;
  }

  async setPermissionModeIfUnchanged(
    expected: PermissionModeState,
    mode: PermissionMode,
    assertCurrent?: () => void,
  ): Promise<boolean> {
    const resolvedMode = this.resolveSupportedPermissionMode(mode);
    if (this.externalPermissionModeChangesInFlight > 0) return false;
    this.permissionModeChangesInFlight += 1;
    const operation = this.permissionModeChangeChain.catch(() => undefined).then(async () => {
      this.ensureActive();
      const current = this.permissionModeStateValue;
      if (current.mode !== expected.mode || current.generation !== expected.generation) {
        return false;
      }
      assertCurrent?.();
      await this.handle.setPermissionMode!(resolvedMode);
      this.permissionModeStateValue = { mode, generation: current.generation + 1 };
      return true;
    });
    const tracked = operation.finally(() => {
      this.permissionModeChangesInFlight -= 1;
    });
    this.permissionModeChangeChain = tracked.then(
      () => undefined,
      () => undefined,
    );
    return tracked;
  }

  private resolveSupportedPermissionMode(mode: PermissionMode): PermissionMode {
    this.ensureActive();
    const matched = matchSupportedPermissionMode(
      mode,
      this.capabilities.permissionModes.map((m) => m.id),
    );
    if (matched === null) {
      throw new NotSupportedError(
        `permissionMode='${mode}'`,
        {
          supported: false,
          reason: 'sdk-missing',
          message: `Available: ${this.capabilities.permissionModes.map((m) => m.id).join(', ')}`,
        },
      );
    }
    if (!this.capabilities.setPermissionModeMidSession.supported) {
      throw new NotSupportedError('setPermissionModeMidSession', this.capabilities.setPermissionModeMidSession);
    }
    if (!this.handle.setPermissionMode) {
      throw new NotSupportedError('setPermissionMode', { supported: false, reason: 'not-implemented' });
    }
    return matched;
  }

  async setFastMode(enabled: boolean | 'ultrafast'): Promise<void> {
    this.ensureActive();
    if (!this.handle.setFastMode) {
      throw new NotSupportedError('fastMode', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setFastMode(enabled);
  }

  async setThinkingEnabled(enabled: boolean): Promise<void> {
    this.ensureActive();
    if (!this.handle.setThinkingEnabled) return;
    await this.handle.setThinkingEnabled(enabled);
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    this.ensureActive();
    if (!this.capabilities.planMode?.supported) {
      throw new NotSupportedError('planMode', this.capabilities.planMode ?? { supported: false, reason: 'not-implemented' });
    }
    if (!this.handle.setPlanMode) {
      throw new NotSupportedError('planMode', { supported: false, reason: 'not-implemented' });
    }
    if (this.planModeChangesInFlight === 0 && this.getPlanMode() === enabled) return;
    this.planModeGeneration += 1;
    this.planModeChangesInFlight += 1;
    try {
      await this.handle.setPlanMode(enabled);
    } finally {
      this.planModeChangesInFlight -= 1;
    }
  }

  getPlanMode(): boolean | null {
    return this.handle.getPlanMode?.() ?? null;
  }

  async exportSessionHtml(outputPath?: string): Promise<string> {
    this.ensureActive();
    if (!this.capabilities.sessionHtmlExport?.supported) {
      throw new NotSupportedError(
        'sessionHtmlExport',
        this.capabilities.sessionHtmlExport ?? { supported: false, reason: 'not-implemented' },
      );
    }
    if (!this.handle.exportSessionHtml) {
      throw new NotSupportedError('sessionHtmlExport', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.exportSessionHtml(outputPath);
  }

  async compactSession(instructions?: string, beforeDispatch?: () => Promise<void>, reading?: ManualCompactReading): Promise<ManualCompactResult> {
    this.ensureActive();
    if (this.agentKind === 'codex' && (this.sendReservation !== null || this.hostTurnLeases.size > 0)) {
      throw new Error('Cannot compact while a Codex send is reserved');
    }
    if (this.agentKind !== 'acp' && !this.capabilities.manualCompact?.supported) {
      throw new NotSupportedError(
        'manualCompact',
        this.capabilities.manualCompact ?? { supported: false, reason: 'not-implemented' },
      );
    }
    if (!this.handle.compactSession) {
      throw new NotSupportedError('manualCompact', { supported: false, reason: 'not-implemented' });
    }
    if (this.agentKind === 'acp' && this.isTurnRunning()) throw this.createSessionRunningError();
    if (this.agentKind === 'codex' || this.agentKind === 'pi') {
      if (this.isTurnRunning() || this.hasUnsettledTurn()) {
        throw this.createSessionRunningError();
      }
      if (this.agentKind === 'codex') this.cancelAbortRecovery();
    }
    return this.handle.compactSession(instructions, beforeDispatch, reading);
  }

  async getActiveBranchUserEntryIds(): Promise<string[]> {
    this.ensureActive();
    if (!this.handle.getActiveBranchUserEntryIds) {
      throw new NotSupportedError('activeBranchUserEntryIds', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.getActiveBranchUserEntryIds();
  }

  async getActiveNativeTurns(): Promise<ActiveNativeTurn[]> {
    this.ensureActive();
    if (!this.handle.getActiveNativeTurns) {
      throw new NotSupportedError('activeNativeTurns', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.getActiveNativeTurns();
  }

  async getSessionTree(): Promise<SessionTreeSnapshot> {
    this.ensureActive();
    const status = this.capabilities.sessionTree ?? { supported: false as const, reason: 'not-implemented' as const };
    if (!status.supported) throw new NotSupportedError('sessionTree', status);
    if (!this.handle.getSessionTree) {
      throw new NotSupportedError('sessionTree', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.getSessionTree();
  }

  async navigateSessionTree(
    entryId: string,
    options?: NavigateSessionTreeOptions,
  ): Promise<NavigateSessionTreeResult> {
    this.ensureActive();
    const status = this.capabilities.sessionTree ?? { supported: false as const, reason: 'not-implemented' as const };
    if (!status.supported) throw new NotSupportedError('sessionTree', status);
    if (!this.handle.navigateSessionTree) {
      throw new NotSupportedError('sessionTree', { supported: false, reason: 'not-implemented' });
    }
    if (this.isTurnRunning()) {
      const err = new Error('SESSION_RUNNING: 会话进行中，无法切换分支');
      (err as { code?: string }).code = 'SESSION_RUNNING';
      throw err;
    }
    return this.handle.navigateSessionTree(entryId, options);
  }

  get supportsGuardedNavigation(): boolean {
    return !this.agentDeviceId && !this.remoteHostId && this.agentKind === 'pi' &&
      this.capabilities.sessionTree?.supported === true &&
      this.handle.navigationDispatchGuard === true && !!this.handle.navigateSessionTree;
  }

  async navigateSessionTreeWithGuard(
    entryId: string,
    options: NavigateSessionTreeOptions | undefined,
    beforeDispatch: () => void,
  ): Promise<NavigateSessionTreeResult> {
    if (!this.supportsGuardedNavigation || !this.handle.navigateSessionTree) {
      throw new NotSupportedError('sessionTree', { supported: false, reason: 'not-implemented' });
    }
    this.ensureActive();
    if (this.isTurnRunning()) {
      const err = new Error('SESSION_RUNNING: 会话进行中，无法切换分支');
      (err as { code?: string }).code = 'SESSION_RUNNING';
      throw err;
    }
    return this.handle.navigateSessionTree(entryId, options, () => {
      this.ensureActive();
      if (this.isTurnRunning()) throw new Error('SESSION_RUNNING');
      beforeDispatch();
    });
  }

  getFastMode(): boolean | 'ultrafast' | null {
    return this.handle.getFastMode?.() ?? null;
  }

  getEffort(): Effort | null {
    return this.handle.getEffort?.() ?? null;
  }

  async setVendorOptions(patch: Record<string, unknown>): Promise<void> {
    this.ensureActive();
    if (!this.handle.setVendorOptions) {
      throw new NotSupportedError('vendorOptions', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setVendorOptions(patch);
    if ('orcaRole' in patch) this.questionVendorOptions.orcaRole = patch.orcaRole;
    if ('orcaRemoteWorker' in patch) {
      if (this.isRemoteOrcaWorker() && patch.orcaRemoteWorker === false && this.agentKind !== 'acp') {
        this.orcaQuestionReleaseNoticePending = true;
      } else if (patch.orcaRemoteWorker === true) {
        this.orcaQuestionReleaseNoticePending = false;
      }
      this.questionVendorOptions.orcaRemoteWorker = patch.orcaRemoteWorker;
    }
  }

  isRemoteOrcaWorker(): boolean {
    return this.questionVendorOptions.orcaRemoteWorker === true;
  }

  blocksOrcaUserQuestions(): boolean {
    return isOrcaWorkerVendorOptions(this.questionVendorOptions);
  }

  async setExtraDirs(
    dirs: string[],
    libraryRoot?: string | null,
    remote?: { hostId: string; directories: string[] },
    ...options: [options?: ExtraDirsUpdateOptions]
  ): Promise<void> {
    this.ensureActive();
    if (!this.capabilities.extraDirs.supported) {
      throw new NotSupportedError('extraDirs', this.capabilities.extraDirs);
    }
    if (!this.handle.setExtraDirs) {
      throw new NotSupportedError('extraDirs', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setExtraDirs(dirs, libraryRoot, remote, ...options);
  }

  requiresRuntimeRecycleForExtraDirs(): boolean {
    return this.handle.requiresRuntimeRecycleForExtraDirs?.() === true;
  }

  async setWritableDirs(dirs: string[], remote?: { hostId: string; directories: string[] }): Promise<void> {
    this.ensureActive();
    const capability = this.capabilities.writableDirs;
    if (!capability?.supported) {
      throw new NotSupportedError('writableDirs', capability ?? {
        supported: false,
        reason: 'not-implemented',
      });
    }
    if (!this.handle.setWritableDirs) {
      throw new NotSupportedError('writableDirs', { supported: false, reason: 'not-implemented' });
    }
    await this.handle.setWritableDirs(dirs, remote);
  }

  hasReclaimedSharedRun(): boolean {
    return this.getStatus() === 'active' && this.handle.hasReclaimedSharedRun?.() === true;
  }

  isTurnRunning(options?: {
    excludePreparingSend?: boolean;
    excludeSendReservation?: boolean;
  }): boolean {
    return (
      (this.sendReservation !== null &&
        !options?.excludeSendReservation &&
        !(options?.excludePreparingSend && this.isPreDispatchReservation())) ||
      this.eventStreamHoldFence ||
      this.hostTurnLeases.size > 0 ||
      this.permissionModeChangesInFlight > 0 ||
      this.isHandleTurnRunning()
    );
  }

  isCompacting(): boolean {
    return this.handle.isCompacting?.() === true;
  }

  hasRecyclableProjectResourceDrift(): boolean {
    if (!this.isIdleForRuntimeRecycling()) return false;
    return this.handle.hasProjectResourceDrift?.() === true;
  }

  getCurrentTurnId(): string | null {
    return this.handle.getCurrentTurnId?.() ?? null;
  }

  getCurrentTurnOrigin(): SendOrigin | null {
    return this.currentTurnOrigin;
  }

  async previewRewindFiles(userUuid: string): Promise<RewindFilesResult> {
    if (!this.capabilities.rewind.supported) {
      throw new NotSupportedError('rewind', this.capabilities.rewind);
    }
    if (!this.handle.previewRewindFiles) {
      throw new NotSupportedError('previewRewindFiles', { supported: false, reason: 'not-implemented' });
    }
    this.ensureActive();
    return this.handle.previewRewindFiles(userUuid);
  }

  get supportsGuardedRewind(): boolean {
    return !this.agentDeviceId && !this.remoteHostId && this.agentKind !== 'acp' &&
      this.handle.finalDispatchGuard === true && !!this.handle.commitRewindFiles && this.capabilities.rewind.supported;
  }

  async commitRewindFiles(
    userUuid: string,
    priorAssistantUuid: string,
    opts?: RewindCommitOptions,
    beforeDispatch?: () => void,
  ): Promise<undefined | RewindCommitResult> {
    if (!this.capabilities.rewind.supported) {
      throw new NotSupportedError('rewind', this.capabilities.rewind);
    }
    if (!this.handle.commitRewindFiles) {
      throw new NotSupportedError('commitRewindFiles', { supported: false, reason: 'not-implemented' });
    }
    this.ensureActive();
    if (this.isTurnRunning()) {
      const err = new Error('SESSION_RUNNING: 会话进行中, 无法 rewind');
      (err as { code?: string }).code = 'SESSION_RUNNING';
      throw err;
    }
    if (!beforeDispatch) return this.handle.commitRewindFiles(userUuid, priorAssistantUuid, opts);
    if (!this.supportsGuardedRewind) {
      throw new NotSupportedError('commitRewindFiles', { supported: false, reason: 'not-implemented' });
    }
    return this.handle.commitRewindFiles(userUuid, priorAssistantUuid, opts, () => {
      this.ensureActive();
      if (this.isTurnRunning()) throw new Error('SESSION_RUNNING');
      beforeDispatch();
    });
  }

  onEvent(listener: SessionEventListener): () => void {
    this.eventListeners.add(listener);
    this.startEventLoopIfNeeded();
    return () => this.eventListeners.delete(listener);
  }

  holdEventStream(followUps: Promise<readonly AgentEvent[]>): boolean {
    const source = this.holdableFanOutEvent;
    if (!source || this.pendingEventStreamHold || this.terminationStarted) return false;
    this.pendingEventStreamHold = { source, followUps };
    this.eventStreamHoldFence = true;
    return true;
  }

  onRuntimeRecovery(listener: SessionEventListener): () => void {
    this.runtimeRecoveryListeners.add(listener);
    return () => this.runtimeRecoveryListeners.delete(listener);
  }

  onStatusChange(listener: SessionStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async runHostInteraction(
    request: InteractionRequest,
    resolve: () => Promise<InteractionDecision>,
  ): Promise<InteractionDecision> {
    if (request.kind === 'ask_user_question' && request.delivery === 'async') return resolve();
    this.pendingInteractions += 1;
    const runtime = this.observeInteractionStarted(request);
    this.armTurnStallWatchdog();
    try {
      return await resolve();
    } finally {
      this.pendingInteractions = Math.max(0, this.pendingInteractions - 1);
      this.observeInteractionSettled(runtime);
      this.armTurnStallWatchdog();
    }
  }

  setInteractionListener(listener: InteractionRequestListener | null): void {
    this.interactionListener = listener;
  }

  askUserQuestionAsync(questions: AskUserQuestionItem[]) {
    if (this.blocksOrcaUserQuestions()) throw new Error(ORCA_WORKER_USER_QUESTION_DENIAL);
    if (this.agentKind === 'codex') throw new Error('Codex uses native async questions');
    this.ensureActive();
    if (!this.interactionListener) throw new Error('Question UI is unavailable');
    if (!this.asyncQuestionAnswerDispatcher && !this.capabilities.sameTurnSteer.supported) {
      throw new NotSupportedError('sameTurnSteer', this.capabilities.sameTurnSteer);
    }
    return this.asyncUserQuestions.ask(questions, this.turnGeneration);
  }

  setTurnLifecycleObserver(observer: SessionTurnLifecycleObserver | null): void {
    if (this.turnLifecycleObserver !== observer) this.settleHostTurnContinuation(this.turnGeneration);
    this.turnLifecycleObserver = observer;
  }

  private ensureActive(): void {
    if (this.status === 'closed') {
      throw createSessionUnavailableError(
        'SESSION_CLOSED', `Session ${this.id} is closed`,
      );
    }
    if (this.status === 'error') {
      throw createSessionUnavailableError(
        'SESSION_ERROR', `Session ${this.id} is in error state`,
      );
    }
    if (this.closePromise || this.terminationStarted) {
      throw createSessionUnavailableError(
        'SESSION_CLOSING', `Session ${this.id} is closing`,
      );
    }
  }

  private setStatus(s: SessionStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.statusListeners.forEach((cb) => {
      try { cb(s); } catch (e) { this.logger.error('status listener threw', { error: String(e) }); }
    });
  }

  private startEventLoopIfNeeded(): void {
    if (this.eventLoopStarted) return;
    this.eventLoopStarted = true;
    void this.runEventLoop();
  }

  private beginTurnControl(generation: number, planMode?: boolean): void {
    this.turnControlState?.toolLoopMonitor?.dispose();
    this.turnControlState = {
      generation,
      piPlanTurn: this.agentKind === 'pi' && (planMode ?? this.getPlanMode()) === true,
      toolLoopMonitor: this.agentKind === 'claude-code' || this.agentKind === 'acp' ? null : new ToolLoopMonitor(new ToolLoopGuard({
        contractConsecutiveLimit: Number.POSITIVE_INFINITY,
        ...(this.agentKind === 'codex' ? { burstRepeatGapMs: CODEX_BURST_REPEAT_GAP_MS } : {}),
      }), {
        reviewer: this.toolLoopReviewer,
        context: () => ({
          sessionId: this.id, agentKind: this.agentKind as AgentKind, model: this.handle.model,
          userIntent: this.toolLoopUserIntent,
        }),
        onReviewedStop: (verdict) => this.interruptReviewedToolLoop(verdict, generation),
        logger: this.logger,
      }),
      pendingToolLoop: null,
      awaitingToolResultSummaries: new Set(),
      activeToolIds: new Set(),
      activeToolLabels: new Map(),
      anonymousActiveTools: 0,
      pendingInteractionToolIds: new Map(),
      gracefulStopState: 'none',
      gracefulStopPromise: null,
    };
    this.inFlightSendOwnsBlockedWait = this.eventLoopAwaiting;
  }

  private clearTurnControl(generation: number): void {
    if (this.turnControlState?.generation !== generation) return;
    this.turnControlState.toolLoopMonitor?.dispose();
    this.turnControlState = null;
  }

  private observeInteractionStarted(
    request: InteractionRequest,
  ): { control: TurnControlState; toolUseId: string | null } | null {
    const control = this.turnControlState;
    if (!control || control.generation !== this.turnGeneration) return null;
    const toolUseId = request.toolUseId?.trim() || null;
    control.pendingInteractionToolIds.set(
      toolUseId,
      (control.pendingInteractionToolIds.get(toolUseId) ?? 0) + 1,
    );
    if (
      control.gracefulStopState === 'waiting-for-safe-point' &&
      this.isGracefulStopSafePoint(control)
    ) {
      void this.issueGracefulStop(control);
    }
    return { control, toolUseId };
  }

  private observeInteractionSettled(
    observation: { control: TurnControlState; toolUseId: string | null } | null,
  ): void {
    if (!observation || this.turnControlState !== observation.control) return;
    const { control, toolUseId } = observation;
    const remaining = (control.pendingInteractionToolIds.get(toolUseId) ?? 0) - 1;
    if (remaining > 0) control.pendingInteractionToolIds.set(toolUseId, remaining);
    else control.pendingInteractionToolIds.delete(toolUseId);
  }

  private isGracefulStopSafePoint(control: TurnControlState): boolean {
    if (control.anonymousActiveTools > 0) return false;
    return (
      control.activeToolIds.size === 0 ||
      [...control.activeToolIds].every((id) => control.pendingInteractionToolIds.has(id))
    );
  }

  private issueGracefulStop(control: TurnControlState): Promise<SessionGracefulStopResult> {
    if (control.gracefulStopPromise) return control.gracefulStopPromise;
    control.gracefulStopState = 'requesting';
    const abortController = new AbortController();
    const request = Promise.resolve().then(() =>
      this.handle.requestGracefulStop!({ signal: abortController.signal }),
    );
    const result = new Promise<SessionGracefulStopResult>((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => {
        settled = true;
        abortController.abort();
        if (this.turnControlState === control) control.gracefulStopState = 'unconfirmed';
        resolve({
          status: 'unconfirmed',
          turnGeneration: control.generation,
          reason: 'provider-confirmation-timeout',
        });
      }, GRACEFUL_STOP_CONFIRMATION_TIMEOUT_MS);
      (timeout as unknown as { unref?: () => void }).unref?.();
      void request.then(
        () => {
          clearTimeout(timeout);
          if (settled) return;
          settled = true;
          if (this.turnControlState === control) control.gracefulStopState = 'requested';
          resolve({ status: 'requested', turnGeneration: control.generation });
        },
        (error) => {
          clearTimeout(timeout);
          if (settled) return;
          settled = true;
          if (this.turnControlState === control) control.gracefulStopState = 'unconfirmed';
          this.logger.warn('graceful stop request failed', {
            turnGeneration: control.generation,
            error: String(error),
          });
          resolve({
            status: 'unconfirmed',
            turnGeneration: control.generation,
            reason: 'provider-request-failed',
          });
        },
      );
    });
    control.gracefulStopPromise = result;
    return result;
  }

  private observeTurnControl(event: AgentEvent, observedGeneration: number): void {
    const control = this.turnControlState;
    if (!control || control.generation !== observedGeneration || event.turnScope === 'background') return;
    const data = event.data && typeof event.data === 'object'
      ? event.data as Record<string, unknown>
      : {};
    if (event.type === 'tool_use') {
      const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : null;
      if (data.runtimeActivity === 'snapshot') {
        if (this.agentKind === 'acp' && data.toolName === 'update_plan' && toolUseId?.startsWith('plan:')) {
          control.acpPlanTurnId = toolUseId.slice('plan:'.length);
        }
        return;
      }
      if (toolUseId) {
        control.activeToolIds.add(toolUseId);
        const label = safeActiveToolLabel(this.agentKind, data);
        if (label) control.activeToolLabels.set(toolUseId, label);
        else control.activeToolLabels.delete(toolUseId);
      } else {
        control.anonymousActiveTools += 1;
      }
      return;
    }
    if (event.type === 'tool_result_full' || event.type === 'tool_result') {
      const ids = [
        ...(typeof data.toolUseId === 'string' ? [data.toolUseId] : []),
        ...(Array.isArray(data.toolUseIds)
          ? data.toolUseIds.filter((id): id is string => typeof id === 'string')
          : []),
      ];
      for (const id of ids) {
        control.activeToolIds.delete(id);
        control.activeToolLabels.delete(id);
      }
      if (ids.length === 0 && control.anonymousActiveTools > 0) {
        control.anonymousActiveTools -= 1;
      }
      if (
        this.isGracefulStopSafePoint(control) &&
        control.gracefulStopState === 'waiting-for-safe-point'
      ) {
        void this.issueGracefulStop(control);
      }
    }
  }

  private isIdleStatusEvent(event: AgentEvent): boolean {
    if (event.type !== 'status') return false;
    const data = event.data as { isRunning?: unknown } | null | undefined;
    return data?.isRunning === false;
  }

  private isSilentStopDoneEvent(event: AgentEvent): boolean {
    if (event.type !== 'done') return false;
    const data = event.data as { silentStop?: unknown } | null | undefined;
    return data?.silentStop === true;
  }

  private isLeftoverTailEvent(event: AgentEvent): boolean {
    return (
      (event.type === 'done' && !this.isSilentStopDoneEvent(event)) ||
      this.isIdleStatusEvent(event) ||
      (isTerminalAgentErrorEvent(event) && (
        this.staleTerminalQueuedGeneration !== null ||
        this.pendingPriorGeneration !== null
      ))
    );
  }

  private isNewTurnProgressEvent(event: AgentEvent): boolean {
    if (event.turnScope === 'background') return false;
    return (
      event.type === 'text' ||
      event.type === 'thinking' ||
      event.type === 'image' ||
      event.type === 'tool_use' ||
      event.type === 'tool_result' ||
      event.type === 'tool_result_full'
    );
  }

  private isProviderInitiatedTurnStart(
    event: AgentEvent,
    isBackgroundEvent: boolean,
    isCurrentGeneration: boolean,
  ): boolean {
    const providerStart = event.source === 'claude-code' && event.type === 'status' &&
      (event.data as { isRunning?: unknown; providerInitiatedTurn?: unknown } | null)?.isRunning === true &&
      (event.data as { providerInitiatedTurn?: unknown } | null)?.providerInitiatedTurn === true;
    if (isBackgroundEvent || !isCurrentGeneration || (!providerStart && !this.isNewTurnProgressEvent(event))) return false;
    const parentUuid = event.agentMeta?.parentUuid;
    if (typeof parentUuid === 'string' && parentUuid.length > 0) return false;
    const generation = this.turnGeneration;
    if (
      generation <= 0 ||
      this.terminalEventObservedGeneration !== generation ||
      this.sendReservation !== null ||
      this.isUnacceptedCurrentSend() ||
      this.retirementContinuationGeneration === generation ||
      this.unsolicitedTurnGeneration === generation
    ) {
      return false;
    }
    if (this.providerTerminalObservedGeneration === generation && this.status !== 'aborting') {
      this.retireAbortRecoveryForGeneration(generation);
    }
    this.providerTerminalObservedGeneration = null;
    this.unsolicitedTurnGeneration = generation;
    const carriedSteer = this.steerAcceptedGeneration === generation;
    this.steerAcceptedGeneration = null;
    return !carriedSteer;
  }

  private resolveSessionTurnGeneration(
    waitStartGeneration: number,
    observedGeneration: number,
    event: AgentEvent,
  ): number {
    const attributed = (generation: number): number => {
      if (this.isForegroundRunningStatus(event)) {
        this.sawCurrentTurnRunningGeneration = generation;
        if (generation === this.turnGeneration) {
          this.pendingPriorGeneration = null;
          this.staleTerminalQueuedGeneration = null;
        }
      }
      return generation;
    };
    if (this.isPreDispatchReservation()) {
      const priorGeneration = Math.max(0, this.turnGeneration - 1);
      if (this.pendingPriorGeneration === priorGeneration) {
        if (event.type === 'done' || isTerminalAgentErrorEvent(event)) {
          this.pendingPriorGeneration = null;
          this.staleTerminalQueuedGeneration = null;
        } else if (this.isIdleStatusEvent(event)) {
          this.staleTerminalQueuedGeneration = priorGeneration;
        }
      }
      return attributed(priorGeneration);
    }
    const inFlightGeneration =
      this.sendReservation?.generation ??
      (this.isUnacceptedCurrentSend() ? this.unacceptedSendGeneration : null);
    this.lastResolvedInFlightSend = false;
    const belongsToInFlightSend =
      this.insideProviderSendSync &&
      this.inFlightSendOwnsBlockedWait &&
      typeof inFlightGeneration === 'number' &&
      inFlightGeneration === this.turnGeneration &&
      this.turnControlState?.generation === inFlightGeneration;
    if (observedGeneration > waitStartGeneration) {
      if (
        isTerminalAgentErrorEvent(event) &&
        this.pendingPriorGeneration !== null &&
        this.pendingPriorGeneration < this.turnGeneration &&
        this.lastObservedTerminalKind !== 'error' &&
        this.sawCurrentTurnRunningGeneration !== this.turnGeneration &&
        this.isUnacceptedCurrentSend() &&
        !belongsToInFlightSend
      ) {
        const prior = this.pendingPriorGeneration;
        this.pendingPriorGeneration = null;
        this.staleTerminalQueuedGeneration = null;
        return attributed(prior);
      }
      this.staleTerminalQueuedGeneration = null;
      if (
        this.isNewTurnProgressEvent(event) ||
        this.isForegroundRunningStatus(event) ||
        belongsToInFlightSend
      ) {
        this.pendingPriorGeneration = null;
      }
      return attributed(observedGeneration);
    }
    const prior = this.pendingPriorGeneration;
    const leftoverDoneOrIdle =
      (event.type === 'done' && !this.isSilentStopDoneEvent(event)) ||
      this.isIdleStatusEvent(event);
    const leftoverUnobservedPriorError =
      isTerminalAgentErrorEvent(event) &&
      prior !== null &&
      this.sawCurrentTurnRunningGeneration !== this.turnGeneration &&
      this.isUnacceptedCurrentSend() &&
      (
        !belongsToInFlightSend ||
        this.sawCurrentTurnRunningGeneration === prior
      ) &&
      (event.data as { reason?: string } | undefined)?.reason !== 'session_event_loop_crashed';
    if (prior !== null && (leftoverDoneOrIdle || leftoverUnobservedPriorError) && waitStartGeneration !== 0) {
      if (event.type === 'done' || leftoverUnobservedPriorError) {
        this.pendingPriorGeneration = null;
        this.staleTerminalQueuedGeneration = null;
      } else {
        this.staleTerminalQueuedGeneration = prior;
      }
      return attributed(prior);
    }
    const leftoverTail =
      this.isLeftoverTailEvent(event) &&
      !(
        belongsToInFlightSend &&
        isTerminalAgentErrorEvent(event) &&
        this.staleTerminalQueuedGeneration === null
      );
    if (
      leftoverTail &&
      this.staleTerminalQueuedGeneration !== null &&
      this.isUnacceptedCurrentSend()
    ) {
      const stamped = this.staleTerminalQueuedGeneration;
      if (event.type === 'done' || isTerminalAgentErrorEvent(event)) {
        this.staleTerminalQueuedGeneration = null;
      }
      return attributed(stamped);
    }
    if (leftoverTail && waitStartGeneration > 0 && waitStartGeneration < this.turnGeneration) {
      if (event.type === 'done' || isTerminalAgentErrorEvent(event)) {
        this.staleTerminalQueuedGeneration = null;
      } else {
        this.staleTerminalQueuedGeneration = waitStartGeneration;
      }
      return attributed(waitStartGeneration);
    }
    if (
      !belongsToInFlightSend &&
      waitStartGeneration > 0 &&
      waitStartGeneration < this.turnGeneration &&
      this.lastObservedTerminalGeneration === waitStartGeneration &&
      this.lastObservedTerminalKind === 'error' &&
      (event.type === 'done' || isTerminalAgentErrorEvent(event))
    ) {
      this.staleTerminalQueuedGeneration = null;
      return attributed(waitStartGeneration);
    }
    if (belongsToInFlightSend) {
      this.inFlightSendOwnsBlockedWait = false;
      this.staleTerminalQueuedGeneration = null;
      this.lastResolvedInFlightSend = true;
      if (
        this.isNewTurnProgressEvent(event) ||
        event.type === 'done' ||
        isTerminalAgentErrorEvent(event)
      ) {
        this.pendingPriorGeneration = null;
      }
      return attributed(inFlightGeneration);
    }
    if (waitStartGeneration === 0 && this.turnGeneration > 0) {
      this.staleTerminalQueuedGeneration = null;
      return attributed(this.turnGeneration);
    }
    if (this.isNewTurnProgressEvent(event)) {
      this.pendingPriorGeneration = null;
      this.staleTerminalQueuedGeneration = null;
    }
    return attributed(waitStartGeneration);
  }

  private dispatchRuntimeRecovery(event: AgentEvent): void {
    if (event.sessionInstanceId === undefined) {
      event.sessionInstanceId = this.instanceId;
    }
    if (event.sessionTurnGeneration === undefined) {
      event.sessionTurnGeneration = this.turnGeneration;
    }
    const listenerEvent = redactEventForListeners(event);
    for (const listener of this.runtimeRecoveryListeners) {
      try { listener(listenerEvent); } catch (e) {
        this.logger.error('runtime recovery listener threw', { error: String(e) });
      }
    }
  }

  private fanOutEvent(
    event: AgentEvent,
    observedGeneration = this.turnGeneration,
    queuedGeneration = observedGeneration,
    fromEventLoop = false,
  ): void {
    if (event.runtimeRecovery) {
      this.dispatchRuntimeRecovery(event);
      return;
    }
    const isBackgroundEvent = event.turnScope === 'background';
    this.lastEventType = event.type;
    if (event.sessionInstanceId === undefined) {
      event.sessionInstanceId = this.instanceId;
    }
    const preDispatchReservation = this.isPreDispatchReservation();
    const unsettledPriorDuringPreDispatch =
      preDispatchReservation &&
      this.pendingPriorGeneration !== null &&
      this.pendingPriorGeneration === this.turnGeneration - 1;
    this.lastResolvedInFlightSend = false;
    if (event.sessionTurnGeneration === undefined) {
      event.sessionTurnGeneration = this.resolveSessionTurnGeneration(
        queuedGeneration,
        observedGeneration,
        event,
      );
    }
    const resolvedGeneration = event.sessionTurnGeneration ?? observedGeneration;
    const settlesUnsettledPriorDuringPreDispatch =
      unsettledPriorDuringPreDispatch &&
      resolvedGeneration === this.turnGeneration - 1;
    const isCurrentGeneration =
      !preDispatchReservation &&
      resolvedGeneration === this.turnGeneration &&
      observedGeneration === this.turnGeneration;
    if (!isBackgroundEvent && isCurrentGeneration && isTurnWatchdogLivenessEvent(event)) {
      this.lastEventAt = Date.now();
    }
    const settleAsCurrentGeneration =
      isCurrentGeneration ||
      (
        this.lastResolvedInFlightSend &&
        resolvedGeneration === this.turnGeneration &&
        (this.agentKind === 'codex' || this.agentKind === 'pi')
      );
    this.observeTurnControl(event, resolvedGeneration);
    if (!isBackgroundEvent && isCurrentGeneration && this.currentTurnOrigin && event.turnOrigin === undefined) {
      event.turnOrigin = this.currentTurnOrigin;
    }
    if (
      !isBackgroundEvent &&
      isCurrentGeneration &&
      this.currentTurnAttemptToken !== null &&
      event.turnAttemptToken === undefined
    ) {
      event.turnAttemptToken = this.currentTurnAttemptToken;
    }
    const continuationState =
      event.type === 'done' && event.turnContinuationId !== undefined
        ? this.beginTurnContinuationWait(event.turnContinuationId)
        : null;
    const hasPendingContinuation = continuationState !== null;
    const isTerminal =
      (event.type === 'done' && !hasPendingContinuation) || isTerminalAgentErrorEvent(event);
    const sameGenerationError =
      this.terminalEventObservedGeneration === this.turnGeneration &&
      this.terminalEventObservedKind === 'error';
    const sameGenerationDone =
      this.terminalEventObservedGeneration === this.turnGeneration &&
      this.terminalEventObservedKind === 'done';
    const lateErrorAfterDoneSnapshot =
      event.type === 'error' && sameGenerationDone && this.unsolicitedTurnGeneration !== this.turnGeneration;
    const reservationWindowLeftover =
      isTerminal &&
      !isBackgroundEvent &&
      !settlesUnsettledPriorDuringPreDispatch &&
      this.isUnacceptedCurrentSend() &&
      resolvedGeneration !== this.turnGeneration &&
      (
        (
          this.lastObservedTerminalKind === 'error' &&
          this.lastObservedTerminalGeneration !== null &&
          this.lastObservedTerminalGeneration < this.turnGeneration
        ) ||
        (
          this.pendingPriorGeneration !== null &&
          this.pendingPriorGeneration < this.turnGeneration &&
          isTerminalAgentErrorEvent(event) &&
          this.sawCurrentTurnRunningGeneration !== this.turnGeneration &&
          resolvedGeneration !== this.turnGeneration
        )
      );
    const terminalBoundaryObserved =
      settleAsCurrentGeneration && isTerminal && !isBackgroundEvent && !preDispatchReservation;
    if (terminalBoundaryObserved && !lateErrorAfterDoneSnapshot && !reservationWindowLeftover) {
      const control = this.turnControlState;
      this.completedPiPlanTurnGeneration = control?.generation === resolvedGeneration && control.piPlanTurn
        && event.type === 'done' && (event.data as { status?: unknown } | null)?.status === 'completed'
        ? resolvedGeneration : null;
      if (!fromEventLoop && control?.generation === resolvedGeneration && control.acpPlanTurnId) {
        event.data = { ...(event.data as object), acpPlanTurnId: control.acpPlanTurnId };
      }
      this.terminalEventObservedGeneration = this.turnGeneration;
      if (fromEventLoop) {
        this.providerTerminalObservedGeneration = this.turnGeneration;
      }
      this.lastObservedTerminalGeneration = this.turnGeneration;
      this.lastObservedTerminalKind = event.type === 'error' ? 'error' : 'done';
      if (event.type === 'error') {
        this.terminalEventObservedKind = 'error';
        if (event[ERROR_DRAIN_COMPLETE] === true) this.clearTerminalErrorDrain();
        else this.armTerminalErrorDrain(this.turnGeneration);
      } else {
        if (!sameGenerationError) {
          this.terminalEventObservedKind = 'done';
          this.terminalEventObservedErrorMessage = null;
          this.terminalEventObservedErrorSignals = null;
        }
        this.clearTerminalErrorDrain();
      }
    } else if (
      this.agentKind === 'codex' &&
      isCurrentGeneration &&
      event.type === 'status' &&
      (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false &&
      this.terminalErrorDrainGeneration === this.turnGeneration
    ) {
      this.clearTerminalErrorDrain();
    } else if (
      event.type === 'done' &&
      !isBackgroundEvent &&
      this.terminalErrorDrainGeneration !== null &&
      this.lastObservedTerminalKind === 'error' &&
      this.terminalErrorDrainGeneration === this.lastObservedTerminalGeneration
    ) {
      this.clearTerminalErrorDrain();
    }
    if (this.isProviderInitiatedTurnStart(event, isBackgroundEvent, isCurrentGeneration)) {
      this.providerInitiatedTurnRevision++;
      try {
        this.turnLifecycleObserver?.onProviderInitiatedTurn?.(resolvedGeneration);
      } catch (error) {
        this.logger.warn('provider-initiated turn observer failed', {
          turnGeneration: resolvedGeneration,
          error: String(error),
        });
      }
    }
    const listenerEvent = redactEventForListeners(event);
    if (
      terminalBoundaryObserved &&
      event.type === 'error' &&
      this.terminalEventObservedKind === 'error'
    ) {
      const snapshot = this.readRedactedTerminalErrorSnapshot(listenerEvent);
      this.terminalEventObservedErrorMessage = snapshot.message;
      this.terminalEventObservedErrorSignals = snapshot.signals;
    } else if (
      isTerminal &&
      !isBackgroundEvent &&
      this.isUnacceptedCurrentSend() &&
      (!settleAsCurrentGeneration || preDispatchReservation)
    ) {
      this.rememberReservationWindowPriorTerminal(event, listenerEvent);
    }
    if (isCurrentGeneration && isTerminal && !isBackgroundEvent && !lateErrorAfterDoneSnapshot && !reservationWindowLeftover) {
      if (!this.isSilentStopDoneEvent(event)) this.retirementContinuationGeneration = null;
      this.unsolicitedTurnGeneration = null;
      this.clearTurnControl(resolvedGeneration);
    }
    const isLeftoverProductTerminal =
      !isBackgroundEvent &&
      !settlesUnsettledPriorDuringPreDispatch &&
      (
        resolvedGeneration < this.turnGeneration ||
        preDispatchReservation ||
        lateErrorAfterDoneSnapshot ||
        reservationWindowLeftover
      ) &&
      (isTerminal || this.isIdleStatusEvent(event));
    if (isTerminal && !isBackgroundEvent && !isLeftoverProductTerminal) {
      try {
        const pending = this.turnLifecycleObserver?.onTerminal({
          turnGeneration: resolvedGeneration,
          event: listenerEvent,
          isCurrentGeneration,
        });
        if (pending) {
          void Promise.resolve(pending).catch((error) => {
            this.logger.warn('turn lifecycle terminal cleanup failed', {
              turnGeneration: resolvedGeneration,
              error: String(error),
            });
          });
        }
      } catch (error) {
        this.logger.warn('turn lifecycle terminal cleanup failed', {
          turnGeneration: resolvedGeneration,
          error: String(error),
        });
      }
    }
    if (!isLeftoverProductTerminal) {
      this.holdableFanOutEvent =
        fromEventLoop && isCurrentGeneration && !isBackgroundEvent && !isTerminalTurnEvent(event)
          ? event
          : null;
      try {
        for (const listener of this.eventListeners) {
          try { listener(listenerEvent); } catch (e) { this.logger.error('event listener threw', { error: String(e) }); }
        }
      } finally {
        this.holdableFanOutEvent = null;
      }
    }
    if (isBackgroundEvent) return;
    if (isCurrentGeneration && isTerminal && !isLeftoverProductTerminal) {
      this.currentTurnOrigin = null;
      this.currentTurnAttemptToken = null;
      this.clearTurnStallWatchdog();
      if (
        fromEventLoop &&
        this.status !== 'aborting' &&
        !this.isTurnRunning() &&
        !this.hasUnsettledTurn()
      ) {
        this.retireAbortRecoveryForGeneration(this.turnGeneration);
      }
      this.finishRetirementIfSettled();
    } else if (isCurrentGeneration && isTurnWatchdogLivenessEvent(event)) {
      this.armTurnStallWatchdog();
    }
    if (isCurrentGeneration) this.observeToolLoop(event, resolvedGeneration);
  }

  private toolLoopControlFor(generation: number): TurnControlState | null {
    const control = this.turnControlState;
    if (!control?.toolLoopMonitor || control.generation !== generation ||
      generation !== this.turnGeneration || this.status !== 'active' || this.closePromise ||
      this.terminationStarted || this.pendingInteractions > 0 ||
      control.gracefulStopState !== 'none') return null;
    return control;
  }

  private observeToolLoop(event: AgentEvent, generation: number): void {
    if (event.type !== 'text' && event.type !== 'tool_use' && event.type !== 'tool_result_full' && event.type !== 'tool_result') return;
    if (event.turnScope === 'background' || event.sessionInstanceId !== this.instanceId) return;
    const data = event.data && typeof event.data === 'object'
      ? event.data as Record<string, unknown> : {};
    if (data.runtimeActivity === 'snapshot') return;
    this.trackToolResultSummaries(event, data, generation);
    const control = this.toolLoopControlFor(generation);
    if (!control?.toolLoopMonitor) return;
    if (event.type === 'text') {
      if (typeof data.text === 'string') control.toolLoopMonitor.onAssistantText(data.text, data.isFinal === true);
      return;
    }
    if (event.type === 'tool_result') {
      const pending = control.pendingToolLoop;
      if (!pending || !Array.isArray(data.toolUseIds) || !data.toolUseIds.includes(pending.toolUseId)) return;
      control.pendingToolLoop = null;
      this.interruptToolLoop(pending.verdict, generation);
      return;
    }
    if (typeof data.toolUseId !== 'string' || control.pendingToolLoop) return;
    if (event.type === 'tool_use') {
      control.toolLoopMonitor.onToolUse(data.toolUseId, data.toolName, data.input);
      return;
    }
    if (event.type !== 'tool_result_full' || typeof data.fullText !== 'string') return;
    const verdict = control.toolLoopMonitor.onToolResult(
      data.toolUseId, data.outputOmitted === 'oversized' ? null : data.fullText, data.isError === true,
    );
    if (verdict.kind !== 'hard') return;
    control.pendingToolLoop = { toolUseId: data.toolUseId, verdict };
  }

  private trackToolResultSummaries(event: AgentEvent, data: Record<string, unknown>, generation: number): void {
    const control = this.turnControlState;
    if (!control || control.generation !== generation) return;
    if (event.type === 'tool_result_full' && typeof data.toolUseId === 'string') {
      control.awaitingToolResultSummaries.add(data.toolUseId);
    } else if (event.type === 'tool_result' && Array.isArray(data.toolUseIds)) {
      for (const id of data.toolUseIds) if (typeof id === 'string') control.awaitingToolResultSummaries.delete(id);
    }
  }

  private interruptReviewedToolLoop(verdict: HardToolLoopVerdict, generation: number): void {
    const control = this.toolLoopControlFor(generation);
    if (!control || control.pendingToolLoop) return;
    const awaiting = [...control.awaitingToolResultSummaries].at(-1);
    if (awaiting !== undefined) {
      control.pendingToolLoop = { toolUseId: awaiting, verdict };
      return;
    }
    this.interruptToolLoop(verdict, generation);
  }

  private interruptToolLoop(verdict: HardToolLoopVerdict, generation: number): void {
    this.fanOutEvent({
      type: 'error',
      data: {
        message: `Repeated tool calls (${verdict.count}) indicate a tool loop; this turn was interrupted. You can send the next message to continue.`,
        isTerminal: true,
        reason: 'tool_use_loop_detected',
        toolLoop: {
          kind: verdict.reason,
          count: verdict.count,
          ...(verdict.invalidArgs ? { invalidArgs: verdict.invalidArgs } : {}),
        },
      },
      source: this.eventSource,
    });
    if (generation !== this.turnGeneration) return;
    this.pendingToolLoopRecovery = {
      kind: verdict.reason,
      count: verdict.count,
      ...(verdict.toolName ? { toolName: verdict.toolName } : {}),
    };
    void this.abort().catch((error) => {
      this.logger.warn('tool loop interrupt failed', { error: String(error) });
    });
  }

  beginProjectImportWait(): () => void {
    const wait = { generation: this.turnGeneration, deadline: Date.now() + 62 * 60_000 };
    this.projectImportWaits.add(wait);
    this.armTurnStallWatchdog();
    return () => {
      if (this.projectImportWaits.delete(wait) && wait.generation === this.turnGeneration) {
        this.armTurnStallWatchdog();
      }
    };
  }

  private clearTurnStallWatchdog(refresh = false): void {
    if (this.turnStallTimer) {
      clearTimeout(this.turnStallTimer);
      this.turnStallTimer = null;
    }
    this.turnStallRemainingMs = 0;
    this.turnStallSliceStartedAt = 0;
    this.turnStallSliceMs = 0;
    this.turnStallLastActivityAt = 0;
    if (!refresh && this.turnStallDiagnosticState === 'armed') {
      this.logger.info('turn stall watchdog disarmed', { status: this.status });
      this.turnStallDiagnosticState = 'idle';
    }
  }

  private clearTerminalErrorDrain(): void {
    if (this.terminalErrorDrainTimer) {
      clearTimeout(this.terminalErrorDrainTimer);
      this.terminalErrorDrainTimer = null;
    }
    this.terminalErrorDrainGeneration = null;
  }

  private armTerminalErrorDrain(generation: number): void {
    this.clearTerminalErrorDrain();
    this.terminalErrorDrainGeneration = generation;
    const timer = setTimeout(() => {
      this.terminalErrorDrainTimer = null;
      if (this.terminalErrorDrainGeneration !== generation) return;
      this.logger.warn('terminal error drain timed out; closing session for rebuild', {
        generation,
        graceMs: TERMINAL_ERROR_DRAIN_GRACE_MS,
      });
      void this.closeFromRuntime().catch((error) => {
        this.logger.warn('terminal error drain close failed', { error: String(error) });
      });
    }, TERMINAL_ERROR_DRAIN_GRACE_MS);
    this.terminalErrorDrainTimer = timer;
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  private armTurnStallWatchdog(): void {
    const reason = this.turnStallMs <= 0 ? 'disabled'
      : this.status !== 'active' ? this.status
      : this.closePromise ? 'closing'
      : !this.isTurnRunning() && !this.hasUnsettledTurn() ? 'no-active-turn'
      : this.pendingInteractions > 0 ? 'pending-interaction'
      : this.hasRunningBackgroundTasks() ? 'background-task' : null;
    if (reason) {
      this.clearTurnStallWatchdog(true);
      if (this.turnStallDiagnosticState !== reason) {
        this.logger.info('turn stall watchdog suspended', { reason });
        this.turnStallDiagnosticState = reason;
      }
      return;
    }
    const now = Date.now();
    const effectiveEffort = this.handle.getEffectiveEffort
      ? this.handle.getEffectiveEffort()
      : this.handle.getEffort?.();
    let nextArmedTurnStallMs =
      !this.hasExplicitTurnStallMs && effectiveEffort === 'persistent'
        ? Math.max(this.turnStallMs, PERSISTENT_TURN_STALL_MS)
        : this.turnStallMs;
    for (const wait of this.projectImportWaits) {
      if (wait.generation !== this.turnGeneration || wait.deadline <= now) this.projectImportWaits.delete(wait);
      else nextArmedTurnStallMs = Math.max(nextArmedTurnStallMs, wait.deadline - now);
    }
    this.armedTurnStallMs = nextArmedTurnStallMs;
    this.turnStallRemainingMs = nextArmedTurnStallMs;
    this.turnStallLastActivityAt = now;
    if (this.turnStallDiagnosticState !== 'armed' || now - this.turnStallLastDiagnosticAt >= 60_000) {
      this.logger.info(this.turnStallDiagnosticState !== 'armed'
        ? 'turn stall watchdog armed' : 'turn stall watchdog refreshed', {
        timeoutMs: this.armedTurnStallMs,
        lastActivityAt: now,
        deadlineWithoutSuspendAt: now + this.armedTurnStallMs,
      });
      this.turnStallLastDiagnosticAt = now;
    }
    this.turnStallDiagnosticState = 'armed';
    if (
      this.turnStallTimer !== null
      && this.turnStallSliceStartedAt + this.turnStallSliceMs <= now + nextArmedTurnStallMs
    ) {
      return;
    }
    if (this.turnStallTimer) {
      clearTimeout(this.turnStallTimer);
      this.turnStallTimer = null;
    }
    this.armTurnStallSlice();
  }

  private armTurnStallSlice(): void {
    const slice = Math.min(this.turnStallRemainingMs, TURN_STALL_SLICE_MS);
    this.turnStallSliceStartedAt = Date.now();
    this.turnStallSliceMs = slice;
    this.turnStallTimer = setTimeout(() => {
      this.turnStallTimer = null;
      const now = Date.now();
      const elapsed = now - this.turnStallSliceStartedAt;
      if (elapsed > slice + TURN_STALL_SUSPEND_GAP_MS) {
        this.logger.info('turn stall watchdog skipped a suspended slice', {
          sliceMs: slice,
          elapsedMs: elapsed,
        });
        this.armTurnStallWatchdog();
        return;
      }
      if (this.turnStallLastActivityAt > this.turnStallSliceStartedAt) {
        this.turnStallRemainingMs =
          this.armedTurnStallMs - Math.max(0, now - this.turnStallLastActivityAt);
      } else {
        this.turnStallRemainingMs -= Math.max(0, elapsed);
      }
      if (this.turnStallRemainingMs > 0) {
        this.armTurnStallSlice();
        return;
      }
      this.onTurnStallTimeout();
    }, slice);
    (this.turnStallTimer as unknown as { unref?: () => void }).unref?.();
  }

  private hasRunningBackgroundTasks(): boolean {
    try {
      return (this.handle.listBackgroundTasks?.() ?? []).length > 0;
    } catch (e) {
      this.logger.warn('listBackgroundTasks threw while arming stall watchdog', { error: String(e) });
      return false;
    }
  }

  private onTurnStallTimeout(): void {
    if (this.status !== 'active' || this.closePromise) return;
    if (!this.isTurnRunning() && !this.hasUnsettledTurn()) return;
    if (this.pendingInteractions > 0) return;
    if (this.hasRunningBackgroundTasks()) return;
    const now = Date.now();
    const msSinceLastEvent = this.lastEventAt > 0 ? now - this.lastEventAt : null;
    const control =
      this.turnControlState?.generation === this.turnGeneration
        ? this.turnControlState
        : null;
    const activeToolCount = control
      ? control.activeToolIds.size + control.anonymousActiveTools
      : 0;
    const activeToolIds = control
      ? [...control.activeToolIds].slice(0, MAX_STALL_DIAGNOSTIC_TOOLS)
      : [];
    const activeTools = control
      ? activeToolIds.map((id) => {
          const label = control.activeToolLabels.get(id);
          return label ? `${label}/${id}` : id;
        })
      : [];
    this.logger.warn('turn stall watchdog tripped — no product activity, interrupting turn', {
      turnStallMs: this.armedTurnStallMs,
      lastEventType: this.lastEventType,
      msSinceLastEvent,
      ...(activeToolCount > 0 ? { activeToolCount } : {}),
      ...(activeTools.length > 0 ? { activeTools } : {}),
    });
    const minutes = Math.round(this.armedTurnStallMs / 60_000);
    const activeToolDetail = activeTools.length > 0
      ? `: ${activeTools.join(', ')}${activeToolCount > activeTools.length ? `, +${activeToolCount - activeTools.length} more` : ''}`
      : '';
    const stallCause = activeToolCount > 0
      ? `${activeToolCount} unfinished tool call${activeToolCount === 1 ? '' : 's'} still pending${activeToolDetail}`
      : 'upstream, tools and the agent subprocess were all silent';
    this.fanOutEvent({
      type: 'error',
      data: {
        message:
          `This turn produced no activity at all for ${minutes} minutes ` +
          `(${stallCause}); ` +
          'it was interrupted automatically. You can send the next message to continue.',
        isTerminal: true,
        reason: this.handle.isPreparingUserTurn?.()
          ? 'bridge_turn_no_event_timeout'
          : 'turn_no_event_timeout',
        turnStallMs: this.armedTurnStallMs,
        lastEventType: this.lastEventType,
        msSinceLastEvent,
        ...(activeToolCount > 0 ? { activeToolCount } : {}),
        ...(activeToolIds.length > 0 ? { activeToolIds } : {}),
      },
      source: this.eventSource,
    } as AgentEvent);
    this.scheduleAbortRecoveryCheck(STALL_ABORT_RECOVERY_GRACE_MS, 'stall-watchdog');
    void this.abort().catch((e) => {
      this.logger.warn('turn stall watchdog abort failed', { error: String(e) });
    });
  }

  private clearAbortRecoveryTimer(): void {
    if (this.abortRecoveryTimer) {
      clearTimeout(this.abortRecoveryTimer);
      this.abortRecoveryTimer = null;
    }
  }

  private cancelAbortRecovery(): void {
    this.abortRecoveryEpoch += 1;
    this.abortRecoveryScheduledFor = null;
    this.clearAbortRecoveryTimer();
  }

  private retireAbortRecoveryForGeneration(generation: number): void {
    if (this.abortRecoveryScheduledFor !== generation) return;
    this.cancelAbortRecovery();
  }

  private scheduleAbortRecoveryCheck(graceMs: number, trigger: 'stall-watchdog' | 'manual-abort'): void {
    const generation = this.turnGeneration;
    if (this.abortRecoveryScheduledFor === generation && this.abortRecoveryTimer !== null) return;
    this.abortRecoveryScheduledFor = generation;
    this.armAbortRecoverySlice(generation, graceMs, graceMs, trigger, ++this.abortRecoveryEpoch);
  }

  private armAbortRecoverySlice(
    generation: number,
    remainingMs: number,
    graceMs: number,
    trigger: 'stall-watchdog' | 'manual-abort',
    recoveryEpoch: number,
  ): void {
    this.clearAbortRecoveryTimer();
    const slice = Math.min(remainingMs, TURN_STALL_SLICE_MS);
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      if (this.abortRecoveryTimer === timer) this.abortRecoveryTimer = null;
      if (recoveryEpoch !== this.abortRecoveryEpoch) return;
      const elapsed = Date.now() - startedAt;
      if (elapsed > slice + TURN_STALL_SUSPEND_GAP_MS) {
        this.logger.info('abort recovery skipped a suspended slice', {
          trigger,
          sliceMs: slice,
          elapsedMs: elapsed,
        });
        this.armAbortRecoverySlice(generation, remainingMs, graceMs, trigger, recoveryEpoch);
        return;
      }
      const left = remainingMs - Math.max(0, elapsed);
      if (left > 0) {
        this.armAbortRecoverySlice(generation, left, graceMs, trigger, recoveryEpoch);
        return;
      }
      void this.recoverIfTurnStillRunning(generation, { graceMs, trigger });
    }, slice);
    this.abortRecoveryTimer = timer;
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  private async recoverIfTurnStillRunning(
    stalledGeneration: number,
    ctx: { graceMs: number; trigger: 'stall-watchdog' | 'manual-abort' },
  ): Promise<void> {
    if (this.status === 'closed' || this.closePromise) return;
    if (this.turnGeneration !== stalledGeneration) {
      this.logger.info('abort took effect; a newer turn is running — not closing session', {
        trigger: ctx.trigger,
        stalledGeneration,
        currentGeneration: this.turnGeneration,
      });
      return;
    }
    if (!this.isTurnRunning() && !this.hasUnsettledTurn()) {
      if (this.status !== 'aborting' || this.abortRecoveryScheduledFor !== stalledGeneration) {
        return;
      }
    }
    this.logger.error(
      'turn still running after abort — closing session so the next send can rebuild it',
      { trigger: ctx.trigger, graceMs: ctx.graceMs },
    );
    try {
      await this.closeFromRuntime();
    } catch (e) {
      this.logger.warn('abort recovery close failed', { trigger: ctx.trigger, error: String(e) });
    }
  }

  private releaseEventStreamHold(): void {
    this.eventStreamHoldFence = false;
    if (this.releaseEventStreamHoldWait) this.releaseEventStreamHoldWait();
    else this.pendingEventStreamHold = null;
  }

  private async drainEventStreamHold(): Promise<void> {
    const hold = this.pendingEventStreamHold;
    if (!hold) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome: readonly AgentEvent[] | 'released' | 'timeout' | null;
    try {
      outcome = await Promise.race([
        hold.followUps.catch((error: unknown) => {
          this.logger.warn('event stream hold follow-ups failed', { error: String(error) });
          return null;
        }),
        new Promise<'released'>((resolve) => {
          this.releaseEventStreamHoldWait = () => resolve('released');
        }),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.eventStreamHoldMs);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.pendingEventStreamHold = null;
      this.releaseEventStreamHoldWait = null;
    }
    if (outcome === 'timeout') {
      this.logger.warn('event stream hold timed out', {
        sourceType: hold.source.type,
        timeoutMs: this.eventStreamHoldMs,
      });
    }
    if (!Array.isArray(outcome) || this.terminationStarted) return;
    for (const followUp of outcome) {
      if (isTerminalTurnEvent(followUp)) continue;
      this.fanOutHostProjection(followUp, hold.source);
    }
  }

  private fanOutHostProjection(followUp: AgentEvent, source: AgentEvent): void {
    const event: AgentEvent = {
      ...followUp,
      source: source.source ?? followUp.source,
      hostProjection: true,
      sessionInstanceId: source.sessionInstanceId,
      sessionTurnGeneration: source.sessionTurnGeneration,
    };
    if (source.turnOrigin !== undefined) event.turnOrigin = source.turnOrigin;
    if (source.turnAttemptToken !== undefined) event.turnAttemptToken = source.turnAttemptToken;
    if (source.turnScope !== undefined) event.turnScope = source.turnScope;
    const listenerEvent = redactEventForListeners(event);
    for (const listener of this.eventListeners) {
      try { listener(listenerEvent); } catch (e) { this.logger.error('event listener threw', { error: String(e) }); }
    }
  }

  private resolveTerminalEventWaiters(event?: AgentEvent): void {
    if (event) {
      const resolve = this.terminalEventWaiters.get(event);
      if (!resolve) return;
      this.terminalEventWaiters.delete(event);
      resolve();
      return;
    }
    if (this.terminalEventWaiters.size === 0) return;
    const waiters = [...this.terminalEventWaiters.values()];
    this.terminalEventWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private waitForObservedTerminalEvent(event: AgentEvent): Promise<void> {
    if (
      this.observedTerminalEvents.has(event) ||
      !this.eventLoopStarted ||
      this.eventLoopEnded ||
      this.terminationStarted ||
      this.status === 'closed' ||
      this.status === 'error'
    ) {
      return Promise.resolve();
    }
    this.releaseEventStreamHold();
    return new Promise<void>((resolve) => {
      this.terminalEventWaiters.set(event, resolve);
    });
  }

  private async runEventLoop(): Promise<void> {
    try {
      const iterator = this.handle.events()[Symbol.asyncIterator]();
      while (true) {
        const preDispatch = this.isPreDispatchReservation();
        const awaitingGeneration = preDispatch
          ? Math.max(0, this.turnGeneration - 1)
          : this.turnGeneration;
        const awaitingCanAdoptNextGeneration =
          awaitingGeneration === 0 ||
          this.terminalEventObservedGeneration === awaitingGeneration ||
          (preDispatch && this.pendingPriorGeneration === null);
        this.eventLoopAwaiting = true;
        let result: IteratorResult<AgentEvent>;
        try {
          if (this.pendingEventStreamHold) await this.drainEventStreamHold();
          result = await iterator.next();
        } finally {
          this.eventLoopAwaiting = false;
          this.eventStreamHoldFence = false;
        }
        if (result.done) break;
        const event = result.value;
        this.releaseSendReservationIfObserved();
        let observedGeneration = awaitingGeneration;
        if (
          awaitingCanAdoptNextGeneration &&
          this.turnGeneration === awaitingGeneration + 1 &&
          !this.isPreDispatchReservation() &&
          !this.shouldHoldGenerationAdoption(event, awaitingGeneration)
        ) {
          observedGeneration = this.turnGeneration;
        }
        const terminalOwner = readSessionSendTerminalOwner(event);
        if (terminalOwner === this.turnGeneration) {
          event.sessionTurnGeneration = terminalOwner;
          observedGeneration = terminalOwner;
        }
        if (this.terminationStarted) {
          this.resolveTerminalEventWaiters();
          continue;
        }
        if (
          this.isHostShuttingDown() &&
          isTerminalAgentErrorEvent(event) &&
          !this.isTurnRunning() &&
          !this.hasUnsettledTurn()
        ) {
          continue;
        }
        if (
          this.imProjectQuery?.requested &&
          !this.imProjectQuery.snapshot?.activated &&
          event.turnScope !== 'background' &&
          (event.type === 'text' || event.type === 'thinking')
        ) {
          continue;
        }
        this.fanOutEvent(event, observedGeneration, awaitingGeneration, true);
        if (event.type === 'done' || isTerminalAgentErrorEvent(event)) {
          this.observedTerminalEvents.add(event);
          this.resolveTerminalEventWaiters(event);
        }
      }
    } catch (e) {
      if (this.terminationStarted || this.status === 'closed') return;
      const detail = redactSensitiveText(String(e));
      this.logger.error('event loop crashed', {
        error: detail,
        ...(e instanceof Error && e.stack ? { stack: redactSensitiveText(e.stack) } : {}),
      });
      try {
        await this.closeFromRuntime(`Session event loop stopped unexpectedly: ${detail}`);
      } catch (closeError) {
        this.logger.warn('event-loop crash handle close failed', { error: redactSensitiveText(String(closeError)) });
      }
      return;
    } finally {
      this.eventLoopEnded = true;
      this.resolveTerminalEventWaiters();
    }
    if (this.terminationStarted || this.status === 'closed' || this.status === 'error') return;
    const unfinishedTurn =
      this.hasUnsettledTurn();
    let handleDiag: Record<string, string | number | boolean | null> | undefined;
    try {
      const rawDiag = this.handle.getCloseDiagnostics?.();
      if (rawDiag && typeof rawDiag === 'object') {
        handleDiag = {};
        for (const [k, v] of Object.entries(rawDiag)) {
          if (typeof v === 'string') handleDiag[k] = redactSensitiveText(v).slice(0, 128);
          else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || v === null) handleDiag[k] = v;
        }
      }
    } catch { }
    const loopMeta = {
      unfinishedTurn,
      turnGeneration: this.turnGeneration,
      lastEventType: this.lastEventType,
      lastProductActivityAgoMs: this.lastEventAt > 0 ? Math.max(0, Date.now() - this.lastEventAt) : null,
      handleTurnRunning: this.isHandleTurnRunning(),
      ...(handleDiag ? { handle: handleDiag } : {}),
    };
    if (unfinishedTurn) {
      this.logger.warn('event loop ended unexpectedly mid-turn without a terminal event', loopMeta);
    } else {
      this.logger.debug('event loop ended (handle dead), auto-closing session', loopMeta);
    }
    this.runtimeInitiatedClose = true;
    this.terminationStarted = true;
    this.closePromise = Promise.resolve();
    const remoteRecoveryReason = handleDiag?.remoteRecoveryReason;
    this.settleUnfinishedTurn('Session event loop stopped unexpectedly without a terminal event',
      remoteRecoveryReason === REMOTE_RUN_ENDED_REASON || remoteRecoveryReason === REMOTE_RUN_MANUAL_RECOVERY_REASON
        ? remoteRecoveryReason : 'session_event_loop_crashed');
    this.clearTurnStallWatchdog();
    this.cancelSendReservation(this.sendReservation);
    this.sendReservation = null;
    this.unacceptedSendGeneration = null;
    this.currentTurnOrigin = null;
    this.currentTurnAttemptToken = null;
    this.turnControlState?.toolLoopMonitor?.dispose();
    this.turnControlState = null;
    this.setStatus('closed');
    this.eventListeners.clear();
    this.runtimeRecoveryListeners.clear();
    this.statusListeners.clear();
    this.interactionListener = null;
  }

  private isHandleTurnRunning(): boolean {
    return this.handle.isTurnRunning?.() ?? false;
  }

  private releaseSendReservationIfObserved(reservation = this.sendReservation): void {
    if (!reservation || this.sendReservation !== reservation) return;
    if (reservation.phase === 'accepting') return;
    if (this.isHandleTurnRunning()) {
      this.sendReservation = null;
    }
  }

  private cancelSendReservation(reservation: SendReservation | null): void {
    if (!reservation || reservation.cancelled) return;
    reservation.cancelled = true;
    reservation.abortController.abort();
  }

  private attachExternalCancellation(reservation: SendReservation, signal?: AbortSignal): () => void {
    if (!signal) return () => undefined;
    const onAbort = () => this.cancelSendReservation(reservation);
    if (signal.aborted) {
      onAbort();
      return () => undefined;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  private async waitForGateOrAbort(gate: Promise<unknown>, signal?: AbortSignal): Promise<boolean> {
    if (!signal) {
      await gate;
      return false;
    }
    if (signal.aborted) return true;
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([gate, aborted]);
      return signal.aborted;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private isPreDispatchReservation(): boolean {
    return (
      this.sendReservation !== null &&
      this.sendReservation.generation === this.turnGeneration &&
      this.sendReservation.phase === 'accepting'
    );
  }

  private shouldHoldGenerationAdoption(
    event: AgentEvent,
    awaitingGeneration: number,
  ): boolean {
    if (awaitingGeneration <= 0) return false;
    const priorObservedError =
      (
        this.lastObservedTerminalGeneration === awaitingGeneration &&
        this.lastObservedTerminalKind === 'error'
      ) ||
      (
        this.terminalObservedDuringReservation?.kind === 'error' &&
        awaitingGeneration === this.turnGeneration - 1
      );
    if (!priorObservedError) return false;
    if (this.isNewTurnProgressEvent(event) || this.isForegroundRunningStatus(event)) {
      return false;
    }
    if (this.isSilentStopDoneEvent(event)) return false;
    if (event.type !== 'done') return false;
    return this.isUnacceptedCurrentSend();
  }

  private isUnacceptedCurrentSend(): boolean {
    const reservation = this.sendReservation;
    if (reservation && reservation.generation === this.turnGeneration) {
      return !reservation.accepted;
    }
    return this.unacceptedSendGeneration === this.turnGeneration;
  }

  private isForegroundRunningStatus(event: AgentEvent): boolean {
    if (event.turnScope === 'background') return false;
    if (event.type !== 'status') return false;
    return (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === true;
  }

  private createSessionRunningError(): Error {
    const err = new Error(`SESSION_RUNNING: Session ${this.id} is already running a turn`);
    (err as { code?: string }).code = 'SESSION_RUNNING';
    return err;
  }
}

export function generateSessionId(): string {
  return randomUUID();
}

const STEER_CONTEXT_NOTE =
  '(Steer note: This message arrived during the current turn. In your final response, account for both the original request and this input. '
  + 'If it changes or replaces earlier instructions, follow the updated request and explain what changed. '
  + 'If it adds separate information or work, cover both with an appropriate level of detail. Do not silently omit either.)';

function isRuntimeSlashInput(content: UserMessage['content'], handle: AgentSessionHandle): boolean {
  const firstText = typeof content === 'string' ? content : content.filter((block) => block.type === 'text').find((block) => block.text.trim())?.text;
  const slashName = firstText?.trimStart().match(/^\/([^\s]*)(?:\s|$)/)?.[1];
  return slashName !== undefined && (
    !slashName.includes('/') || slashName.startsWith('skill:')
    || handle.getRuntimeCapabilities?.()?.authorizedSlashCommandNames?.includes(slashName)
    || (handle.getPluginEngineCommandNames?.().some((name) => name === slashName || name === `/${slashName}`) ?? false)
  );
}

function withToolLoopRecoveryNote(message: UserMessage, note: string): UserMessage {
  const { content } = message;
  return {
    ...message,
    content: typeof content === 'string'
      ? `${content}\n\n---\n${note}`
      : [...content, { type: 'text', text: note }],
  };
}

function withSteerContextNote(message: UserMessage, handle: AgentSessionHandle): UserMessage {
  const { content } = message;
  if (isRuntimeSlashInput(content, handle)) return message;
  if (typeof content === 'string' ? !content.trim()
    : !content.some((block) => block.type !== 'text' || block.text.trim())) return message;

  const escapeNote = (text: string) => text.replace(/^([^\S\r\n]*)\((Steer note:)/gim, '$1（$2');
  const suffix = `\n\n---\n${STEER_CONTEXT_NOTE}`;
  return {
    ...message,
    content: typeof content === 'string'
      ? escapeNote(content) + suffix
      : [
          ...content.map((block) => block.type === 'text' ? { ...block, text: escapeNote(block.text) } : block),
          { type: 'text', text: suffix },
        ],
  };
}

function summarizeUserMessage(msg: UserMessage): Record<string, unknown> {
  if (typeof msg.content === 'string') {
    return {
      contentType: 'string',
      textLen: msg.content.length,
      textPreview: msg.content.slice(0, 80) + (msg.content.length > 80 ? '…' : ''),
    };
  }
  let textLen = 0;
  let imageCount = 0;
  let fileCount = 0;
  let mentionCount = 0;
  let firstTextPreview: string | undefined;
  for (const block of msg.content) {
    if (block.type === 'text') {
      textLen += block.text.length;
      if (firstTextPreview === undefined) {
        firstTextPreview = block.text.slice(0, 80) + (block.text.length > 80 ? '…' : '');
      }
    } else if (block.type === 'image') {
      imageCount += 1;
    } else if (block.type === 'file') {
      fileCount += 1;
    } else if (block.type === 'mention') {
      mentionCount += 1;
    }
  }
  return {
    contentType: 'array',
    blockCount: msg.content.length,
    textLen,
    imageCount,
    fileCount,
    mentionCount,
    textPreview: firstTextPreview,
  };
}
