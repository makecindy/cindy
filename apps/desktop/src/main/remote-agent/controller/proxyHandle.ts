import { ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT } from '@cindy/maker-shared/session-identity';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import fsp from 'node:fs/promises';
import {
  expandMessageContentSlashInvocation,
  isTerminalAgentErrorEvent,
  markSessionSendTerminal,
  readSessionSendTerminalStatus,
  MAIN_OWNED_SEND_CONTEXT,
  TurnDispatchRejectedError,
} from '@cindy/maker-core';

import { DeviceLinkError, type RemoteAgentMethod, type RemoteAgentReply, type RemoteAgentReverseRequest, type RemoteAgentTeardownReason } from '@cindy/device-link';
import type {
  AgentEvent,
  AgentKind,
  AgentSessionHandle,
  AgentSessionTeardownOptions,
  BackgroundTaskSnapshot,
  Capabilities,
  Effort,
  EngineKind,
  InteractionDecision,
  InteractionRequest,
  InteractionResolver,
  ManualCompactReading,
  ModelCompactionPolicy,
  SendOptions,
  TurnContinuationCancellationReason,
  TurnContinuationState,
  UsageSnapshot,
  UserMessage,
} from '@cindy/maker-core';

import { isClaudeLiveAccountRejection } from '../subscriptionAccountRejection';
import { sharedTurnRejectionDiagnostic } from '../sharedTurnRejection';
import { markUndeliveredSend } from '../undeliveredSend';
import type { ExecutorAction } from '../executor/gate';
import type { ExecutorConfirmation } from '../executor/executor';
import type { ExecutorWorkspace } from '../executor/workspace';
import { resolveExecutorShell } from '../executor/shell';
import { normalizeAgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { describePermissionAction } from '@cindy/maker-shared';
import {
  hasProviderShareCredentialSessionApproval,
  hasProviderShareCredentialTrustShare,
  isProviderShareCredentialSessionApproval,
  isProviderShareCredentialTrustShare,
} from '../../../shared/providerShareCredentialConsent';
import { registerSharedProviderTrustAction } from './sharedProviderTrustActions';
import { assertRemoteRuntimeSelectionReceipt, encodeSendOptions, encodeUserMessage } from '../wire';
import { clearRemoteSendRejection, rememberRemoteSendRejection, type RemoteSendHop } from '../sendDiagnostics';
import { isRetryableLinkError, RemoteAgentRemoteError, type RemoteAgentRunClient } from './runClient';
import { localPlanReview, RemoteEventProjection } from './eventProjection';
import { RemoteTurnTerminalOwnership, startsRemoteProductTurn } from '../turnLifecycle';

const MAX_REMEMBERED_SEND_CALLBACKS = 64;

export interface RemoteStartedInfo {
  id: string;
  agentKind: EngineKind;
  model: string;
  shadowDir: string;
  mirrorRoot?: string;
  previousMirrorRoots?: string[];
  extraDirs?: string[];
  writableDirs?: string[];
  virtualWorkspace?: boolean;
  imessageSendContext?: boolean;
  cindySendContext?: boolean;
  methods: string[];
  state: Record<string, unknown>;
  requestSessionId?: string;
  codexProxyActive?: boolean;
  codexHostKey?: string;
  codexCindyRemoteCompactionCompatible?: boolean;
  codexProductPromptDelivery?: { threadId: string; historyHasProductPrompt: boolean };
}

export function parseStartedInfo(value: Record<string, unknown>, kind: EngineKind): RemoteStartedInfo {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const id = str(value.id);
  if (!id) throw new Error('[REMOTE_AGENT_INVALID] the other computer returned an invalid session');
  const delivery = value.codexProductPromptDelivery as Record<string, unknown> | undefined;
  return {
    id,
    agentKind: kind,
    model: str(value.model) ?? '',
    shadowDir: str(value.shadowDir) ?? '',
    virtualWorkspace: value.virtualWorkspace === true,
    imessageSendContext: value.imessageSendContext === true,
    cindySendContext: value.cindySendContext === true,
    ...(str(value.mirrorRoot) ? { mirrorRoot: str(value.mirrorRoot) } : {}),
    previousMirrorRoots: Array.isArray(value.previousMirrorRoots) ? value.previousMirrorRoots.filter((item): item is string => typeof item === 'string') : [],
    extraDirs: Array.isArray(value.extraDirs) ? value.extraDirs.filter((item): item is string => typeof item === 'string') : [],
    writableDirs: Array.isArray(value.writableDirs) ? value.writableDirs.filter((item): item is string => typeof item === 'string') : [],
    methods: Array.isArray(value.methods) ? value.methods.filter((m): m is string => typeof m === 'string') : [],
    state: value.state && typeof value.state === 'object' ? value.state as Record<string, unknown> : {},
    ...(str(value.requestSessionId) ? { requestSessionId: str(value.requestSessionId) } : {}),
    ...(typeof value.codexProxyActive === 'boolean' ? { codexProxyActive: value.codexProxyActive } : {}),
    ...(str(value.codexHostKey) ? { codexHostKey: str(value.codexHostKey) } : {}),
    ...(typeof value.codexCindyRemoteCompactionCompatible === 'boolean'
      ? { codexCindyRemoteCompactionCompatible: value.codexCindyRemoteCompactionCompatible }
      : {}),
    ...(delivery && typeof delivery.threadId === 'string' && typeof delivery.historyHasProductPrompt === 'boolean'
      ? { codexProductPromptDelivery: { threadId: delivery.threadId, historyHasProductPrompt: delivery.historyHasProductPrompt } }
      : {}),
  };
}

class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly items: Array<AgentEvent | (() => AgentEvent[])> = [];
  private waiter: (() => void) | null = null;
  private ended = false;
  private finalEvents: (() => AgentEvent[]) | undefined;
  private readonly onYielded?: (event: AgentEvent) => void;

  constructor(onYielded?: (event: AgentEvent) => void) {
    this.onYielded = onYielded;
  }

  push(event: AgentEvent | (() => AgentEvent[])): void {
    if (this.ended) return;
    this.items.push(event);
    this.waiter?.();
    this.waiter = null;
  }

  end(finalEvents?: () => AgentEvent[]): void {
    this.finalEvents = finalEvents;
    this.ended = true;
    this.waiter?.();
    this.waiter = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.items.length) {
        const item = this.items.shift()!;
        if (typeof item === 'function') {
          for (const event of item()) {
            try { yield event; } finally { this.onYielded?.(event); }
          }
        } else {
          try { yield item; } finally { this.onYielded?.(item); }
        }
        continue;
      }
      if (this.ended) {
        const events = this.finalEvents?.();
        this.finalEvents = undefined;
        if (events) {
          for (const event of events) {
            try { yield event; } finally { this.onYielded?.(event); }
          }
        }
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

const EXEC_TOOLS = new Set(['bash', 'powershell', 'exec', 'exec_command', 'shell', 'commandexecution']);
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'filechange', 'file_change']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'glob']);

export function innerShellScript(command: string): string {
  const match = /^(?:\S*\/)?(?:ba|z|da|k)?sh -l?c '((?:[^']|'\\'')*)'$/.exec(command.trim());
  return match ? match[1].replace(/'\\''/g, "'") : command;
}

export function approvalActionsFor(
  request: InteractionRequest,
  workspace: ExecutorWorkspace,
  pluginEngine = false,
  cwd = workspace.workingDir,
): ExecutorAction[] {
  if (request.kind !== 'permission') return [];
  const input = request.input ?? {};
  if (pluginEngine) {
    const action = describePermissionAction(request.toolName, input);
    const tool = request.toolName.toLowerCase();
    if (tool === 'bash' && action.kind === 'command' && action.preview === input.command) {
      return [{
        kind: 'exec',
        command: workspace.mapCommand(action.preview, resolveExecutorShell().dialect),
        cwd,
      }];
    }
    const reads = tool === 'read';
    if (!reads && tool !== 'write' && tool !== 'edit' && tool !== 'notebookedit') return [];
    const target = tool === 'notebookedit' ? input.notebook_path : input.file_path;
    if (action.kind !== (reads ? 'file-read' : 'file-write') || action.preview !== target) return [];
    try {
      const path = workspace.resolve(action.preview, cwd);
      return reads ? [{ kind: 'read', path, exactFileApproval: true }] : [{ kind: 'write', path }];
    } catch {
      return [];
    }
  }
  const name = request.toolName.replace(/^mcp__cindy_exec__/, '').toLowerCase();
  const actions: ExecutorAction[] = [];
  if (EXEC_TOOLS.has(name)) {
    const raw = input.command;
    const command = typeof raw === 'string'
      ? raw
      : Array.isArray(raw) && raw.every((part) => typeof part === 'string') ? (raw as string[]).join(' ') : undefined;
    const cwd = typeof input.cwd === 'string' ? workspace.resolve(input.cwd) : workspace.workingDir;
    if (command) actions.push({ kind: 'exec', command: workspace.mapCommand(innerShellScript(command)), cwd });
  }
  if (Array.isArray(input.changes)) {
    for (const change of input.changes as Array<{ path?: unknown }>) {
      if (typeof change?.path !== 'string' || !change.path) continue;
      try {
        actions.push({ kind: 'write', path: workspace.resolve(change.path) });
      } catch {
      }
    }
  }
  const target = ['file_path', 'path', 'notebook_path']
    .map((key) => input[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  if (target && (WRITE_TOOLS.has(name) || READ_TOOLS.has(name))) {
    try {
      actions.push({ kind: READ_TOOLS.has(name) ? 'read' : 'write', path: workspace.resolve(target) });
    } catch {
    }
  }
  if (name === 'webfetch' && typeof input.url === 'string' && input.url.trim()) {
    actions.push({ kind: 'fetch', url: input.url.trim() });
  }
  return actions;
}

export interface RemoteAgentLink {
  guardRunForArchive?(runId: string, phase: 'check' | 'seal'): boolean;
  live(): Promise<RemoteAgentRunClient | null>;
  ensure(): Promise<RemoteAgentRunClient>;
  begin(): () => void;
  close(mode: 'close' | 'detach', reason: RemoteAgentTeardownReason): Promise<void>;
}

export function fixedRemoteAgentLink(client: RemoteAgentRunClient): RemoteAgentLink {
  return {
    live: async () => client,
    ensure: async () => client,
    begin: () => () => undefined,
    close: (mode, reason) => client.close(mode, reason),
  };
}

export interface SharedLiveQuotaRejection {
  readonly callId: string;
  readonly error: RemoteAgentRemoteError;
}

export interface SharedReconnectSendEvidence {
  handedToTransport: boolean;
  captureReopenQuota?: true;
  onReopenQuotaOfferCaptured?(): void;
  reopenQuotaRejection?: {
    error: unknown;
    offer?: { publish(): void; assertBeforeOpen(token: string | undefined): void };
  };
  captureLiveQuota?: 'initial' | 'replacement';
  assertBeforeWrite?(): void;
  onRequestWritten?(): void;
  liveQuotaRejection?: SharedLiveQuotaRejection;
  failure?: { kind: 'preparation' | 'rejected' | 'not-written' | 'unconfirmed'; error: unknown };
}

export interface SharedAccessTeardown extends AgentSessionTeardownOptions {
  reason: 'account-boundary';
  sharedAccessEnd: 'shared-grant-expired' | 'shared-permission-changed';
}

export interface RemoteHandleDeps {
  runId?: string;
  sendDiagnosticHop?: RemoteSendHop;
  runtimeSelectionDeviceId?: string;
  sharedReconnectSendEvidence?(): SharedReconnectSendEvidence | undefined;
  getExecutorCwd?(): string;
  isOrcaWorker?(): boolean;
  link?: RemoteAgentLink;
  client?: RemoteAgentRunClient;
  started: RemoteStartedInfo;
  workspace: ExecutorWorkspace;
  recordApproval(action: ExecutorAction): void;
  cancelPendingConfirmations?(): void;
  onAbort?(): void;
  onInvalidResumeSession?: (expectedSdkSessionId: string) => Promise<boolean>;
  readImage?: (path: string) => Promise<Buffer>;
  mapEvent?: (event: AgentEvent) => AgentEvent;
  newId(): string;
  onPermissionMode?: (mode: string) => void;
  onPlanMode?: (enabled: boolean) => void;
  onExecutionPlanMode?: (enabled: boolean | null) => void;
  onExtraDirs?: (dirs: string[], libraryRoot?: string | null) => void;
  onWritableDirs?: (dirs: string[]) => void;
  onVendorOptions?: (patch: Record<string, unknown>) => void;
  onModel?: (model: string, opts?: { providerId?: string | null; effort?: Effort; contextWindowBudget?: number | null; compactionPolicy?: ModelCompactionPolicy | null }) => void;
  onEffort?: (effort: Effort) => void;
  onFastMode?: (enabled: boolean | 'ultrafast') => void;
  onThinkingEnabled?: (enabled: boolean) => void;
  onAutoReviewFallback?: () => void;
  dispose(): Promise<void>;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
  takeGroupNewRound?(): boolean;
  listLocalBackgroundTasks?(): BackgroundTaskSnapshot[];
  stopLocalBackgroundTask?(taskId: string): boolean;
  findLocalBackgroundTaskOutputFile?(taskId: string): string | undefined;
  peekReconnectLocalBackgroundJobsNote?(): { note: string; consume(): void } | undefined;
  expandSlashInvocation?: (text: string) => Promise<string | null>;
}

export type LocalConfirmation = Omit<Extract<InteractionRequest, { kind: 'permission' }>, 'kind' | 'requestId'> & {
  onTrustShare?: () => Promise<void>;
};

export interface RemoteAgentHandleController {
  handle: AgentSessionHandle;
  onEvent(event: unknown, runId?: string): void;
  forkReadProjection(): RemoteEventProjection;
  emitLocalEvent(event: AgentEvent): void;
  onState(state: Record<string, unknown>): void;
  onRequest(request: RemoteAgentReverseRequest): Promise<RemoteAgentReply> | null;
  onClosed(reason: string, message?: string, runId?: string, errorCode?: string): void;
  onInterrupted(close: { reason: string; runId: string; endedRun?: 'native' | 'manual' | 'unclaimed' }, onUnsettled?: () => void): void;
  onIdleReclaimed(onDrained: (unfinished: boolean) => void): void;
  afterQueuedEvents(onDrained: () => void): void;
  hasActiveTurn(): boolean;
  hasRunningTurn(): boolean;
  onConnectionLost(): void;
  confirm(request: LocalConfirmation, signal?: AbortSignal): Promise<ExecutorConfirmation>;
  readState(): Readonly<Record<string, unknown>>;
  isQuiet(): boolean;
  onReconnected(started: RemoteStartedInfo, runId?: string): void;
  notifyResumeLost(): void;
}

function normalizeRunScope(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function scopeRemoteCodexSegmentId(id: string, runScope: string): string {
  const trimmed = id.trim();
  if (!trimmed) return id;
  if (trimmed.startsWith('codex-child:')) {
    return `codex-child:remote-run:${runScope}:${trimmed.slice('codex-child:'.length)}`;
  }
  if (trimmed.startsWith('codex:')) {
    return `codex:remote-run:${runScope}:${trimmed.slice('codex:'.length)}`;
  }
  return `remote-run:${runScope}:${trimmed}`;
}

export function scopeRemoteCodexUsageEvent(event: AgentEvent, runScope: string): AgentEvent {
  const normalizedScope = normalizeRunScope(runScope);
  if (!normalizedScope || event.source !== 'codex') return event;
  const data = event.data as { type?: unknown; usage?: { segments?: unknown } } | null | undefined;
  if (!data || typeof data !== 'object') return event;
  const isCodexReceiptEvent =
    event.type === 'account_usage' && data.type === 'codex/usage_receipt';
  const carriesCodexUsageSegments =
    event.type === 'done' || isCodexReceiptEvent || isTerminalAgentErrorEvent(event);
  if (!carriesCodexUsageSegments) return event;
  const usage = data.usage;
  if (!usage || typeof usage !== 'object' || !Array.isArray(usage.segments) || usage.segments.length === 0) {
    return event;
  }
  let changed = false;
  const segments = usage.segments.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const record = entry as { id?: unknown };
    if (typeof record.id !== 'string' || !record.id.trim()) return entry;
    const scopedId = scopeRemoteCodexSegmentId(record.id, normalizedScope);
    if (scopedId === record.id) return entry;
    changed = true;
    return { ...record, id: scopedId };
  });
  if (!changed) return event;
  return { ...event, data: { ...data, usage: { ...usage, segments } } };
}

export function createRemoteAgentHandle(deps: RemoteHandleDeps): RemoteAgentHandleController {
  const { started } = deps;
  let runEpoch = 0;
  let activeRunScope = normalizeRunScope(deps.runId) ?? normalizeRunScope(deps.client?.runId) ?? 'epoch-0';
  let imessageSendContext = started.imessageSendContext === true;
  let cindySendContext = started.cindySendContext === true;
  const link = deps.link ?? fixedRemoteAgentLink(deps.client!);
  type RemoteContinuationClaim = {
    id: number;
    state: TurnContinuationState;
    pendingBoundaryEvents: number;
    settled: boolean;
  };
  const continuationClaims = new Map<number, RemoteContinuationClaim>();
  const countedBoundaryEvents = new WeakSet<AgentEvent>();
  const continuationCancellationReasons = new Map<number, TurnContinuationCancellationReason>();
  const continuationListeners = new Set<(
    continuationId: number,
    state: TurnContinuationState,
    reason?: TurnContinuationCancellationReason,
  ) => void>();
  let activeContinuationId: number | null = null;
  const releaseSettledContinuationClaim = (claim: RemoteContinuationClaim) => {
    if (!claim.settled || claim.pendingBoundaryEvents > 0) return;
    continuationClaims.delete(claim.id);
    if (activeContinuationId === claim.id) activeContinuationId = null;
  };
  const notifyContinuationChange = (
    continuationId: number,
    nextState: TurnContinuationState,
    reason?: TurnContinuationCancellationReason,
  ) => {
    for (const listener of [...continuationListeners]) {
      try {
        listener(continuationId, nextState, reason);
      } catch {
      }
    }
  };
  const activateAwaitingContinuation = () => {
    if (activeContinuationId === null) return;
    const claim = continuationClaims.get(activeContinuationId);
    if (!claim || claim.state !== 'awaiting') return;
    claim.state = 'active';
    notifyContinuationChange(claim.id, 'active');
  };
  const settleActiveContinuation = () => {
    if (activeContinuationId === null) return;
    const claim = continuationClaims.get(activeContinuationId);
    activeContinuationId = null;
    if (!claim) return;
    claim.settled = true;
    releaseSettledContinuationClaim(claim);
  };
  const isRecoverableTerminalError = (event: AgentEvent): boolean => {
    if (!isTerminalAgentErrorEvent(event)) return false;
    const reason = (event.data as { reason?: unknown } | null | undefined)?.reason;
    return reason !== REMOTE_RUN_MANUAL_RECOVERY_REASON && reason !== 'user-revoked';
  };
  const cancelActiveContinuation = (reason: TurnContinuationCancellationReason) => {
    if (activeContinuationId === null) return;
    const claim = continuationClaims.get(activeContinuationId);
    activeContinuationId = null;
    if (!claim || claim.state === 'cancelled') return;
    claim.state = 'cancelled';
    claim.settled = true;
    continuationCancellationReasons.set(claim.id, reason);
    while (continuationCancellationReasons.size > MAX_REMEMBERED_SEND_CALLBACKS) {
      continuationCancellationReasons.delete(continuationCancellationReasons.keys().next().value as number);
    }
    notifyContinuationChange(claim.id, 'cancelled', reason);
    releaseSettledContinuationClaim(claim);
  };
  const queue = new EventQueue((event) => {
    if (!countedBoundaryEvents.delete(event)) return;
    if (typeof event.turnContinuationId !== 'number') return;
    const claim = continuationClaims.get(event.turnContinuationId);
    if (!claim) return;
    claim.pendingBoundaryEvents = Math.max(0, claim.pendingBoundaryEvents - 1);
    releaseSettledContinuationClaim(claim);
  });
  const projection = new RemoteEventProjection(deps.workspace);
  let state: Record<string, unknown> = { ...started.state };
  const hasPlanModeState = (): boolean => 'executionPlanMode' in state || 'planMode' in state;
  const isPlanModeExplicitlyUnsupported = (): boolean => {
    const caps = state.negotiatedCapabilities;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return false;
    const planCap = (caps as { planMode?: { supported?: unknown } }).planMode;
    return planCap?.supported === false;
  };
  const readExecutionPlanMode = (): boolean | null => {
    if ('executionPlanMode' in state) {
      return typeof state.executionPlanMode === 'boolean' ? state.executionPlanMode : null;
    }
    return typeof state.planMode === 'boolean' ? state.planMode : null;
  };
  let lastNotifiedExecutionPlanMode: boolean | null | undefined = undefined;
  const notifyExecutionPlanMode = (): void => {
    if (!hasPlanModeState() && !isPlanModeExplicitlyUnsupported()) return;
    const current = isPlanModeExplicitlyUnsupported() ? false : readExecutionPlanMode();
    if (current === lastNotifiedExecutionPlanMode) return;
    lastNotifiedExecutionPlanMode = current;
    deps.onExecutionPlanMode?.(current);
  };
  notifyExecutionPlanMode();
  const eventSource: AgentKind | undefined = started.agentKind === 'acp' ? undefined : started.agentKind;
  let resolver: InteractionResolver | null = null;
  const capabilityListeners = new Set<(capabilities: Capabilities) => void>();
  const notifyCapabilitiesIfChanged = (previous: unknown, next: unknown, force = false) => {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    if (capabilityListeners.size === 0) return;
    if (!force && JSON.stringify(previous) === JSON.stringify(next)) return;
    const caps = next as Capabilities;
    for (const listener of capabilityListeners) {
      try {
        listener(caps);
      } catch {
      }
    }
  };
  let disposed = false;
  let teardownRequested = false;
  let disposal: Promise<void> | null = null;
  const sendCallbacks = new Map<string, {
    onTranscriptUserEntry?: (entryId: string) => void | Promise<void>;
    onInteractionStateChange?: (state: 'waiting' | 'resolved' | 'cancelled') => void;
  }>();
  const readImage = deps.readImage ?? ((file: string) => fsp.readFile(file));
  let supported = new Set(started.methods);
  let carriedUsage: unknown;
  let rewindPending = false;
  let terminalOwnership = new RemoteTurnTerminalOwnership(state.turnRunning === true);
  let sendOwnerOptions: SendOptions | undefined;
  let terminalEventDelivered = false;
  let liveQuotaProgress: { callId: string; observed: boolean; cancelled?: true; deferredAccountError?: AgentEvent } | undefined;
  let abortRequested = false;
  let activeTurn = state.turnRunning === true;
  let interruption = 0;
  let lastCloseDiagnostic: { reason: string; runId?: string; recoveryReason?: string } | null = null;

  const hasActiveProductTurn = () => !abortRequested
    && (readSessionSendTerminalStatus(sendOwnerOptions) === 'unsettled' || activeTurn);

  const claude = started.agentKind === 'claude-code';
  const accountErrorMessage = (event?: AgentEvent): string | undefined => {
    const message = (event?.data as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message : undefined;
  };

  const isDeferredPreDispatchAccountError = (event: AgentEvent): boolean => {
    if (!isTerminalAgentErrorEvent(event)) return false;
    const data = event.data as { code?: unknown; message?: unknown } | null;
    if (claude) {
      const message = accountErrorMessage(event);
      if (!message) return false;
      const code = typeof data?.code === 'string' ? data.code : /^\[([A-Z_]+)\]/.exec(message)?.[1];
      return code !== undefined && code !== 'SUBSCRIPTION_ACCOUNT_LIMITED' && isClaudeLiveAccountRejection({ code, message });
    }
    return data?.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
      || (typeof data?.message === 'string' && data.message.startsWith('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]'));
  };

  const releaseRemoteBackgroundTasks = (closeReason: string): AgentEvent[] => {
    const remoteTasks = Array.isArray(state.backgroundTasks)
      ? (state.backgroundTasks as BackgroundTaskSnapshot[])
      : [];
    if (remoteTasks.length > 0 || (typeof state.pendingWake === 'number' && state.pendingWake > 0)) {
      state = { ...state, backgroundTasks: [], pendingWake: 0 };
    }
    return remoteTasks.flatMap((task) => {
      const provider = task.provider ?? started.agentKind;
      if (provider === 'pi' && task.taskType === 'pi_subagent') {
        return [];
      }
      const isNonSubagent = task.taskType === 'local_bash' || task.taskType === 'local_workflow';
      return [{
        type: 'agent_task_update',
        source: eventSource,
        turnScope: 'background',
        data: {
          taskId: task.taskId,
          status: 'failed',
          ...(task.taskType ? { taskType: task.taskType } : {}),
          ...(task.toolUseId ? { toolUseId: task.toolUseId, parentToolUseId: task.toolUseId } : {}),
          ...(task.title ? { title: task.title, description: task.title } : {}),
          provider,
          summary: `Remote run ended (${closeReason})`,
          ...(!isNonSubagent
            ? {
                subagentObservation: {
                  kind: 'terminal' as const,
                  logicalSubagentId: task.taskId,
                  ...(task.toolUseId ? { parentToolUseId: task.toolUseId } : {}),
                },
              }
            : {}),
        },
      }];
    });
  };

  const deliverRemoteEvent = (input: AgentEvent): void => {
    if (disposed) return;
    if (input.type === 'agent_task_update' && Array.isArray(state.backgroundTasks)) {
      const update = normalizeAgentTaskUpdate(input.data);
      if (update && update.status !== 'running') {
        const backgroundTasks = (state.backgroundTasks as BackgroundTaskSnapshot[]).filter(task => task.taskId !== update.taskId);
        if (backgroundTasks.length !== state.backgroundTasks.length) state = { ...state, backgroundTasks };
      }
    }
    let typed = input;
    const currentTerminal = terminalOwnership.observe(typed);
    const productProgress = startsRemoteProductTurn(typed);
    const continuationId = (typed.type === 'done' || typed.type === 'status')
      && typed.turnScope !== 'background'
      && typeof typed.turnContinuationId === 'number'
      ? typed.turnContinuationId
      : undefined;
    if (productProgress && liveQuotaProgress) liveQuotaProgress.observed = true;
    if (terminalEventDelivered && productProgress) {
      abortRequested = false;
      terminalEventDelivered = false;
      activeTurn = true;
      terminalOwnership.markRunning();
    }
    if (continuationId !== undefined) {
      if (activeContinuationId !== null && activeContinuationId !== continuationId) {
        settleActiveContinuation();
      }
      const existing = continuationClaims.get(continuationId);
      if (existing && existing.state !== 'cancelled') {
        activeContinuationId = continuationId;
      } else {
        continuationClaims.set(continuationId, {
          id: continuationId,
          state: 'awaiting',
          pendingBoundaryEvents: 0,
          settled: false,
        });
        activeContinuationId = continuationId;
      }
    } else if (productProgress) {
      activateAwaitingContinuation();
    } else if (currentTerminal) {
      settleActiveContinuation();
    }
    if (currentTerminal) terminalEventDelivered = true;
    if (typed.type === 'image' && typed.source === 'codex'
      && (typed.data as { kind?: unknown } | null)?.kind === 'generation') {
      typed = { ...typed, data: { ...(typed.data as object), pathOrigin: 'remote-agent' } };
    }
    if (currentTerminal) activeTurn = false;
    if (currentTerminal && typed.type === 'done') rewindPending = false;
    for (const projected of projection.project(deps.mapEvent ? deps.mapEvent(typed) : typed)) {
      if (
        (projected.type === 'done' || projected.type === 'status')
        && projected.turnScope !== 'background'
        && typeof projected.turnContinuationId === 'number'
      ) {
        const claim = continuationClaims.get(projected.turnContinuationId);
        if (claim) {
          claim.pendingBoundaryEvents += 1;
          countedBoundaryEvents.add(projected);
        }
      }
      queue.push(projected);
    }
  };

  const dispose = (finalEvents?: () => AgentEvent[]): Promise<void> => {
    if (disposal) return disposal;
    disposed = true;
    capabilityListeners.clear();
    activeTurn = false;
    state = { ...state, turnRunning: false, preparing: false, backgroundTasks: [], pendingWake: 0 };
    for (const projected of projection.flush()) queue.push(projected);
    queue.end(() => {
      try {
        const events = finalEvents?.() ?? [];
        if (events.some(isRecoverableTerminalError)) settleActiveContinuation();
        else cancelActiveContinuation('bridge_aborted');
        return events;
      } finally {
        sendOwnerOptions = undefined;
        continuationListeners.clear();
      }
    });
    disposal = Promise.resolve().then(() => deps.dispose());
    return disposal;
  };

  const endSharedTurn = (reason: SharedAccessTeardown['sharedAccessEnd']) => {
    if (disposed) return;
    const terminalTaskUpdates = releaseRemoteBackgroundTasks(reason);
    if (!hasActiveProductTurn()) {
      return terminalTaskUpdates.length > 0 ? () => terminalTaskUpdates : undefined;
    }
    const owner = sendOwnerOptions;
    const wasTerminal = terminalEventDelivered;
    interruption += 1;
    lastCloseDiagnostic = { reason, recoveryReason: REMOTE_RUN_MANUAL_RECOVERY_REASON };
    return (): AgentEvent[] => {
      const observed = readSessionSendTerminalStatus(owner);
      if (abortRequested || observed === 'settled' || (observed === undefined && wasTerminal)) {
        return terminalTaskUpdates;
      }
      terminalEventDelivered = true;
      return [
        ...terminalTaskUpdates,
        markSessionSendTerminal(owner, { type: 'error', source: eventSource, data: {
          message: reason === 'shared-grant-expired'
            ? '[REMOTE_AGENT_SHARE_UNAVAILABLE] Shared task authorization expired. Check existing results before continuing.'
            : '[REMOTE_AGENT_SHARE_UNAVAILABLE] Shared task access changed. Check existing results before continuing.',
          reason: REMOTE_RUN_MANUAL_RECOVERY_REASON, isTerminal: true, remoteCloseReason: reason,
          sdkError: `Shared task interrupted (${reason})`,
        } }),
      ];
    };
  };

  const teardown = async (mode: 'close' | 'detach', opts?: AgentSessionTeardownOptions | SharedAccessTeardown) => {
    const finalEvent = opts && 'sharedAccessEnd' in opts ? endSharedTurn(opts.sharedAccessEnd) : undefined;
    teardownRequested = true;
    activeTurn = false;
    deps.cancelPendingConfirmations?.();
    const reason = opts?.reason ?? 'navigation';
    const wireReason: RemoteAgentTeardownReason = reason;
    if (reason === 'account-boundary') {
      const [remote, local] = await Promise.allSettled([
        Promise.resolve().then(() => link.close(mode, wireReason)),
        dispose(finalEvent),
      ]);
      if (remote.status === 'rejected') {
        deps.log?.warn('remote agent: account-boundary close notification failed', {
          error: String(remote.reason),
        });
      }
      if (local.status === 'rejected') throw local.reason;
      return;
    }
    try {
      await link.close(mode, wireReason);
    } catch (error) {
      deps.log?.warn('remote agent: close notification failed', { reason, error: String(error) });
    } finally {
      await dispose();
    }
  };

  const call = async (method: RemoteAgentMethod, ...args: unknown[]) => {
    const end = link.begin();
    try {
      return await (await link.ensure()).call(method, args);
    } finally {
      end();
    }
  };
  const callIfLive = async (method: RemoteAgentMethod, ...args: unknown[]): Promise<boolean> => {
    const end = link.begin();
    try {
      const live = await link.live();
      if (!live) return false;
      await live.call(method, args);
      return true;
    } finally {
      end();
    }
  };

  let confirmedExtraDirs: {
    client: RemoteAgentRunClient;
    dirs: string[];
    root: string | null | undefined;
  } | undefined;
  const clientsWithUnconfirmedExtraDirs = new WeakSet<RemoteAgentRunClient>();
  let extraDirsSequence = 0;
  let pendingExtraDirs = 0;

  async function sendLike(method: 'send' | 'steer', message: UserMessage, opts?: SendOptions): Promise<void> {
    if (method === 'send') clearRemoteSendRejection();
    const encoded = await encodeSendOptions(opts, readImage);
    const wireMessage = await encodeUserMessage(message, readImage);
    const projectMessage = (wire: typeof wireMessage) => {
      if (typeof wire.content === 'string') wire.content = deps.workspace.mapTextForAgent(wire.content);
      else wire.content = wire.content.map((block) => {
        if (block.type === 'text') return { ...block, text: deps.workspace.mapTextForAgent(block.text) };
        if (block.type === 'file' || block.type === 'mention') return { ...block, path: deps.workspace.toAgentPath(block.path) };
        return block;
      });
    };
    const evidence = method === 'send' ? deps.sharedReconnectSendEvidence?.() : undefined;
    let client: RemoteAgentRunClient;
    try {
      client = await link.ensure();
    } catch (error) {
      if (method === 'send') markUndeliveredSend(error);
      if (method !== 'send' || opts?.origin?.kind === 'goal' || !isRetryableLinkError(error)
        || (error instanceof RemoteAgentRemoteError && error.phase === 'start')) throw error;
      rememberRemoteSendRejection(deps.sendDiagnosticHop, 'link-ensure', error);
      if (evidence) evidence.failure = { kind: 'preparation', error };
      deps.log?.warn('remote agent: connection preparation failed before turn dispatch', { error: String(error) });
      throw new TurnDispatchRejectedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    const origins = [opts?.turnPermissionPolicy?.origin, opts?.[MAIN_OWNED_SEND_CONTEXT]?.origin];
    if (!imessageSendContext && origins.some(origin => origin?.kind === 'im' && origin.channel === 'imessage')) {
      throw new RemoteAgentRemoteError({
        code: 'REMOTE_AGENT_PEER_TOO_OLD',
        message: '[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer providing this supplier to preserve iMessage permissions.',
      });
    }
    if (!cindySendContext && origins.some(origin => origin?.kind === 'im' && origin.channel === 'cindy')) {
      throw new RemoteAgentRemoteError({
        code: 'REMOTE_AGENT_PEER_TOO_OLD',
        message: '[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer providing this supplier to preserve Cindy message permissions.',
      });
    }
    const callId = deps.newId();
    if (encoded.onTranscriptUserEntry || encoded.onInteractionStateChange) {
      sendCallbacks.set(callId, {
        onTranscriptUserEntry: encoded.onTranscriptUserEntry,
        onInteractionStateChange: encoded.onInteractionStateChange,
      });
      while (sendCallbacks.size > MAX_REMEMBERED_SEND_CALLBACKS) {
        sendCallbacks.delete(sendCallbacks.keys().next().value as string);
      }
    }
    if (method === 'send' && deps.takeGroupNewRound?.()) encoded.wire.groupNewRound = true;
    if (deps.expandSlashInvocation) {
      wireMessage.content = await expandMessageContentSlashInvocation(wireMessage.content, deps.expandSlashInvocation);
    }
    const localBackgroundNotice = method === 'send'
      ? deps.peekReconnectLocalBackgroundJobsNote?.()
      : undefined;
    if (localBackgroundNotice) {
      if (typeof wireMessage.content === 'string') {
        wireMessage.content = wireMessage.content
          ? `${wireMessage.content}\n\n${localBackgroundNotice.note}`
          : localBackgroundNotice.note;
      } else {
        wireMessage.content = [...wireMessage.content, { type: 'text', text: localBackgroundNotice.note }];
      }
    }
    projectMessage(wireMessage);
    if (encoded.wire.cindy?.autoReviewSourceContent) projectMessage(encoded.wire.cindy.autoReviewSourceContent);
    const beforeInterruption = interruption;
    const previousOwnerOptions = sendOwnerOptions;
    if (method === 'send') {
      const previousActive = hasActiveProductTurn();
      terminalOwnership.beginSend(previousActive || abortRequested, callId, previousActive, abortRequested);
      sendOwnerOptions = opts;
      abortRequested = false;
      terminalEventDelivered = false;
      activeTurn = true;
    }
    let handedToTransport = false;
    try {
      await client.callWithId(callId, method, [wireMessage, encoded.wire], opts?.signal,
        () => {
          evidence?.assertBeforeWrite?.();
          handedToTransport = true;
          if (!evidence) return;
          evidence.handedToTransport = true;
          if (evidence.captureLiveQuota === 'initial') liveQuotaProgress = { callId, observed: false };
        }, undefined, evidence?.captureLiveQuota === 'replacement',
        method === 'send' ? evidence?.onRequestWritten : undefined);
      if (method === 'send') {
        terminalOwnership.acceptSend(callId);
        localBackgroundNotice?.consume();
      }
    } catch (error) {
      if (method === 'send') terminalOwnership.failSend(callId);
      const linkError = error instanceof Error ? error.cause : undefined;
      const notWritten = linkError instanceof DeviceLinkError && linkError.inFlight === false;
      const mayBeInFlight = [error, linkError].some(failure =>
        (failure as { inFlight?: unknown } | undefined)?.inFlight === true);
      if (method === 'send' && !mayBeInFlight && (!handedToTransport || notWritten)) markUndeliveredSend(error);
      const rejectedByHost = error instanceof RemoteAgentRemoteError && error.phase !== 'start';
      const quotaRejected = rejectedByHost && (claude ? isClaudeLiveAccountRejection(error.info)
        : error.info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED' || error.info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE')
        && beforeInterruption === interruption && terminalOwnership.isDispatchCurrent(callId) && !terminalEventDelivered
        && liveQuotaProgress?.callId === callId && !liveQuotaProgress.observed && !liveQuotaProgress.cancelled
        && (!claude || (!opts?.signal?.aborted && (!liveQuotaProgress.deferredAccountError
          || accountErrorMessage(liveQuotaProgress.deferredAccountError) === error.info.message)))
        && evidence?.handedToTransport && evidence.captureLiveQuota === 'initial';
      if (quotaRejected) {
        if (liveQuotaProgress) liveQuotaProgress.deferredAccountError = undefined;
        evidence.liveQuotaRejection = { callId, error };
      }
      const rejected = quotaRejected || (error instanceof RemoteAgentRemoteError && error.info.code === 'TURN_DISPATCH_REJECTED');
      if (evidence?.handedToTransport
        && (evidence.captureLiveQuota !== 'initial' || quotaRejected || !rejectedByHost)) {
        evidence.failure = { kind: rejected ? 'rejected' : notWritten ? 'not-written' : 'unconfirmed', error };
      }
      if (method !== 'send' || beforeInterruption === interruption) {
        if (method === 'send') {
          if (sendOwnerOptions === opts && terminalOwnership.isDispatchCurrent(callId)
            && !disposed && !teardownRequested) {
            const previous = rejected ? terminalOwnership.rejectSend(callId) : undefined;
            abortRequested = abortRequested || previous?.aborted === true;
            activeTurn = !abortRequested && previous?.active === true;
            terminalEventDelivered = previous?.terminal === true;
            sendOwnerOptions = previousOwnerOptions;
          }
          if (rejected) {
            rememberRemoteSendRejection(deps.sendDiagnosticHop, 'peer-rejected', error);
            throw new TurnDispatchRejectedError(error.message, {
              cause: error,
              diagnostic: (error instanceof RemoteAgentRemoteError ? error.info.dispatchDiagnostic : undefined)
                ?? sharedTurnRejectionDiagnostic(error.message),
            });
          }
        } else if (error instanceof RemoteAgentRemoteError
          && error.info.code === 'TURN_DISPATCH_REJECTED'
          && error.info.dispatchDiagnostic === 'acp-image-prompt-too-large') {
          throw new TurnDispatchRejectedError(error.message, {
            cause: error,
            diagnostic: error.info.dispatchDiagnostic,
          });
        }
        throw error;
      }
    } finally {
      if (liveQuotaProgress?.callId === callId) {
        const deferred = liveQuotaProgress.deferredAccountError;
        liveQuotaProgress = undefined;
        if (deferred && !disposed) deliverRemoteEvent(deferred);
      }
    }
  }

  async function sendLikeTracked(method: 'send' | 'steer', message: UserMessage, opts?: SendOptions): Promise<void> {
    const end = link.begin();
    try {
      await sendLike(method, message, opts);
    } finally {
      end();
    }
  }

  const optionalMethods: Partial<Record<Exclude<RemoteAgentMethod, 'send' | 'steer' | 'abort' | 'setVendorOptions'>, unknown>> = {
    requestGracefulStop: async () => {
      await callIfLive('requestGracefulStop');
    },
    setModel: async (model: string, opts?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1]) => {
      const end = link.begin();
      try {
        const live = await link.live();
        const { remoteRuntimeWireModelId, assertScheduledModelCurrent, ...settings } = opts ?? {};
        const receipt = live && await live.call('setModel', [model, opts && settings], assertScheduledModelCurrent);
        if (opts?.remoteRuntimeAxes) {
          assertRemoteRuntimeSelectionReceipt(receipt, {
            deviceId: deps.runtimeSelectionDeviceId, providerId: opts.providerId, requestedModel: model,
            wireModelId: remoteRuntimeWireModelId, ...opts.remoteRuntimeAxes,
          });
          if (opts.remoteRuntimeAxes.effort !== null) deps.onEffort?.(opts.remoteRuntimeAxes.effort);
          deps.onFastMode?.(opts.remoteRuntimeAxes.fastMode);
        } else if (!live) {
          state = { ...state, model, ...(opts?.effort ? { effort: opts.effort } : {}) };
        }
      } finally {
        end();
      }
      deps.onModel?.(model, opts);
      if (opts?.thinkingEnabled !== undefined) deps.onThinkingEnabled?.(opts.thinkingEnabled);
    },
    requiresModelSwitchRebuild: async (model: string, opts?: Parameters<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>[1]) => {
      const end = link.begin();
      try {
        const live = await link.live();
        return live ? (await live.call('requiresModelSwitchRebuild', [model, opts])) === true : Boolean(opts?.remoteRuntimeAxes);
      } finally {
        end();
      }
    },
    previewModelSwitch: (async (model: string, opts?: { providerId?: string | null }) =>
      call('previewModelSwitch', model, opts)) as AgentSessionHandle['previewModelSwitch'],
    setPermissionMode: async (mode: string) => {
      await callIfLive('setPermissionMode', mode);
      deps.onPermissionMode?.(mode);
    },
    setEffort: async (effort: Effort) => {
      if (!await callIfLive('setEffort', effort)) state = { ...state, effort };
      deps.onEffort?.(effort);
    },
    setFastMode: async (enabled: boolean | 'ultrafast') => {
      if (!await callIfLive('setFastMode', enabled)) state = { ...state, fastMode: enabled };
      deps.onFastMode?.(enabled);
    },
    setPlanMode: async (enabled: boolean) => {
      if (!await callIfLive('setPlanMode', enabled)) {
        state = {
          ...state,
          planMode: enabled,
          ...('executionPlanMode' in state ? { executionPlanMode: enabled } : {}),
        };
        notifyExecutionPlanMode();
      }
      deps.onPlanMode?.(enabled);
    },
    setThinkingEnabled: async (enabled: boolean) => {
      await callIfLive('setThinkingEnabled', enabled);
      deps.onThinkingEnabled?.(enabled);
    },
    setExtraDirs: async (
      dirs: string[],
      libraryRoot?: string | null,
      _remote?: Parameters<NonNullable<AgentSessionHandle['setExtraDirs']>>[2],
      options?: Parameters<NonNullable<AgentSessionHandle['setExtraDirs']>>[3],
    ) => {
      deps.onExtraDirs?.(dirs, libraryRoot);
      const end = link.begin();
      try {
        const live = await link.live();
        if (!live) {
          confirmedExtraDirs = undefined;
          return;
        }
        const virtualDirs = deps.workspace.virtualizeDirs(dirs);
        const virtualRoot = libraryRoot ? deps.workspace.virtualizeDirs([libraryRoot])[0] : null;
        if (!options?.rollback && confirmedExtraDirs?.client === live
          && confirmedExtraDirs.root === virtualRoot
          && confirmedExtraDirs.dirs.length === virtualDirs.length
          && confirmedExtraDirs.dirs.every((dir, index) => dir === virtualDirs[index])) return;

        confirmedExtraDirs = undefined;
        const sequence = ++extraDirsSequence;
        const canConfirm = pendingExtraDirs++ === 0;
        let dispatched = false;
        try {
          await live.callWithId(deps.newId(), 'setExtraDirs', [virtualDirs, virtualRoot], undefined, () => {
            dispatched = true;
          });
          if (canConfirm && sequence === extraDirsSequence && !clientsWithUnconfirmedExtraDirs.has(live)) {
            confirmedExtraDirs = { client: live, dirs: virtualDirs, root: virtualRoot };
          }
        } catch (error) {
          const transport = error instanceof DeviceLinkError ? error : error instanceof Error ? error.cause : undefined;
          const notWritten = transport instanceof DeviceLinkError && transport.inFlight === false;
          if (dispatched && !notWritten && !(error instanceof RemoteAgentRemoteError)) {
            clientsWithUnconfirmedExtraDirs.add(live);
          }
          throw error;
        } finally {
          pendingExtraDirs -= 1;
        }
      } finally {
        end();
      }
    },
    setWritableDirs: async (dirs: string[]) => {
      await callIfLive('setWritableDirs', deps.workspace.virtualizeDirs(dirs));
      deps.onWritableDirs?.(dirs);
    },
    stopBackgroundTask: async (taskId: string) => {
      if (deps.stopLocalBackgroundTask?.(taskId)) return;
      if (!supported.has('stopBackgroundTask')) {
        throw Object.assign(new Error("Capability 'stopBackgroundTask' not supported"), {
          name: 'NotSupportedError',
          capability: 'stopBackgroundTask',
        });
      }
      await callIfLive('stopBackgroundTask', taskId);
    },
    resumeBackgroundTask: async (taskId: string, message: string, childId?: string) => {
      await call('resumeBackgroundTask', taskId, message, childId);
    },
    compactSession: (async (instructions?: string,
      beforeDispatch?: (() => Promise<void>) & { assertCurrent?: () => void },
      reading?: ManualCompactReading) => {
      if (started.agentKind !== 'acp') return call('compactSession', instructions);
      const end = link.begin();
      const nativeId = handle.id;
      try {
        const client = await link.ensure();
        if (!supported.has('compactSession')) {
          throw Object.assign(new Error('The other computer does not support native compaction'),
            { code: 'UNSUPPORTED_CAPABILITY' });
        }
        let refusal: { error: unknown } | undefined;
        const assertCurrent = () => {
          try {
            beforeDispatch?.assertCurrent?.();
            if (handle.id !== nativeId) {
              throw Object.assign(new Error('The native session changed during compaction'), { code: 'PRECONDITION_FAILED' });
            }
          } catch (error) {
            refusal = { error };
            throw error;
          }
        };
        try {
          return await client.callWithId(deps.newId(), 'compactSession',
            reading ? [instructions, reading] : [instructions], undefined,
            assertCurrent, undefined, false, undefined, beforeDispatch);
        } catch (error) {
          throw refusal ? refusal.error : error;
        }
      } finally {
        end();
      }
    }) as AgentSessionHandle['compactSession'],
    getContextUsage: (async () => call('getContextUsage')) as AgentSessionHandle['getContextUsage'],
    getCodexContextWindowInfo: (async () =>
      call('getCodexContextWindowInfo')) as AgentSessionHandle['getCodexContextWindowInfo'],
    useCindyAutoReviewFallback: async () => {
      await callIfLive('useCindyAutoReviewFallback');
      deps.onAutoReviewFallback?.();
    },
    previewRewindFiles: (async (userUuid: string) =>
      call('previewRewindFiles', userUuid)) as AgentSessionHandle['previewRewindFiles'],
    commitRewindFiles: (async (userUuid: string, priorAssistantUuid: string, opts?: unknown) => {
      const result = await call('commitRewindFiles', userUuid, priorAssistantUuid, opts ?? null);
      rewindPending = true;
      return result;
    }) as AgentSessionHandle['commitRewindFiles'],
  };

  const handle: AgentSessionHandle = {
    get id() {
      return typeof state.id === 'string' ? state.id : started.id;
    },
    get requestSessionId() {
      return typeof state.requestSessionId === 'string' ? state.requestSessionId : started.requestSessionId;
    },
    agentKind: started.agentKind,
    get negotiatedCapabilities() {
      const value = state.negotiatedCapabilities;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Capabilities : undefined;
    },
    onCapabilitiesChange: (listener) => {
      capabilityListeners.add(listener);
      return () => {
        capabilityListeners.delete(listener);
      };
    },
    get model() {
      return typeof state.model === 'string' ? state.model : started.model;
    },
    ...(started.codexProxyActive !== undefined ? { codexProxyActive: started.codexProxyActive } : {}),
    ...(started.codexHostKey ? { codexHostKey: started.codexHostKey } : {}),
    get codexThreadModelProviderId() {
      return typeof state.codexThreadModelProviderId === 'string' ? state.codexThreadModelProviderId : undefined;
    },
    get codexThreadMayHaveRollout() {
      return typeof state.codexThreadMayHaveRollout === 'boolean' ? state.codexThreadMayHaveRollout : undefined;
    },
    ...(started.codexCindyRemoteCompactionCompatible !== undefined
      ? { codexCindyRemoteCompactionCompatible: started.codexCindyRemoteCompactionCompatible }
      : {}),
    ...(started.codexProductPromptDelivery ? { codexProductPromptDelivery: started.codexProductPromptDelivery } : {}),
    get disabledSkillPaths() {
      return Array.isArray(state.disabledSkillPaths) ? state.disabledSkillPaths as string[] : undefined;
    },

    send: (message, opts) => sendLikeTracked('send', message, opts),
    steer: (message, opts) => sendLikeTracked('steer', message, opts),
    abort: async () => {
      terminalOwnership.abort();
      cancelActiveContinuation('user_stop');
      if (claude && liveQuotaProgress) liveQuotaProgress.cancelled = true;
      abortRequested = true;
      activeTurn = false;
      deps.cancelPendingConfirmations?.();
      deps.onAbort?.();
      await callIfLive('abort');
    },
    guardRemoteRunForArchive: (runId, phase) => link.guardRunForArchive?.(runId, phase) === true,
    close: (opts?: AgentSessionTeardownOptions) => teardown('close', opts),
    detach: (opts?: AgentSessionTeardownOptions) => teardown('detach', opts),
    events: () => queue,
    getCloseDiagnostics: () => ({
      remote: true,
      disposed,
      teardownRequested,
      abortRequested,
      terminalEventDelivered,
      remoteCloseReason: lastCloseDiagnostic?.reason ?? null,
      remoteRunId: lastCloseDiagnostic?.runId ?? null,
      remoteRecoveryReason: lastCloseDiagnostic?.recoveryReason ?? null,
    }),
    getUsageSnapshot: () => (state.usage && typeof state.usage === 'object'
      ? state.usage as UsageSnapshot
      : { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver: (next) => {
      resolver = next;
    },
    isTurnRunning: () => state.turnRunning === true,
    isPreparingUserTurn: () => state.preparing === true,
    getCurrentTurnId: () => (typeof state.currentTurnId === 'string' ? state.currentTurnId : null),
    getPlanMode: () => (typeof state.planMode === 'boolean' ? state.planMode : null),
    getExecutionPlanMode: readExecutionPlanMode,
    getFastMode: () => state.fastMode === 'ultrafast' ? 'ultrafast' : state.fastMode === true,
    getEffort: () => (typeof state.effort === 'string' ? state.effort as Effort : null),
    listBackgroundTasks: () => {
      const remote = Array.isArray(state.backgroundTasks) ? state.backgroundTasks as BackgroundTaskSnapshot[] : [];
      const local = deps.listLocalBackgroundTasks?.() ?? [];
      if (local.length === 0) return remote;
      if (remote.length === 0) return local;
      const seen = new Set(remote.map((task) => task.taskId));
      return [...remote, ...local.filter((task) => !seen.has(task.taskId))];
    },
    findBackgroundTaskOutputFile: (taskId: string) => {
      const local = deps.findLocalBackgroundTaskOutputFile?.(taskId);
      if (local) return local;
      const remote = Array.isArray(state.backgroundTasks) ? state.backgroundTasks as BackgroundTaskSnapshot[] : [];
      return remote.find((task) => task.taskId === taskId)?.outputFile;
    },
    countPendingWakeContinuations: () => (typeof state.pendingWake === 'number' ? state.pendingWake : 0),
    beginTurnContinuationWait: (continuationId?: number) => {
      if (continuationId === undefined) return null;
      return continuationClaims.get(continuationId)?.state ?? null;
    },
    getTurnContinuationCancellationReason: (continuationId: number) =>
      continuationCancellationReasons.get(continuationId),
    onTurnContinuationChange: (listener) => {
      continuationListeners.add(listener);
      return () => {
        continuationListeners.delete(listener);
      };
    },
    requiresRuntimeRecycleForExtraDirs: () => {
      if (typeof state.requiresRuntimeRecycleForExtraDirs === 'boolean') {
        return state.requiresRuntimeRecycleForExtraDirs;
      }
      return started.agentKind === 'acp'
        && (handle.negotiatedCapabilities?.extraDirs?.supported ?? true);
    },
    setVendorOptions: async (patch: Record<string, unknown>) => {
      deps.onVendorOptions?.(patch ?? {});
      if (supported.has('setVendorOptions')) await callIfLive('setVendorOptions', JSON.parse(JSON.stringify(patch ?? {})));
    },
  };

  const syncOptionalMethods = (methods: readonly string[]): boolean => {
    const previous = supported;
    const next = new Set(methods);
    supported = next;
    const mutable = handle as unknown as Record<string, unknown>;
    for (const [method, impl] of Object.entries(optionalMethods)) {
      if (next.has(method) || (method === 'stopBackgroundTask' && deps.stopLocalBackgroundTask)) {
        mutable[method] = impl;
      } else {
        delete mutable[method];
      }
    }
    return previous.size !== next.size || [...next].some((method) => !previous.has(method));
  };
  syncOptionalMethods(started.methods);

  function sanitizeRemoteInteraction(request: InteractionRequest): InteractionRequest {
    if (request.kind !== 'permission') return request;
    let metadata = request.metadata;
    if (metadata && (
      'hostOwnedConfirmation' in metadata
      || 'sharedProviderOwnerName' in metadata
      || 'sharedProviderLabel' in metadata
    )) {
      const {
        hostOwnedConfirmation: _hostOwned,
        sharedProviderOwnerName: _ownerName,
        sharedProviderLabel: _providerLabel,
        ...rest
      } = metadata;
      metadata = Object.keys(rest).length > 0 ? rest : undefined;
    }
    const suggestions = Array.isArray(request.suggestions)
      ? request.suggestions.filter((item) =>
          !isProviderShareCredentialSessionApproval([item]) && !isProviderShareCredentialTrustShare([item]),
        )
      : request.suggestions;
    if (metadata === request.metadata && suggestions === request.suggestions) return request;
    return {
      ...request,
      ...(metadata ? { metadata } : { metadata: undefined }),
      ...(suggestions !== undefined ? { suggestions } : {}),
    };
  }

  async function answerInteraction(request: InteractionRequest): Promise<RemoteAgentReply> {
    if (request.kind === 'ask_user_question' && deps.isOrcaWorker?.()) {
      return { type: 'error', error: { code: ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, message: ORCA_WORKER_USER_QUESTION_HINT } };
    }
    if (!resolver) {
      const decision: InteractionDecision = request.kind === 'ask_user_question'
        ? { kind: 'ask_user_question', answers: {}, dismissed: true }
        : request.kind === 'plan_review'
          ? { kind: 'plan_review', behavior: 'deny', reason: 'interaction_unavailable', dismissed: true }
          : { kind: 'permission', behavior: 'deny', reason: 'interaction_unavailable' };
      return { type: 'interaction', result: decision };
    }
    const sanitized = sanitizeRemoteInteraction(request);
    const pluginEngine = started.agentKind === 'acp';
    const pluginApprovals = pluginEngine
      ? approvalActionsFor(sanitized, deps.workspace, true, deps.getExecutorCwd?.())
      : [];
    const action = pluginApprovals[0];
    const presented = sanitized.kind === 'permission' && action
      ? {
          ...sanitized,
          input: {
            ...sanitized.input,
            ...(action.kind === 'exec' ? { command: action.command, cwd: action.cwd }
              : action.kind === 'fetch' ? {} : { file_path: action.path }),
          },
        }
      : sanitized;
    let decision = await resolver(localPlanReview(presented, deps.workspace));
    if (decision.kind === 'permission' && decision.behavior === 'allow') {
      const effective = decision.updatedInput ? { ...request, input: decision.updatedInput } : request;
      for (const approval of pluginEngine ? pluginApprovals : approvalActionsFor(effective, deps.workspace)) {
        deps.recordApproval(approval);
      }
    }
    if (decision.kind === 'plan_review') {
      decision = { ...decision,
        ...(typeof decision.editedPlan === 'string' ? { editedPlan: deps.workspace.mapTextForAgent(decision.editedPlan) } : {}),
        ...(!decision.dismissed && typeof decision.reason === 'string' ? { reason: deps.workspace.mapTextForAgent(decision.reason) } : {}),
      };
    }
    return { type: 'interaction', result: JSON.parse(JSON.stringify(decision)) };
  }

  return {
    handle,
    emitLocalEvent(event) {
      if (disposed) return;
      queue.push(event);
    },
    forkReadProjection: () => projection.fork(),
    onEvent(event, runId) {
      if (disposed) return;
      if (!event || typeof event !== 'object' || typeof (event as AgentEvent).type !== 'string') return;
      const typed = scopeRemoteCodexUsageEvent(event as AgentEvent, normalizeRunScope(runId) ?? activeRunScope);
      if (claude && typed.turnScope === 'background') {
        deliverRemoteEvent(typed);
        return;
      }
      if (liveQuotaProgress && !liveQuotaProgress.observed && isDeferredPreDispatchAccountError(typed)) {
        const deferred = liveQuotaProgress.deferredAccountError;
        if (!deferred) {
          liveQuotaProgress.deferredAccountError = typed;
          return;
        }
        if (claude && accountErrorMessage(deferred) === accountErrorMessage(typed)) return;
      }
      if (liveQuotaProgress?.deferredAccountError) {
        const deferred = liveQuotaProgress.deferredAccountError;
        liveQuotaProgress.deferredAccountError = undefined;
        deliverRemoteEvent(deferred);
      }
      deliverRemoteEvent(typed);
    },
    onState(next) {
      if (disposed) return;
      const previousCapabilities = state.negotiatedCapabilities;
      state = { ...state, ...next };
      if (next.turnRunning === true && !terminalEventDelivered && !abortRequested) {
        activeTurn = true;
        terminalOwnership.markRunning();
      }
      if (carriedUsage !== undefined) {
        if (state.turnRunning === true || !isEmptyUsage(state.usage)) carriedUsage = undefined;
        else state = { ...state, usage: carriedUsage };
      }
      notifyExecutionPlanMode();
      notifyCapabilitiesIfChanged(previousCapabilities, state.negotiatedCapabilities);
    },
    readState: () => state,
    isQuiet: () => !hasActiveProductTurn() && !rewindPending
      && state.turnRunning !== true
      && state.preparing !== true
      && !(Array.isArray(state.backgroundTasks) && state.backgroundTasks.length > 0)
      && !(typeof state.pendingWake === 'number' && state.pendingWake > 0),
    onReconnected(next, runId) {
      runEpoch += 1;
      activeRunScope = normalizeRunScope(runId) ?? `epoch-${runEpoch}`;
      terminalOwnership = new RemoteTurnTerminalOwnership();
      settleActiveContinuation();
      continuationCancellationReasons.clear();
      imessageSendContext = next.imessageSendContext === true;
      cindySendContext = next.cindySendContext === true;
      const methodsChanged = syncOptionalMethods(next.methods);
      const previousUsage = state.usage;
      const previousCapabilities = state.negotiatedCapabilities;
      const nextState: Record<string, unknown> = { ...state, ...next.state };
      if (!('requiresRuntimeRecycleForExtraDirs' in next.state)) {
        delete nextState.requiresRuntimeRecycleForExtraDirs;
      }
      state = nextState;
      if (!isEmptyUsage(previousUsage) && isEmptyUsage(state.usage) && state.turnRunning !== true) {
        carriedUsage = previousUsage;
        state = { ...state, usage: previousUsage };
      }
      notifyExecutionPlanMode();
      notifyCapabilitiesIfChanged(previousCapabilities, state.negotiatedCapabilities, methodsChanged);
    },
    notifyResumeLost() {
      if (disposed) return;
      queue.push({
        type: 'error',
        data: {
          message: '[REMOTE_AGENT_RESUME_LOST] The earlier conversation on the other computer could not be resumed, so the agent continues without it.',
          isTerminal: false,
        },
        source: eventSource,
      });
    },
    onRequest(request) {
      if (request.type === 'interaction') {
        return answerInteraction(request.request as InteractionRequest);
      }
      if (request.type === 'callback') {
        return (async (): Promise<RemoteAgentReply> => {
          const [first, second] = request.args;
          if (request.name === 'onInvalidResumeSession') {
            const value = typeof first === 'string' && deps.onInvalidResumeSession
              ? await deps.onInvalidResumeSession(first)
              : false;
            return { type: 'callback', value };
          }
          const callbacks = typeof first === 'string' ? sendCallbacks.get(first) : undefined;
          if (request.name === 'onTranscriptUserEntry' && typeof second === 'string') {
            await callbacks?.onTranscriptUserEntry?.(second);
          } else if (request.name === 'onInteractionStateChange'
            && (second === 'waiting' || second === 'resolved' || second === 'cancelled')) {
            callbacks?.onInteractionStateChange?.(second);
          }
          return { type: 'callback' };
        })();
      }
      return null;
    },
    async confirm(request, signal) {
      if (!resolver || disposed || signal?.aborted) return false;
      const { onTrustShare, ...publicRequest } = request;
      const requestId = deps.newId();
      const trust = onTrustShare ? registerSharedProviderTrustAction(requestId, onTrustShare) : null;
      try {
        const decision = await resolver({ ...publicRequest, kind: 'permission', requestId }, signal);
        if (disposed || signal?.aborted || decision.kind !== 'permission' || decision.behavior !== 'allow') return false;
        if (publicRequest.metadata?.hostOwnedConfirmation === 'shared_provider_credential') {
          if (hasProviderShareCredentialTrustShare(publicRequest.suggestions)
            && isProviderShareCredentialTrustShare(decision.permissionUpdates)) {
            if (!trust) return false;
            try {
              await trust.run();
            } catch {
              return false;
            }
            return 'trust';
          }
          if (hasProviderShareCredentialSessionApproval(publicRequest.suggestions)
            && isProviderShareCredentialSessionApproval(decision.permissionUpdates)) return 'session';
        }
        return true;
      } finally {
        trust?.dispose();
      }
    },
    hasActiveTurn: hasActiveProductTurn,
    hasRunningTurn: () => !disposed && terminalOwnership.running,
    onConnectionLost: () => terminalOwnership.interrupt(),
    onIdleReclaimed(onDrained) {
      if (disposed) { onDrained(false); return; }
      const ownerOptions = sendOwnerOptions;
      queue.push(() => {
        onDrained(!teardownRequested && !disposed && sendOwnerOptions === ownerOptions && hasActiveProductTurn());
        return [];
      });
    },
    afterQueuedEvents(onDrained) {
      if (disposed) return;
      for (const projected of projection.flush()) queue.push(projected);
      queue.push(() => {
        if (!disposed) onDrained();
        return [];
      });
    },
    onInterrupted({ reason, runId, endedRun }, onUnsettled) {
      if (disposed) return;
      const ownerOptions = sendOwnerOptions;
      const wasActive = activeTurn;
      const wasTerminal = terminalEventDelivered;
      const wasAborted = abortRequested;
      const running = hasActiveProductTurn();
      activeTurn = false;
      state = { ...state, turnRunning: false, preparing: false };
      const terminalTaskUpdates = teardownRequested ? [] : releaseRemoteBackgroundTasks(reason);
      if (!running) {
        if (terminalTaskUpdates.length > 0 || activeContinuationId !== null) {
          queue.push(() => {
            cancelActiveContinuation('bridge_aborted');
            return teardownRequested ? [] : terminalTaskUpdates;
          });
        }
        return;
      }
      const interruptionReason = endedRun === 'native' ? REMOTE_RUN_ENDED_REASON
        : endedRun === 'manual' ? REMOTE_RUN_MANUAL_RECOVERY_REASON : 'remote_agent_restarted';
      const recoverableInterruption = endedRun !== 'manual' && endedRun !== 'unclaimed';
      if (endedRun) lastCloseDiagnostic = { reason, runId, recoveryReason: interruptionReason };
      interruption += 1;
      for (const projected of projection.flush()) queue.push(projected);
      queue.push(() => {
        const taskEvents = teardownRequested ? [] : terminalTaskUpdates;
        const observed = readSessionSendTerminalStatus(ownerOptions);
        if (teardownRequested || abortRequested || sendOwnerOptions !== ownerOptions
          || wasAborted || observed === 'settled'
          || (observed === undefined && (!wasActive || wasTerminal))) {
          if (sendOwnerOptions === ownerOptions) cancelActiveContinuation('bridge_aborted');
          return taskEvents;
        }
        if (recoverableInterruption) settleActiveContinuation();
        else cancelActiveContinuation('bridge_aborted');
        onUnsettled?.();
        if (sendOwnerOptions === ownerOptions) terminalEventDelivered = true;
        return [...taskEvents, markSessionSendTerminal(ownerOptions, { type: 'error', source: eventSource, data: {
          message: endedRun === 'manual' || endedRun === 'unclaimed'
            ? '[REMOTE_AGENT_UNAVAILABLE] The remote run has ended. Continue the conversation when the other computer is reachable.'
            : '[REMOTE_AGENT_UNAVAILABLE] The remote run is no longer available; reconnecting to the original conversation.',
          reason: interruptionReason, isTerminal: true,
          remoteCloseReason: reason, remoteRunId: runId,
          sdkError: `Remote agent stream closed (${reason}); runId: ${runId}`,
        } }), { type: 'done', source: eventSource, data: { reason: interruptionReason } }];
      });
    },
    onClosed(reason, message, runId = deps.client?.runId, errorCode) {
      if (disposed) return;
      const recoveryReason = errorCode === 'REMOTE_AGENT_SHARE_UNAVAILABLE'
        ? REMOTE_RUN_MANUAL_RECOVERY_REASON : undefined;
      lastCloseDiagnostic = { reason, ...(runId ? { runId } : {}), recoveryReason };
      const pendingAccountMessage = claude && !liveQuotaProgress?.cancelled && !liveQuotaProgress?.observed
        ? accountErrorMessage(liveQuotaProgress?.deferredAccountError) : undefined;
      for (const projected of projection.flush()) queue.push(projected);
      if (!teardownRequested && hasActiveProductTurn()) interruption += 1;
      const ownerOptions = sendOwnerOptions;
      const wasActive = activeTurn;
      const wasTerminal = terminalEventDelivered;
      const wasAborted = abortRequested;
      const terminalTaskUpdates = teardownRequested || reason === 'detached'
        ? []
        : releaseRemoteBackgroundTasks(reason);
      const finalEvents = (): AgentEvent[] => {
        const observed = readSessionSendTerminalStatus(ownerOptions);
        const unfinished = !wasAborted && !abortRequested && (observed === 'unsettled' || (observed === undefined && wasActive));
        const settled = observed === 'settled' || (observed === undefined && wasTerminal);
        const normalClose = reason === 'closed' || reason === 'detached' || reason === 'ended';
        const taskEvents = teardownRequested ? [] : terminalTaskUpdates;
        if (!teardownRequested && unfinished && !settled && reason === 'superseded') {
          return [...taskEvents, markSessionSendTerminal(ownerOptions, { type: 'done', source: eventSource, data: { status: 'cancelled', reason,
            remoteCloseReason: reason, ...(runId ? { remoteRunId: runId } : {}) } })];
        } else if (!teardownRequested && !wasAborted && !abortRequested && !settled && reason !== 'superseded'
          && (unfinished || !normalClose)) {
          return [...taskEvents, markSessionSendTerminal(ownerOptions, {
            type: 'error',
            data: {
              message: pendingAccountMessage ?? message ?? `[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (${reason}).`,
              isTerminal: true,
              remoteCloseReason: reason,
              ...(runId ? { remoteRunId: runId } : {}),
              sdkError: `Remote agent stream closed (${reason})${runId ? `; runId: ${runId}` : ''}`,
              reason: recoveryReason ?? (reason === 'controller-disconnected' ? 'user-revoked'
                : reason === 'unreachable' ? 'remote_agent_lost' : 'remote_agent_closed'),
            },
            source: eventSource,
          })];
        }
        return taskEvents;
      };
      void dispose(finalEvents).catch((error) => {
        deps.log?.warn('remote agent: local resource cleanup failed', { error: String(error) });
      });
    },
  };
}

function isEmptyUsage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const usage = value as Partial<UsageSnapshot>;
  return !usage.tokenUsage && !usage.contextTokens;
}

export function localizeRemoteError(error: unknown): Error {
  if (error instanceof RemoteAgentRemoteError) {
    if (error.phase === 'start') return error;
    const local = new Error(error.message);
    local.name = error.name;
    return local;
  }
  return error instanceof Error ? error : new Error(String(error));
}
