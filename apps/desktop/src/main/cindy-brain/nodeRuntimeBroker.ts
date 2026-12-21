import type {
  DeviceAuthorizationHandle,
  DeviceAuthorizationInput,
  PluginAuthorizationHandle,
  PluginAuthorizationInput,
} from '../plugin-oauth/deviceCard.js';
import { parseDeviceAuthorizationUrl } from '@cindy/device-link';
import { AcpConnectionClosedError, AgentStartupCleanupPendingError, AgentStartupStoppedError } from '@cindy/maker-core';
import { ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { bindDeviceAuthorizationTarget, bindPluginAuthorizationTarget } from '../plugin-oauth/targetPolicy.js';

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolvePluginProcessCwd } from './nodeRuntimeProcessAdapter.js';


import type {
  GhostNodeChildToHostMessage,
  GhostNodeChildToWorkerMessage,
  GhostPipeEventPush,
  GhostPipeNodeResult,
  InstalledGhost,
} from '../../shared/ghost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { GHOST_SAVED_CREDENTIAL_MARKER } from '../../shared/pluginAccountReuse.js';
import {
  approvedGhostHarnesses,
  GHOST_NODE_CHILD_MODE_FLAG,
  GHOST_NODE_MAX_CHILDREN_PER_GHOST,
  GHOST_NODE_REQUEST_MAX_TOTAL_MS,
  ghostInstallApprovalToken,
  isGhostNodeMcpReservedMethod,
  parseGhostNodeChildToHostMessage,
} from '../../shared/ghost.js';
import { isGhostOwnerScopeUsable, type GhostOwnerScope } from './ghostOwnerScope.js';
import {
  GHOST_HARNESS_ACCOUNT_DIR_ARG,
  GHOST_HARNESS_GUEST_WORKSPACE_ARG,
  GHOST_HARNESS_HOST_TOOLS_ONLY_ARG,
  GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV,
  GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV,
  GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROFILE_DIR_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
  GHOST_HARNESS_REMOTE_WORKSPACE_ARG,
} from '@cindy/plugin-protocol';

import type { LocalUpdateProcessWait } from './pluginRetirement.js';

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 10_000;
const CHILD_PROXY_PREPARE_TIMEOUT_MS = 5_000;
const PROCESS_STOP_GRACE_MS = 2_000;
const PROCESS_STOP_WAIT_TIMEOUT_MS = PROCESS_STOP_GRACE_MS + 1_000;
const WORKER_START_ATTEMPTS = 3;
const WORKER_START_RETRY_DELAYS_MS = [250, 750] as const;
const STARTUP_STDERR_CAP = 4_096;
const EXIT_STDERR_CAP = 4_096;
const EXIT_STDERR_LOOKBACK_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 120_000;
const MAX_PENDING_REQUESTS = 32;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-06-18';

interface NodeWorkerReadable {
  on(event: 'data', listener: (chunk: Buffer | string) => void): this;
  once?(event: 'end', listener: () => void): this;
}

interface NodeWorkerWritable {
  destroyed?: boolean;
  write(chunk: string): boolean;
}

export interface NodeWorkerProcess {
  stdin: NodeWorkerWritable;
  stdout: NodeWorkerReadable;
  stderr: NodeWorkerReadable;
  redactStderr?: boolean;
  hostStopReason?: 'plugin-update' | 'byok-model-relay-revoked';
  byokBindingRemoved?: true;
  pid?: number;
  killed?: boolean;
  reconcileExit?(): boolean;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  once(event: 'spawn', listener: () => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  off?(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
  onStartupObservation?(listener: (observation: NodeWorkerStartupObservation) => void): void;
  readStartupState?(): NodeWorkerStartupState;
  onControl?(listener: (message: unknown) => void): void;
  sendControl?(message: unknown): boolean;
}

export type NodeWorkerStartupStage = 'utility-process-spawned' | 'parent-port-ready';

export interface NodeWorkerStartupObservation {
  stage: NodeWorkerStartupStage;
  pid?: number;
}

export interface NodeWorkerStartupState {
  messageCount: number;
  readySeen: boolean;
  adapterReady: boolean;
}

type NodeWorkerObservedTimeoutClass = 'native-not-observed' | 'native-observed-ready-not-observed';

export type NodeRuntimeObservedMainWindowState =
  'absent' | 'hidden' | 'minimized' | 'visible-unfocused' | 'focused' | 'unknown';

export type NodeRuntimeObservedScreenState = 'active' | 'idle' | 'locked' | 'unknown';

export interface NodeRuntimeStartAttemptContext {
  observedMainWindowState: NodeRuntimeObservedMainWindowState;
  observedScreenState: NodeRuntimeObservedScreenState;
}

export interface GhostNodePluginRuntimeDiagnostics {
  workerEntries: string[];
  startingWorkerEntries: string[];
  harnessProcessCount: number;
  harnessSpawnBlocked: boolean;
  stopped: boolean;
  liveProcessCount: number;
}

export interface GhostNodeRuntimeDiagnosticsSnapshot {
  destroyed: boolean;
  byGhost: Record<string, GhostNodePluginRuntimeDiagnostics>;
}

export type ResolvePluginChildExtraEnv = (baseEnv: NodeJS.ProcessEnv) => Record<string, string> | undefined;

export interface GhostNodeRuntimeBrokerDeps {
  getGhost(id: string): InstalledGhost | null;
  startBlockedReason?(id: string): string | null;
  openSecretInput?: (input: import('./nodeSecretSetup.js').NodeSecretSetupInput) => Promise<boolean>;
  getCallSignal?: (ghostId: string, callId: string) => AbortSignal | null;
  getCallSessionId?: (ghostId: string, callId: string) => string | null;
  isSharedGuestCall?: (ghostId: string, callId?: string) => boolean;
  openDeviceAuthorization?: (input: DeviceAuthorizationInput) => DeviceAuthorizationHandle;
  openAuthorization?: (input: PluginAuthorizationInput) => PluginAuthorizationHandle;
  ownerScope?: GhostOwnerScope;
  readSecret?: (ghostId: string, secretKey: string) => string | null;
  authenticatedFetch?: (ghostId: string, request: Record<string, unknown>, authorization: string,
    assertCurrent: () => void, signal: AbortSignal) => Promise<unknown>;
  hostToolRequest?: (ghostId: string, payload: unknown, current: () => boolean) => Promise<unknown>;
  onStopped?(ghostId: string): void;
  onStopSettledLate?(ghostId: string): void;
  networkRequest?: (ghostId: string, payload: Record<string, unknown>) => Promise<unknown>;
  secretSaved?: (ghostId: string, secretKey: string) => boolean;
  resolveOauthSecret?: (ghostId: string, secretKey: string, accountId?: string) => Promise<
    { ok: true; accessToken: string } | { ok: false; error: string }
  >;
  spawnProcess: (entryPath: string, cwd: string, ghostId: string, inheritEnv?: boolean) => NodeWorkerProcess;
  spawnChildProcess: (
    entryPath: string,
    cwd: string,
    ghostId: string,
    args: string[],
    inheritEnv?: boolean,
    harnessProxy?: string,
    resolveExtraEnv?: ResolvePluginChildExtraEnv,
    overrideEnv?: Readonly<Record<string, string>>,
  ) => NodeWorkerProcess;
  prepareLocalHarnessProxy?: () => Promise<string | undefined> | undefined;
  resolveLocalHarnessExtraEnv?: ResolvePluginChildExtraEnv;
  sendToGhost?: (ghostId: string, payload: GhostPipeEventPush) => boolean | Promise<boolean> | void;
  onActivity?(ghostId: string): void;
  onAutonomousActivity?(ghostId: string): void;
  now?: () => number;
  diagnosticNow?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
  getStartAttemptContext?: () => NodeRuntimeStartAttemptContext;
  appRunId?: string;
  createAttemptId?: () => string;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

function debugDiagnostic(
  log: GhostNodeRuntimeBrokerDeps['log'],
  message: string,
  meta: Record<string, unknown>,
): void {
  try {
    log?.debug?.(message, meta);
  } catch {
  }
}

function warnDiagnostic(
  log: GhostNodeRuntimeBrokerDeps['log'],
  message: string,
  meta: Record<string, unknown>,
): void {
  try {
    log?.warn(message, meta);
  } catch {
  }
}

function readDiagnosticPid(child: NodeWorkerProcess): number | undefined {
  try {
    const pid = child.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

type NodeWorkerStartupDiagnosticState = {
  messageCount: number | 'unknown';
  readySeen: boolean | 'unknown';
  adapterReady: boolean | 'unknown';
};

function readDiagnosticStartupState(child: NodeWorkerProcess): NodeWorkerStartupDiagnosticState {
  const unknown: NodeWorkerStartupDiagnosticState = {
    messageCount: 'unknown',
    readySeen: 'unknown',
    adapterReady: 'unknown',
  };
  try {
    const state = child.readStartupState?.();
    if (!state) return unknown;
    let messageCount: number | 'unknown' = 'unknown';
    let readySeen: boolean | 'unknown' = 'unknown';
    let adapterReady: boolean | 'unknown' = 'unknown';
    try {
      const value = state.messageCount;
      messageCount = Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
    } catch {
    }
    try {
      readySeen = typeof state.readySeen === 'boolean' ? state.readySeen : 'unknown';
    } catch {
    }
    try {
      adapterReady = typeof state.adapterReady === 'boolean' ? state.adapterReady : 'unknown';
    } catch {
    }
    return {
      messageCount,
      readySeen,
      adapterReady,
    };
  } catch {
    return unknown;
  }
}

function readDiagnosticAdapterKilled(child: NodeWorkerProcess): boolean | 'unknown' {
  try {
    return typeof child.killed === 'boolean' ? child.killed : 'unknown';
  } catch {
    return 'unknown';
  }
}

interface UsageRpcFeedback {
  onPreview?: (usage: unknown) => void;
  retryTimedOutUsage?: boolean;
}

interface PendingRpc {
  onUsagePreview?: (usage: unknown) => void;
  manifestSnapshot: string;
  approvalRevision?: string;
  hostAbort: AbortController;
  hostRequests?: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  timeoutMs: number;
  deadlineAt: number | null;
  expire(): void;
  ownerScopeSnapshot: unknown;
  signal?: AbortSignal;
  callId?: string;
  sharedGuest?: boolean;
  authorization?: DeviceAuthorizationHandle;
  authorizationStarted?: boolean;
  cancel(): void;
  cleanup(): void;
}

interface ChildProcEntry {
  childId: string;
  rpcId?: string;
  entryRel: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
}

interface HarnessProcEntry {
  revokeModelRelay?: () => void;
  ghostId: string;
  harnessId: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
  ready?: boolean;
}

const HARNESS_STDERR_LOG_CAP = 64 * 1024;

function harnessIdentity(ghost: InstalledGhost): string {
  return `${ghost.dir}\u0000${ghost.approval?.state === 'approved' ? ghost.approval.revision : ''}`;
}

function nodeInstallIdentity(ghost: InstalledGhost): string {
  const node = ghost.manifest.node;
  const normalized = node?.secretBindings
    ? {
        ...node,
        secretBindings: node.secretBindings.map((binding) => ({
          oauthSecret: binding.oauthSecret,
          key: binding.key,
          methods: binding.methods,
          entry: binding.entry,
          url: binding.url,
        })),
      }
    : node;
  return JSON.stringify([ghost.dir, ghostInstallApprovalToken(ghost.approval), ghost.manifest.version, normalized]);
}

interface StartingChildProcEntry {
  exited: boolean;
  ghostId: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
}

interface WorkerEntry {
  ghost: InstalledGhost;
  installIdentity: string;
  hostToolIdentity: { dir: string; approvalRevision: string | undefined };
  ownerScopeSnapshot: unknown;
  entryRel: string;
  child: NodeWorkerProcess;
  startupPhase: boolean;
  startupStages: Set<NodeWorkerStartupStage>;
  appRunId: string;
  attemptId: string;
  diagnosticPid?: number;
  stoppingStartedAt?: number;
  startupStderr: string;
  stderrSegments: Array<{ text: string; at: number }>;
  stderrTotalChars: number;
  stderrDecoder: StringDecoder;
  stdoutDecoder: StringDecoder;
  stdoutBuffer: string;
  nextId: number;
  pending: Map<string, PendingRpc>;
  sharedGuestTainted: boolean;
  hostToolRequests: number;
  networkRequests: number;
  children: Map<string, ChildProcEntry>;
  idleTimer: NodeJS.Timeout | null;
  hardKillTimer: NodeJS.Timeout | null;
  mcpInitPromise: Promise<void> | null;
  stopping: boolean;
  exposedSecretValues: Set<string>;
  privateSecretValues: Set<string>;
  exitDrain: {
    code: number | null;
    signal: string | null;
    error: Error | null;
    timer: NodeJS.Timeout;
    exitedAt: number;
    exitObservedAt: number;
    gen: number;
    hadGuestWork: boolean;
  } | null;
}

class NodeRpcError extends Error {
  constructor(
    readonly kind: 'exit' | 'protocol' | 'timeout' | 'remote' | 'cancelled',
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

class WorkerStartError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly silent = false,
    readonly ownerBoundary = false,
    readonly diagnostic?: {
      error: string;
    },
  ) {
    super(message);
  }
}

interface StartAttemptDiagnostic {
  appRunId: string;
  attemptId: string;
  observedMainWindowState: NodeRuntimeObservedMainWindowState;
  observedScreenState: NodeRuntimeObservedScreenState;
  observedStages: Set<NodeWorkerStartupStage>;
  messageCount?: number | 'unknown';
  readySeen?: boolean | 'unknown';
  adapterReady?: boolean | 'unknown';
  adapterKilledAtDeadline?: boolean | 'unknown';
  pid?: number;
  observedTimeoutClass?: NodeWorkerObservedTimeoutClass;
  observedStagesAtDeadline?: NodeWorkerStartupStage[];
}

function randomDiagnosticId(): string | null {
  try {
    return randomUUID().replaceAll('-', '');
  } catch {
    return null;
  }
}

const STARTUP_STAGE_ORDER: readonly NodeWorkerStartupStage[] = [
  'utility-process-spawned',
  'parent-port-ready',
];

function stderrHint(text: string, preferLast = false): string | null {
  const lines = text
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const fallback = preferLast ? lines[lines.length - 1] : lines[0];
  const isDiagnostic = (s: string) => /error|fatal|exception|panic|abort/i.test(s);
  const errorLine = preferLast
    ? lines.findLast(isDiagnostic)
    : lines.find(isDiagnostic);
  const line = errorLine ?? fallback;
  return sanitizePathsInHint(line).slice(0, 240);
}

function sanitizePathsInHint(hint: string): string {
  const basename = (p: string) => p.split(/[/\\]/).pop() ?? p;
  return hint
    .replace(/"((?:[A-Za-z]:[/\\]|\\\\[^"]+|\/)[^"]+)"/g, (_, p) => `"${basename(p)}"`)
    .replace(/'((?:[A-Za-z]:[/\\]|\\\\[^']+|\/)[^']+)'/g, (_, p) => `'${basename(p)}'`)
    .replace(/[A-Za-z]:[/\\][^")\]\n]*/g, basename)
    .replace(/\\\\[^")\]\n]*/g, basename)
    .replace(/(?<![:/])\/(?:[^/")\]\n]+\/)+[^")\]\n]*/g, basename)
    .replace(/(?<![:/])\/[^\s/")\]\n:,][^\s")\]\n:,]*(?=[\s")\]\n:,]|$)/g, basename);
}


function errorResult(
  errorCode: Extract<GhostPipeNodeResult, { ok: false }>['errorCode'],
  message: string,
  data?: unknown,
): GhostPipeNodeResult {
  return { ok: false, errorCode, message, ...(data !== undefined ? { data } : {}) };
}

function clearHostSecrets(secrets: Record<string, string> | undefined): void {
  if (!secrets) return;
  for (const key of Object.keys(secrets)) secrets[key] = '';
}

function normalizeDirForComparison(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isSameOrInsideDir(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function resolvePluginChildCwd(
  candidate: string | undefined,
  disallowedRoot?: string,
): string {
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0') || !path.isAbsolute(candidate)) {
    return resolvePluginProcessCwd();
  }
  try {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.R_OK | fs.constants.X_OK);
      if (disallowedRoot && isSameOrInsideDir(normalizeDirForComparison(candidate), normalizeDirForComparison(disallowedRoot))) {
        return resolvePluginProcessCwd();
      }
      return candidate;
    }
  } catch {
    return resolvePluginProcessCwd();
  }
  return resolvePluginProcessCwd();
}

export class GhostNodeRuntimeBroker {
  private readonly secretInputCalls = new Set<string>();
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly pendingSharedGuestRpcs = new Map<string, Set<{ ownerScopeSnapshot: unknown }>>();
  private readonly logicRuntimeStates = new Map<string, GhostRuntimeState>();
  private readonly logicRuntimeGenerations = new Map<string, number>();
  private readonly unacknowledgedGuestEvents = new Map<
    string,
    Map<symbol, { ownerScopeSnapshot: unknown; runtimeGen: number }>
  >();
  private readonly appRunId: string;

  constructor(private readonly deps: GhostNodeRuntimeBrokerDeps) {
    this.appRunId = /^[0-9a-f]{16,64}$/.test(deps.appRunId ?? '') ? deps.appRunId! : 'unknown';
  }

  private createStartAttemptDiagnostic(): StartAttemptDiagnostic {
    const mainWindowStates: readonly NodeRuntimeObservedMainWindowState[] = [
      'absent',
      'hidden',
      'minimized',
      'visible-unfocused',
      'focused',
      'unknown',
    ];
    const screenStates: readonly NodeRuntimeObservedScreenState[] = [
      'active',
      'idle',
      'locked',
      'unknown',
    ];
    let observedMainWindowState: NodeRuntimeObservedMainWindowState = 'unknown';
    let observedScreenState: NodeRuntimeObservedScreenState = 'unknown';
    try {
      const observed = this.deps.getStartAttemptContext?.();
      if (observed && mainWindowStates.includes(observed.observedMainWindowState)) {
        observedMainWindowState = observed.observedMainWindowState;
      }
      if (observed && screenStates.includes(observed.observedScreenState)) {
        observedScreenState = observed.observedScreenState;
      }
    } catch {
    }
    let attemptId: string | undefined;
    try {
      const candidate = this.deps.createAttemptId?.();
      if (candidate && /^[0-9a-f]{16,64}$/.test(candidate)) attemptId = candidate;
    } catch {
    }
    return {
      appRunId: this.appRunId,
      attemptId: attemptId ?? randomDiagnosticId() ?? 'unknown',
      observedMainWindowState,
      observedScreenState,
      observedStages: new Set(),
    };
  }

  private startupSettlementMeta(
    attempt: StartAttemptDiagnostic,
    outcome: 'ready' | 'failed' | 'cancelled',
  ): Record<string, unknown> {
    return {
      appRunId: attempt.appRunId,
      attemptId: attempt.attemptId,
      outcome,
      ...(attempt.observedStagesAtDeadline
        ? { observedStagesAtDeadline: attempt.observedStagesAtDeadline }
        : {
            observedStagesAtSettle: STARTUP_STAGE_ORDER.filter((stage) =>
              attempt.observedStages.has(stage),
            ),
          }),
      ...(attempt.pid !== undefined ? { pid: attempt.pid } : {}),
    };
  }

  private static keyOf(ghostId: string, entryRel: string): string {
    return `${ghostId}::${entryRel}`;
  }

  private static instanceId(ghost: InstalledGhost): string {
    return installedGhostStoragePart(ghost);
  }

  stateOf(ghostId: string): 'off' | 'running' {
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) return 'running';
    }
    return 'off';
  }

  isRunningInstall(ghost: InstalledGhost): boolean {
    for (const { ghost: loaded, startupPhase, stoppingStartedAt } of this.workers.values()) {
      if (!startupPhase && stoppingStartedAt === undefined &&
          GhostNodeRuntimeBroker.instanceId(loaded) === GhostNodeRuntimeBroker.instanceId(ghost) &&
          loaded.approval.state === 'approved' && ghost.approval.state === 'approved' &&
          loaded.approval.revision === ghost.approval.revision) return true;
    }
    return false;
  }

  hasPendingRequestsFor(ghostId: string): boolean {
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) !== ghostId) continue;
      if (entry.pending.size > 0 || entry.hostToolRequests > 0 || entry.networkRequests > 0) {
        return true;
      }
    }
    return false;
  }

  private isOwnerScopeUsableReadOnly(captured: unknown): boolean {
    return isGhostOwnerScopeUsable(this.deps.ownerScope, captured);
  }

  private dispatchGhostEvent(
    ghostId: string,
    payload: GhostPipeEventPush,
    guestInfo: { isGuest: boolean; ownerScopeSnapshot: unknown } | null,
  ): void {
    const send = this.deps.sendToGhost;
    if (!send) return;
    const state = this.logicRuntimeStates.get(ghostId);
    const runtimeStopped = state === 'off' || state === 'crashed' || state === 'fused';
    const runtimeGen = this.logicRuntimeGenerations.get(ghostId) ?? 0;
    let token: symbol | null = null;
    if (
      guestInfo?.isGuest &&
      !runtimeStopped &&
      this.isOwnerScopeUsableReadOnly(guestInfo.ownerScopeSnapshot)
    ) {
      token = Symbol('guest-event');
      const events = this.unacknowledgedGuestEvents.get(ghostId) ?? new Map<
        symbol,
        { ownerScopeSnapshot: unknown; runtimeGen: number }
      >();
      events.set(token, { ownerScopeSnapshot: guestInfo.ownerScopeSnapshot, runtimeGen });
      this.unacknowledgedGuestEvents.set(ghostId, events);
    }
    const dropToken = () => {
      if (!token) return;
      const events = this.unacknowledgedGuestEvents.get(ghostId);
      if (events?.delete(token) && events.size === 0) {
        this.unacknowledgedGuestEvents.delete(ghostId);
      }
    };
    let delivery: boolean | Promise<boolean> | void;
    try {
      delivery = send(ghostId, payload);
    } catch (error) {
      dropToken();
      throw error;
    }
    if (delivery === false) {
      dropToken();
    } else if (delivery && typeof (delivery as Promise<boolean>).then === 'function') {
      void (delivery as Promise<boolean>).then(
        (accepted) => {
          if (accepted === false) dropToken();
        },
        () => {
          dropToken();
        },
      );
    }
  }

  onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
    const prev = this.logicRuntimeStates.get(ghostId);
    this.logicRuntimeStates.set(ghostId, state);
    if (state === 'off' || state === 'crashed' || state === 'fused') {
      this.unacknowledgedGuestEvents.delete(ghostId);
      if (prev !== state) {
        this.logicRuntimeGenerations.set(ghostId, (this.logicRuntimeGenerations.get(ghostId) ?? 0) + 1);
      }
    } else if (state === 'starting' && (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused')) {
      this.unacknowledgedGuestEvents.delete(ghostId);
      this.logicRuntimeGenerations.set(ghostId, (this.logicRuntimeGenerations.get(ghostId) ?? 0) + 1);
    }
  }

  private isSharedGuestWorkerWork(entry: WorkerEntry, ghostId: string, rpcId?: string): boolean {
    if (entry.sharedGuestTainted && this.isOwnerScopeUsableReadOnly(entry.ownerScopeSnapshot)) return true;
    if (rpcId !== undefined) {
      const pending = entry.pending.get(rpcId);
      if (pending) {
        if (pending.sharedGuest === true) return true;
        if (pending.callId !== undefined) {
          return this.deps.isSharedGuestCall?.(ghostId, pending.callId) === true;
        }
      }
    }
    return this.hasPendingSharedGuestRpcFor(ghostId) || this.deps.isSharedGuestCall?.(ghostId, undefined) === true;
  }

  hasPendingSharedGuestRpcFor(ghostId: string): boolean {
    const active = this.pendingSharedGuestRpcs.get(ghostId);
    if (active) {
      for (const token of active) {
        if (this.isOwnerScopeUsableReadOnly(token.ownerScopeSnapshot)) return true;
      }
    }
    const unackedEvents = this.unacknowledgedGuestEvents.get(ghostId);
    if (unackedEvents) {
      const currentGen = this.logicRuntimeGenerations.get(ghostId) ?? 0;
      for (const [token, info] of [...unackedEvents]) {
        if (info.runtimeGen === currentGen && this.isOwnerScopeUsableReadOnly(info.ownerScopeSnapshot)) {
          return true;
        }
        unackedEvents.delete(token);
      }
      if (unackedEvents.size === 0) this.unacknowledgedGuestEvents.delete(ghostId);
    }
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) !== ghostId) continue;
      if (entry.sharedGuestTainted && this.isOwnerScopeUsableReadOnly(entry.ownerScopeSnapshot)) {
        return true;
      }
    }
    return false;
  }

  async trackNodeRequest<T>(
    ghostId: string,
    payload: unknown,
    run: (sharedGuest: boolean) => Promise<T>,
  ): Promise<T> {
    const ghost = this.deps.getGhost(ghostId);
    const instanceId = ghost ? GhostNodeRuntimeBroker.instanceId(ghost) : ghostId;
    const rawCallId = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).callId
      : undefined;
    const requestCallId = typeof rawCallId === 'string' && rawCallId.length > 0 ? rawCallId : undefined;
    const sharedGuest = this.deps.isSharedGuestCall?.(instanceId, requestCallId) === true;
    let sharedGuestToken: { ownerScopeSnapshot: unknown } | null = null;
    if (sharedGuest) {
      try {
        sharedGuestToken = { ownerScopeSnapshot: this.captureOwnerScope() };
        const active = this.pendingSharedGuestRpcs.get(instanceId) ?? new Set();
        active.add(sharedGuestToken);
        this.pendingSharedGuestRpcs.set(instanceId, active);
      } catch {
      }
    }
    try {
      return await run(sharedGuest);
    } finally {
      if (sharedGuestToken) {
        const active = this.pendingSharedGuestRpcs.get(instanceId);
        active?.delete(sharedGuestToken);
        if (active?.size === 0) this.pendingSharedGuestRpcs.delete(instanceId);
      }
    }
  }

  maintenanceActiveCount(): number {
    let count = this.startingWorkers.size + this.secretInputCalls.size;
    for (const children of this.startingChildren.values()) {
      count += children.size;
    }
    const idleProcs = new Set<NodeWorkerProcess>();
    for (const entry of this.workers.values()) {
      const busy = entry.pending.size + entry.hostToolRequests + entry.networkRequests
        + (entry.startupPhase ? 1 : 0) + (entry.stopping || entry.stoppingStartedAt !== undefined ? 1 : 0);
      count += busy;
      if (busy === 0) idleProcs.add(entry.child);
    }
    for (const entries of this.harnessProcesses.values()) {
      for (const entry of entries) {
        if (entry.ready && !entry.stopping) idleProcs.add(entry.proc);
      }
    }
    for (const processes of this.liveProcesses.values()) {
      for (const proc of processes) {
        if (!idleProcs.has(proc)) count += 1;
      }
    }
    return count;
  }

  private hasDifferentWorkerInstall(ghostId: string, identity: string): boolean {
    return [...this.workers.values()].some(entry =>
      GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId && entry.installIdentity !== identity);
  }

  async startResident(ghost: InstalledGhost): Promise<void> {
    this.stoppedGhosts.delete(GhostNodeRuntimeBroker.instanceId(ghost));
    if (ghost.enabled) this.resumeHarnesses(GhostNodeRuntimeBroker.instanceId(ghost));
    if (!ghost.enabled || ghost.manifest.node?.lifecycle !== 'resident') return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  async startForRecovery(ghost: InstalledGhost): Promise<void> {
    this.stoppedGhosts.delete(GhostNodeRuntimeBroker.instanceId(ghost));
    if (ghost.enabled) this.resumeHarnesses(GhostNodeRuntimeBroker.instanceId(ghost));
    if (!ghost.enabled || !ghost.manifest.node) return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  async warmOnDemand(ghost: InstalledGhost): Promise<void> {
    if (this.destroyed || !ghost.enabled || ghost.approval.state !== 'approved' || !ghost.manifest.node) return;
    const id = GhostNodeRuntimeBroker.instanceId(ghost);
    if (this.stoppedGhosts.has(id) || this.stateOf(id) === 'running') return;
    if ((this.deps.startBlockedReason?.(id) ?? null) !== null) return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(id, ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  async handleRequest(
    ghostId: string,
    payload: unknown,
    options?: { recordActivity?: boolean; usageFeedback?: UsageRpcFeedback; sharedGuest?: boolean },
  ): Promise<GhostPipeNodeResult> {
    const recordActivity = options?.recordActivity !== false;
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.node) {
      return errorResult('PERMISSION_DENIED', '插件未申请本地 Node 权限，或当前未启用');
    }
    const instanceId = GhostNodeRuntimeBroker.instanceId(ghost);
    const requestInstall = nodeInstallIdentity(ghost);
    if (this.hasDifferentWorkerInstall(instanceId, requestInstall)) {
      return errorResult('PERMISSION_DENIED', '插件正在切换版本，请稍后重试');
    }
    this.stoppedGhosts.delete(ghostId);
    const requestGeneration = this.stopGeneration.get(ghostId)?.value ?? 0;
    const requestManifest = JSON.stringify(ghost.manifest);
    const requestStillCurrent = (): boolean => {
      const current = this.deps.getGhost(ghostId);
      return !this.destroyed && current?.enabled === true
        && (this.stopGeneration.get(ghostId)?.value ?? 0) === requestGeneration
        && nodeInstallIdentity(current) === requestInstall
        && JSON.stringify(current.manifest) === requestManifest
        && !this.hasDifferentWorkerInstall(instanceId, requestInstall);
    };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return errorResult('INVALID_REQUEST', 'node-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.cancelWithCall !== undefined && typeof request.cancelWithCall !== 'boolean') {
      return errorResult('INVALID_REQUEST', 'cancelWithCall must be a boolean');
    }
    if (request.promptSecrets !== undefined && typeof request.promptSecrets !== 'boolean') {
      return errorResult('INVALID_REQUEST', 'promptSecrets must be a boolean');
    }
    if (request.promptSecrets === true && request.cancelWithCall !== true) {
      return errorResult('INVALID_REQUEST', 'Protected credential input requires cancelWithCall');
    }
    if (request.authAccount !== undefined &&
      (typeof request.authAccount !== 'string' || request.authAccount.length === 0 || request.authAccount.length > 64)) {
      return errorResult('INVALID_REQUEST', 'authAccount 必须是 1–64 字符的账号 id');
    }
    if (request.type !== 'node-request') {
      return errorResult('INVALID_REQUEST', '请求类型必须是 node-request');
    }
    let signal: AbortSignal | undefined;
    if (request.cancelWithCall === true) {
      if (typeof request.callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(request.callId)) {
        return errorResult('INVALID_REQUEST', 'callId must identify the current tool call');
      }
      const current = this.deps.getCallSignal?.(ghostId, request.callId);
      if (!current || current.aborted) return errorResult('CANCELLED', 'The tool call is no longer active');
      signal = current;
    }
    if (
      typeof request.method !== 'string' ||
      !/^[A-Za-z0-9_./:-]{1,128}$/.test(request.method)
    ) {
      return errorResult('INVALID_REQUEST', 'method 必须是 1–128 位安全方法名');
    }
    if (
      request.timeoutMs !== undefined &&
      (typeof request.timeoutMs !== 'number' ||
        !Number.isInteger(request.timeoutMs) ||
        request.timeoutMs < 1_000 ||
        request.timeoutMs > MAX_REQUEST_TIMEOUT_MS)
    ) {
      return errorResult('INVALID_REQUEST', 'timeoutMs 必须是 1000–120000 的整数');
    }
    const effectiveTimeoutMs = (request.timeoutMs as number | undefined) ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (
      request.maxTotalMs !== undefined &&
      (typeof request.maxTotalMs !== 'number' ||
        !Number.isInteger(request.maxTotalMs) ||
        request.maxTotalMs < effectiveTimeoutMs ||
        request.maxTotalMs > GHOST_NODE_REQUEST_MAX_TOTAL_MS)
    ) {
      return errorResult(
        'INVALID_REQUEST',
        `maxTotalMs 必须是 ≥ 生效 timeoutMs 且 ≤ ${GHOST_NODE_REQUEST_MAX_TOTAL_MS} 的整数`,
      );
    }
    let paramsJson: string;
    try {
      paramsJson = JSON.stringify(request.params ?? null);
    } catch {
      return errorResult('INVALID_REQUEST', 'params 必须可以转换成 JSON');
    }
    if (Buffer.byteLength(paramsJson, 'utf8') > MAX_REQUEST_BYTES) {
      return errorResult('INVALID_REQUEST', `params 不能超过 ${MAX_REQUEST_BYTES} 字节`);
    }
    let entryRel = ghost.manifest.node.entry;
    if (request.entry !== undefined) {
      if (
        typeof request.entry !== 'string' ||
        !(ghost.manifest.node.entries ?? []).includes(request.entry)
      ) {
        return errorResult(
          'INVALID_REQUEST',
          'entry 必须逐字命中 ghost.json 的 node.entries 申报清单(缺省 = 主入口)',
        );
      }
      entryRel = request.entry;
    }
    const secretBindings = (ghost.manifest.node.secretBindings ?? []).filter(
      (binding) =>
        binding.methods.includes(request.method as string) &&
        (binding.entry ?? ghost.manifest.node!.entry) === entryRel,
    );

    if (
      ghost.manifest.node.protocol === 'mcp-stdio' &&
      isGhostNodeMcpReservedMethod(request.method as string)
    ) {
      return errorResult('INVALID_REQUEST', 'MCP 初始化由 Cindy 主机统一管理');
    }

    let ownerScopeSnapshot: unknown;
    try {
      ownerScopeSnapshot = this.captureOwnerScope();
    } catch {
      return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
    }

    const requestCallId = typeof request.callId === 'string' && request.callId.length > 0 ? request.callId : undefined;
    const sharedGuestToken = (options?.sharedGuest === true || this.deps.isSharedGuestCall?.(instanceId, requestCallId) === true)
      ? { ownerScopeSnapshot }
      : null;
    if (sharedGuestToken) {
      const active = this.pendingSharedGuestRpcs.get(instanceId) ?? new Set();
      active.add(sharedGuestToken);
      this.pendingSharedGuestRpcs.set(instanceId, active);
    }

    let hostSecrets: Record<string, string> | undefined;
    let secretInputCompleted = false;
    try {
    const manualBindings = secretBindings.filter(binding => !binding.oauthSecret);
    if (request.promptSecrets === true && manualBindings.length === 0) {
      return errorResult('INVALID_REQUEST', 'This Node method has no manual credential binding');
    }
    let needsSecretInput = request.promptSecrets === true;
    try {
      if (signal && !needsSecretInput && this.deps.openSecretInput && this.deps.secretSaved) {
        needsSecretInput = manualBindings.some(binding => !this.deps.secretSaved!(ghostId, binding.key));
      }
    } catch {
      return errorResult('INTERNAL', 'Plugin credential status is unavailable');
    }
    if (manualBindings.length > 0 && needsSecretInput) {
      const callId = typeof request.callId === 'string' ? request.callId : null;
      const sessionId = callId ? this.deps.getCallSessionId?.(ghostId, callId) : null;
      if (signal && callId && sessionId && this.deps.openSecretInput) {
        const inputKey = `${ghostId}\0${callId}`;
        if (this.secretInputCalls.has(inputKey) || this.secretInputCalls.size >= MAX_PENDING_REQUESTS) {
          return errorResult('RATE_LIMITED', 'A protected credential input is already pending');
        }
        const assertCurrent = () => {
          if (signal.aborted || !requestStillCurrent() ||
            !this.ownerScopeUsable(ghostId, ownerScopeSnapshot) ||
            this.deps.getCallSignal?.(ghostId, callId) !== signal ||
            this.deps.getCallSessionId?.(ghostId, callId) !== sessionId) {
            throw new Error('NODE_SECRET_INPUT_UNAVAILABLE');
          }
        };
        this.secretInputCalls.add(inputKey);
        try {
          assertCurrent();
          const saved = await this.deps.openSecretInput({
            ghostId, entry: entryRel, method: request.method as string,
            sessionId, signal, force: request.promptSecrets === true, assertCurrent,
          });
          assertCurrent();
          if (!saved) return errorResult('CANCELLED', 'Plugin credential input was not completed');
          secretInputCompleted = true;
        } catch {
          return errorResult('CANCELLED', 'Plugin credential input is no longer active');
        } finally {
          this.secretInputCalls.delete(inputKey);
        }
      } else if (request.promptSecrets === true) {
        return errorResult('PERMISSION_DENIED', 'Protected credential input requires a live task');
      }
    }
    if (secretBindings.length > 0) {
      hostSecrets = Object.create(null) as Record<string, string>;
      try {
        for (const binding of secretBindings) {
          if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
            clearHostSecrets(hostSecrets);
            return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
          }
          let value: string | null;
          if (binding.oauthSecret !== undefined) {
            const source = ghost.manifest.network?.secrets?.find((s) => s.key === binding.oauthSecret);
            if (source?.source !== 'oauth' || !source.oauth || !this.deps.resolveOauthSecret) {
              clearHostSecrets(hostSecrets);
              return errorResult('PERMISSION_DENIED', 'Node OAuth 凭证声明无效或当前客户端不支持');
            }
            const resolved = await this.deps.resolveOauthSecret(
              ghostId, binding.oauthSecret, request.authAccount as string | undefined,
            );
            if (!requestStillCurrent() || !this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
              clearHostSecrets(hostSecrets);
              return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
            }
            if (!resolved.ok) {
              clearHostSecrets(hostSecrets);
              if (resolved.error === 'HOST_INJECTION_REQUIRED') return errorResult('HOST_INJECTION_REQUIRED', 'Use cindy.fetch for reused accounts');
              if (resolved.error === 'NETWORK') return errorResult('INTERNAL', 'OAuth 令牌刷新网络连接失败或超时，请检查网络或代理后重试');
              if (resolved.error === 'REFRESH_FAILED') return errorResult('INTERNAL', 'OAuth 令牌暂时刷新失败，请稍后重试');
              return errorResult('PERMISSION_DENIED', '账号不可用，请在插件详情页检查授权');
            }
            value = resolved.accessToken;
          } else {
            value = this.deps.readSecret?.(ghostId, binding.key) ?? null;
            if (value === GHOST_SAVED_CREDENTIAL_MARKER) {
              clearHostSecrets(hostSecrets);
              return errorResult('HOST_INJECTION_REQUIRED', 'Use cindy.fetch for reused credentials');
            }
          }
          if (value === null) {
            clearHostSecrets(hostSecrets);
            return errorResult(
              'PERMISSION_DENIED',
              `Node 请求需要先配置凭证「${binding.label}」`,
            );
          }
          hostSecrets[binding.key] = value;
        }
        if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
          clearHostSecrets(hostSecrets);
          return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
        }
      } catch {
        clearHostSecrets(hostSecrets);
        return errorResult('INTERNAL', '读取 Node 请求所需凭证失败');
      }
    }

    let entry: WorkerEntry;
    try {
      if (signal?.aborted) {
        clearHostSecrets(hostSecrets);
        return errorResult('CANCELLED', 'The tool call was cancelled');
      }
      entry = await this.ensureWorker(ghost, entryRel, ownerScopeSnapshot);
      this.assertOwnerScopeUsable(ghostId, ownerScopeSnapshot);
      if (!requestStillCurrent() || entry.installIdentity !== requestInstall) {
        clearHostSecrets(hostSecrets);
        return errorResult('PERMISSION_DENIED', '插件已停止或更新，请重新发起调用');
      }
    } catch (error) {
      clearHostSecrets(hostSecrets);
      if (error instanceof WorkerStartError && error.ownerBoundary) {
        return errorResult('PERMISSION_DENIED', error.message);
      }
      return errorResult(
        'PROCESS_START_FAILED',
        error instanceof Error ? error.message : 'Node 工作进程启动失败',
      );
    }
    if (entry.pending.size >= MAX_PENDING_REQUESTS) {
      clearHostSecrets(hostSecrets);
      return errorResult('RATE_LIMITED', '这个插件同时等待的 Node 请求太多');
    }

    try {
      if (ghost.manifest.node.protocol === 'mcp-stdio') {
        await this.ensureMcpInitialized(entry);
        this.assertOwnerScopeUsable(ghostId, ownerScopeSnapshot);
        if (entry.pending.size >= MAX_PENDING_REQUESTS) {
          return errorResult('RATE_LIMITED', '这个插件同时等待的 Node 请求太多');
        }
      }
      if (!requestStillCurrent() || entry.installIdentity !== requestInstall) {
        return errorResult('PERMISSION_DENIED', '插件已停止或更新，请重新发起调用');
      }
      if (hostSecrets) {
        for (const v of Object.values(hostSecrets)) {
          if (v) entry.exposedSecretValues.add(v);
        }
      }
      if (recordActivity) this.deps.onActivity?.(ghostId);
      const pendingResult = this.sendRpc(
        entry,
        request.method,
        request.params ?? null,
        effectiveTimeoutMs,
        request.maxTotalMs as number | undefined,
        hostSecrets,
        ownerScopeSnapshot,
        signal,
        signal ? request.callId as string : undefined,
        secretInputCompleted,
        options?.usageFeedback,
        sharedGuestToken !== null,
      );
      if (hostSecrets) {
        clearHostSecrets(hostSecrets);
        hostSecrets = undefined;
      }
      const result = await pendingResult;
      return { ok: true, result };
    } catch (error) {
      if (error instanceof NodeRpcError) {
        if (error.kind === 'cancelled') return errorResult('CANCELLED', error.message);
        if (error.kind === 'timeout') return errorResult('TIMEOUT', error.message);
        if (error.kind === 'exit') return errorResult('PROCESS_EXITED', error.message);
        return errorResult('PROTOCOL_ERROR', error.message, error.data);
      }
      return errorResult('INTERNAL', error instanceof Error ? error.message : String(error));
    } finally {
      if (recordActivity) this.deps.onActivity?.(ghostId);
      clearHostSecrets(hostSecrets);
      this.scheduleIdleStop(entry);
    }
    } finally {
      if (sharedGuestToken) {
        const active = this.pendingSharedGuestRpcs.get(instanceId);
        active?.delete(sharedGuestToken);
        if (active?.size === 0) this.pendingSharedGuestRpcs.delete(instanceId);
      }
    }
  }

  private handleWorkerControl(entry: WorkerEntry, raw: unknown): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    const message = parseGhostNodeChildToHostMessage(raw);
    if (!message) return;
    if (message.type === 'network-request') {
      void this.handleNetworkRequest(entry, message); return;
    }
    if (message.type === 'host-tool-request') {
      void this.handleHostToolRequest(entry, message); return;
    }
    if (message.type === 'device-authorize' || message.type === 'plugin-authorize') {
      this.authorizePlugin(entry, message);
      return;
    }
    if (message.type === 'authenticated-fetch') {
      void this.handlePrivateHostRequest(entry, message); return;
    }
    if (message.type === 'spawn-child') {
      void this.spawnChildForWorker(entry, message);
      return;
    }
    const child = entry.children.get(message.childId);
    if (!child || child.stopping) return;
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    if (message.type === 'child-stdin') {
      if (this.isSharedGuestWorkerWork(entry, ghostId)) entry.sharedGuestTainted = true;
      child.proc.stdin.write(message.b64);
    } else if (message.type === 'child-stdin-end') {
      if (this.isSharedGuestWorkerWork(entry, ghostId)) entry.sharedGuestTainted = true;
      child.proc.sendControl?.({ type: 'stdin-end' });
    } else if (message.type === 'child-kill') {
      this.stopChild(entry, child, false);
    }
  }

  private workerHostCurrent(entry: WorkerEntry): boolean {
    const id = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const ghost = this.deps.getGhost(id);
    return !entry.stopping && this.workers.get(GhostNodeRuntimeBroker.keyOf(id, entry.entryRel)) === entry &&
      this.ownerScopeUsable(id, entry.ownerScopeSnapshot) && ghost?.enabled === true && ghost.dir === entry.hostToolIdentity.dir &&
      ghost.approval?.state === 'approved' && ghost.approval.revision === entry.hostToolIdentity.approvalRevision;
  }

  private async handleNetworkRequest(entry: WorkerEntry, message: Extract<GhostNodeChildToHostMessage, { type: 'network-request' }>) {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    let acquired = false;
    try {
      if (!this.workerHostCurrent(entry) || !this.deps.networkRequest) throw new Error('NODE_HOST_UNAVAILABLE');
      if (entry.networkRequests >= 8) throw new Error('NODE_HOST_BUSY');
      if (this.isSharedGuestWorkerWork(entry, ghostId)) entry.sharedGuestTainted = true;
      this.clearIdleTimer(entry);
      entry.networkRequests += 1;
      acquired = true;
      (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(ghostId);
      const result = await this.deps.networkRequest(ghostId, { ...message.request, callId: undefined });
      if (!this.workerHostCurrent(entry)) throw new Error('NODE_HOST_UNAVAILABLE');
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result });
    } catch {
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: false });
    } finally {
      if (acquired) {
        entry.networkRequests -= 1;
        (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(ghostId);
        this.scheduleIdleStop(entry);
      }
    }
  }

  private async handleHostToolRequest(entry: WorkerEntry, message: Extract<GhostNodeChildToHostMessage, { type: 'host-tool-request' }>) {
    const id = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const current = () => this.workerHostCurrent(entry);
    const denied = { isError: true, content: [{ type: 'text', text: '{"ok":false,"errorCode":"PERMISSION_DENIED"}' }] };
    const callId = message.rpcId ? entry.pending.get(message.rpcId)?.callId : undefined;
    if (this.isSharedGuestWorkerWork(entry, id, message.rpcId)) entry.sharedGuestTainted = true;
    const forwarded = {
      type: message.type, server: message.server, tool: message.tool, args: message.args,
      ...(callId ? { callId } : {}),
    };
    this.clearIdleTimer(entry);
    entry.hostToolRequests += 1;
    (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(id);
    try {
      const result = current() && this.deps.hostToolRequest ? await this.deps.hostToolRequest(id, forwarded, current) : denied;
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result: current() ? result : denied });
    } catch {
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result: denied });
    } finally {
      entry.hostToolRequests -= 1;
      (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(id);
      this.scheduleIdleStop(entry);
    }
  }

  private async handlePrivateHostRequest(entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'authenticated-fetch' }>) {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const pending = entry.pending.get(message.rpcId);
    const reply = (ok: boolean, result?: unknown) => this.replyToWorker(entry,
      { type: 'node-host-result', reqId: message.reqId, ok, ...(ok ? { result } : {}) });
    const assertCurrent = () => {
      const current = this.deps.getGhost(ghostId);
      if (!pending?.signal || pending.signal.aborted
        || (!pending.callId || this.deps.getCallSignal?.(ghostId, pending.callId) !== pending.signal)
        || entry.pending.get(message.rpcId) !== pending
        || this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
        || !current?.enabled || current.dir !== entry.ghost.dir
        || JSON.stringify(current.manifest) !== pending.manifestSnapshot
        || (current.approval?.state === 'approved' ? current.approval.revision : undefined) !== pending.approvalRevision
        || !this.ownerScopeUsable(ghostId, pending.ownerScopeSnapshot)) throw new Error('NODE_HOST_UNAVAILABLE');
    };
    let acquired = false;
    try {
      assertCurrent();
      if ((pending!.hostRequests ?? 0) >= 4) throw new Error('NODE_HOST_BUSY');
      pending!.hostRequests = (pending!.hostRequests ?? 0) + 1;
      acquired = true;
        this.rememberPrivateSecret(entry, message.authorization.slice(7));
        if (!this.deps.authenticatedFetch) throw new Error('NODE_FETCH_UNAVAILABLE');
        const result = await this.deps.authenticatedFetch(ghostId,
          { ...message.request, callId: pending!.callId }, message.authorization, assertCurrent, pending!.hostAbort.signal);
        assertCurrent(); reply(true, result);
    } catch { reply(false); }
    finally { if (acquired && pending) pending.hostRequests = Math.max(0, (pending.hostRequests ?? 1) - 1); }
  }

  private authorizePlugin(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'device-authorize' | 'plugin-authorize' }>,
  ): void {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const pending = entry.pending.get(message.rpcId);
    const reply = (ok: boolean, result?: Awaited<PluginAuthorizationHandle['result']>) =>
      this.replyToWorker(entry, message.type === 'device-authorize'
        ? { type: 'device-authorize-result', reqId: message.reqId, ok }
        : { type: 'plugin-authorize-result', reqId: message.reqId, ok, ...(result ? { result } : {}) });
    const sessionId = pending?.signal && pending.callId
      ? this.deps.getCallSessionId?.(ghostId, pending.callId)
      : null;
    if (
      !pending?.signal ||
      !sessionId ||
      !this.isLiveBoundRpc(entry, message.rpcId) ||
      !(message.type === 'device-authorize' ? this.deps.openDeviceAuthorization : this.deps.openAuthorization) ||
      pending.authorizationStarted
    ) {
      reply(false);
      return;
    }
    pending.authorizationStarted = true;
    try {
      const request = message.type === 'device-authorize'
        ? { kind: 'device' as const, url: parseDeviceAuthorizationUrl(message.url) } : message.request;
      const checkTarget = message.type === 'device-authorize'
        ? bindDeviceAuthorizationTarget(entry.ghost.manifest, request.url)
        : bindPluginAuthorizationTarget(entry.ghost.manifest, request);
      const assertCurrent = () => {
        const currentGhost = this.deps.getGhost(ghostId);
        if (!currentGhost || !currentGhost.enabled || currentGhost.dir !== entry.ghost.dir)
          throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
        checkTarget(currentGhost.manifest);
        if (
          entry.pending.get(message.rpcId) !== pending ||
          !this.isLiveBoundRpc(entry, message.rpcId) ||
          !this.ownerScopeUsable(ghostId, pending.ownerScopeSnapshot) ||
          this.deps.getCallSessionId?.(ghostId, pending.callId!) !== sessionId ||
          this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
        )
          throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
      };
      assertCurrent();
      const input = {
        ghost: { id: ghostId, name: entry.ghost.manifest.name },
        sessionId,
        signal: pending.signal,
        assertCurrent,
        cancel: () => pending.cancel(),
      };
      let handle: DeviceAuthorizationHandle;
      let result: Promise<Awaited<PluginAuthorizationHandle['result']> | undefined>;
      if (message.type === 'device-authorize') {
        handle = this.deps.openDeviceAuthorization!({ ...input, url: request.url });
        result = handle.opened.then(() => undefined);
      } else {
        const authorization = this.deps.openAuthorization!({ ...input, request });
        handle = authorization;
        result = authorization.result;
      }
      pending.authorization = handle;
      void result
        .then(
          value => {
            assertCurrent();
            reply(true, value);
          },
          () => {
            reply(false);
            pending.cancel();
          },
        )
        .catch(() => {
          reply(false);
          pending.cancel();
        });
    } catch {
      reply(false);
      pending.cancel();
    }
  }

  private childCountOf(ghostId: string): number {
    let count = 0;
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) count += entry.children.size;
    }
    return count;
  }

  private reconcileProcessExits(ghostId: string): void {
    for (const proc of [...(this.liveProcesses.get(ghostId) ?? [])]) proc.reconcileExit?.();
  }

  private readonly childReservations = new Map<WorkerEntry, number>();

  private currentChildReservations(ghostId: string): number {
    let total = 0;
    for (const [entry, count] of this.childReservations) {
      if (
        GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId
        && this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) === entry
      ) total += count;
    }
    return total;
  }

  private replyToWorker(entry: WorkerEntry, message: GhostNodeChildToWorkerMessage): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    entry.child.sendControl?.(message);
  }

  private async spawnChildForWorker(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'spawn-child' }>,
  ): Promise<void> {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    this.reconcileProcessExits(ghostId);
    const fail = (reason: string): void => {
      this.deps.log?.warn('ghost node child spawn rejected', { ghostId, reason });
      this.replyToWorker(entry, {
        type: 'spawn-child-result',
        reqId: message.reqId,
        ok: false,
        message: reason,
      });
    };
    if (this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry) {
      return;
    }
    if (this.stoppedGhosts.has(ghostId)) {
      fail('插件正在停止，不能再启动子进程');
      return;
    }
    if (message.rpcId !== undefined && !this.isLiveBoundRpc(entry, message.rpcId)) {
      fail('The originating Node request is no longer active');
      return;
    }
    if (!this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)) {
      fail('Plugin owner boundary changed before child process dispatch');
      return;
    }
    const ghost = this.deps.getGhost(ghostId);
    const node = ghost?.enabled ? ghost.manifest.node : undefined;
    if (!node || node.childSpawn !== true) {
      fail('插件未声明 node.childSpawn,或当前未启用');
      return;
    }
    const declared = [node.entry, ...(node.entries ?? [])];
    if (!declared.includes(message.entry)) {
      fail('子进程入口必须逐字命中 ghost.json 申报清单(node.entry / node.entries)');
      return;
    }
    const reserved = this.currentChildReservations(ghostId);
    if (this.childCountOf(ghostId) + reserved >= GHOST_NODE_MAX_CHILDREN_PER_GHOST) {
      fail(`同时在世的子进程最多 ${GHOST_NODE_MAX_CHILDREN_PER_GHOST} 个`);
      return;
    }
    if (this.isSharedGuestWorkerWork(entry, ghostId, message.rpcId)) entry.sharedGuestTainted = true;
    this.childReservations.set(entry, (this.childReservations.get(entry) ?? 0) + 1);
    this.clearIdleTimer(entry);
    try {
      await this.spawnChildReserved(entry, message, ghostId);
    } finally {
      const left = (this.childReservations.get(entry) ?? 1) - 1;
      if (left <= 0) this.childReservations.delete(entry);
      else this.childReservations.set(entry, left);
      this.scheduleIdleStop(entry);
    }
  }

  private childEntryIsApprovedHarness(ghost: InstalledGhost | null, entryRel: string): boolean {
    if (!ghost || !ghost.enabled || ghost.approval?.state !== 'approved') return false;
    return approvedGhostHarnesses(ghost).some(
      (harness) => harness.protocol === 'acp' && harness.entry === entryRel,
    );
  }

  private async resolveChildHarnessProxy(ghostId: string, entryRel: string): Promise<string | undefined> {
    if (!this.childEntryIsApprovedHarness(this.deps.getGhost(ghostId), entryRel)) return undefined;
    try {
      const pendingProxy = this.deps.prepareLocalHarnessProxy?.();
      if (!pendingProxy) return undefined;
      const harnessProxy = await this.boundProxyPrepare(pendingProxy);
      if (!harnessProxy) return undefined;
      const current = this.deps.getGhost(ghostId);
      return this.childEntryIsApprovedHarness(current, entryRel) ? harnessProxy : undefined;
    } catch {
      return undefined;
    }
  }

  private boundProxyPrepare(promise: Promise<string | undefined>): Promise<string | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = this.setTimer(() => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      }, CHILD_PROXY_PREPARE_TIMEOUT_MS);
      timer.unref?.();
      promise.then((value) => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        resolve(value);
      }, () => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        resolve(undefined);
      });
    });
  }

  private async spawnChildReserved(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'spawn-child' }>,
    ghostId: string,
  ): Promise<void> {
    const fail = (reason: string): void => {
      this.deps.log?.warn('ghost node child spawn rejected', { ghostId, reason });
      this.replyToWorker(entry, {
        type: 'spawn-child-result',
        reqId: message.reqId,
        ok: false,
        message: reason,
      });
    };
    const entryPath = path.resolve(entry.ghost.dir, ...message.entry.split('/'));
    const root = path.resolve(entry.ghost.dir);
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) {
      fail('子进程入口越出插件安装目录');
      return;
    }

    const harnessProxy = await this.resolveChildHarnessProxy(ghostId, message.entry);
    const current = this.deps.getGhost(ghostId);
    if (
      this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
      || this.stoppedGhosts.has(ghostId)
      || !current
      || nodeInstallIdentity(current) !== entry.installIdentity
      || !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)
      || (message.rpcId !== undefined && !this.isLiveBoundRpc(entry, message.rpcId))
    ) {
      fail('插件状态已变化，子进程不再启动');
      return;
    }
    let proc: NodeWorkerProcess;
    try {
      proc = this.deps.spawnChildProcess(
        entryPath,
        resolvePluginProcessCwd(),
        ghostId,
        message.args ?? [],
        entry.ghost.manifest.node?.inheritEnv === true,
        harnessProxy,
      );
    } catch (error) {
      fail(error instanceof Error ? error.message : '子进程启动失败');
      return;
    }
    const startingChild = this.trackStartingChild(ghostId, proc);
    const signal = message.rpcId === undefined ? undefined : entry.pending.get(message.rpcId)?.signal;
    const abortStarting = () => this.stopStartingChild(startingChild, true);
    signal?.addEventListener('abort', abortStarting, { once: true });
    if (signal?.aborted) abortStarting();
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let startTimer: NodeJS.Timeout | null = null;
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          if (startTimer) this.clearTimer(startTimer);
          outcome();
        };
        startTimer = this.setTimer(
          () => settle(() => reject(new Error('子进程启动超时'))),
          DEFAULT_START_TIMEOUT_MS,
        );
        startTimer.unref?.();
        proc.once('spawn', () => settle(resolve));
        proc.once('error', (error) => settle(() => reject(error)));
        proc.once('exit', (code) => settle(() => reject(new Error(`子进程启动前退出(code=${code})`))));
        if (proc.reconcileExit?.()) settle(() => reject(new Error('子进程已退出')));
      });
    } catch (error) {
      this.stopStartingChild(startingChild, true);
      fail(error instanceof Error ? error.message : '子进程启动失败');
      return;
    } finally {
      signal?.removeEventListener('abort', abortStarting);
    }

    if (startingChild.exited || proc.reconcileExit?.()) {
      fail('子进程就绪后已退出');
      return;
    }

    if (
      this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
      || !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)
      || (message.rpcId !== undefined && !this.isLiveBoundRpc(entry, message.rpcId))
    ) {
      try {
        proc.kill('SIGKILL');
      } catch {
      }
      return;
    }

    this.forgetStartingChild(startingChild);
    const child: ChildProcEntry = {
      childId: randomUUID(),
      ...(message.rpcId !== undefined ? { rpcId: message.rpcId } : {}),
      entryRel: message.entry,
      proc,
      hardKillTimer: null,
      stopping: false,
    };
    entry.children.set(child.childId, child);
    this.clearIdleTimer(entry);
    proc.stdout.on('data', (chunk) => {
      this.replyToWorker(entry, {
        type: 'child-stdout',
        childId: child.childId,
        b64: Buffer.from(chunk).toString('base64'),
      });
    });
    proc.stderr.on('data', (chunk) => {
      this.replyToWorker(entry, {
        type: 'child-stderr',
        childId: child.childId,
        b64: Buffer.from(chunk).toString('base64'),
      });
    });
    proc.on('exit', (code) => this.handleChildExit(entry, child, code));
    proc.on('error', () => this.stopChild(entry, child, false));
    this.deps.log?.info('ghost node child spawned', {
      ghostId,
      entry: message.entry,
      childId: child.childId,
      pid: proc.pid,
    });
    this.replyToWorker(entry, {
      type: 'spawn-child-result',
      reqId: message.reqId,
      ok: true,
      childId: child.childId,
      ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
    });
  }

  private handleChildExit(entry: WorkerEntry, child: ChildProcEntry, code: number | null): void {
    if (entry.children.get(child.childId) !== child) return;
    entry.children.delete(child.childId);
    if (child.hardKillTimer) {
      this.clearTimer(child.hardKillTimer);
      child.hardKillTimer = null;
    }
    if (!entry.stopping) {
      this.replyToWorker(entry, { type: 'child-exit', childId: child.childId, code });
      this.scheduleIdleStop(entry);
    }
  }

  private stopChild(entry: WorkerEntry, child: ChildProcEntry, silent: boolean): void {
    if (child.stopping) return;
    child.stopping = true;
    if (silent) {
      entry.children.delete(child.childId);
    }
    try {
      child.proc.kill('SIGTERM');
      child.hardKillTimer = this.setTimer(() => {
        child.hardKillTimer = null;
        try {
          child.proc.kill('SIGKILL');
        } catch {
        }
      }, PROCESS_STOP_GRACE_MS);
      child.hardKillTimer.unref?.();
    } catch {
    }
  }

  private readonly harnessProcesses = new Map<string, Set<HarnessProcEntry>>();
  private readonly harnessSpawnBlocked = new Set<string>();

  resumeHarnesses(ghostId: string): void {
    if (this.deps.startBlockedReason?.(ghostId)) return;
    this.harnessSpawnBlocked.delete(ghostId);
    this.cancelProcessDrainWaiters(ghostId);
  }

  harnessProcessCount(ghostId: string): number {
    return this.harnessProcesses.get(ghostId)?.size ?? 0;
  }

  getDiagnosticsSnapshot(): GhostNodeRuntimeDiagnosticsSnapshot {
    const byGhost: Record<string, GhostNodePluginRuntimeDiagnostics> = Object.create(null);
    const ensure = (ghostId: string): GhostNodePluginRuntimeDiagnostics => {
      let item = byGhost[ghostId];
      if (!item) {
        item = {
          workerEntries: [],
          startingWorkerEntries: [],
          harnessProcessCount: 0,
          harnessSpawnBlocked: false,
          stopped: false,
          liveProcessCount: 0,
        };
        byGhost[ghostId] = item;
      }
      return item;
    };
    for (const [key, entry] of this.workers) {
      const sep = key.indexOf('::');
      const ghostId = sep >= 0 ? key.slice(0, sep) : GhostNodeRuntimeBroker.instanceId(entry.ghost);
      const item = ensure(ghostId);
      if (!item.workerEntries.includes(entry.entryRel)) item.workerEntries.push(entry.entryRel);
    }
    for (const key of this.startingWorkers.keys()) {
      const sep = key.indexOf('::');
      if (sep <= 0) continue;
      const ghostId = key.slice(0, sep);
      const entryRel = key.slice(sep + 2);
      const item = ensure(ghostId);
      if (entryRel && !item.startingWorkerEntries.includes(entryRel)) item.startingWorkerEntries.push(entryRel);
    }
    for (const [ghostId, set] of this.harnessProcesses) {
      ensure(ghostId).harnessProcessCount = set.size;
    }
    for (const ghostId of this.harnessSpawnBlocked) {
      ensure(ghostId).harnessSpawnBlocked = true;
    }
    for (const ghostId of this.stoppedGhosts) {
      ensure(ghostId).stopped = true;
    }
    for (const [ghostId, set] of this.liveProcesses) {
      ensure(ghostId).liveProcessCount = set.size;
    }
    return { destroyed: this.destroyed, byGhost };
  }

  listHarnessProcessPids(): number[] {
    const pids: number[] = [];
    for (const entries of this.harnessProcesses.values()) {
      for (const entry of entries) {
        const pid = entry.proc.pid;
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
    return pids;
  }

  async spawnHarness(
    ghostId: string,
    harnessId: string,
    options?: {
      remoteWorkspace?: boolean;
      guestWorkspace?: boolean;
      hostToolsOnly?: boolean;
      accountDir?: string;
      workingDir?: string;
      hostModelProxy?: import('./pluginHarnesses.js').PluginHarnessHostModelProxyConfig;
    },
  ): Promise<NodeWorkerProcess> {
    const blocked = this.deps.startBlockedReason?.(ghostId);
    if (blocked) throw new AgentStartupStoppedError(new Error(blocked));
    const readGhostSafely = (): InstalledGhost | null => {
      try {
        return this.deps.getGhost(ghostId);
      } catch {
        return null;
      }
    };
    const contextDetail = (ghost: InstalledGhost | null, extra?: string): string => {
      const pluginName = ghost?.manifest.name?.trim();
      const parts = [
        pluginName && pluginName !== ghostId ? `plugin=${pluginName}` : null,
        `ghostId=${ghostId}`,
        `harness=${harnessId}`,
        options?.remoteWorkspace ? 'remoteWorkspace=true' : null,
        extra ?? null,
      ].filter((part): part is string => Boolean(part));
      return `(${parts.join(', ')})`;
    };
    const logRejection = (reason: string, ghost: InstalledGhost | null): void => {
      this.deps.log?.warn('ghost harness spawn rejected', {
        ghostId,
        harnessId,
        pluginName: ghost?.manifest.name ?? null,
        enabled: ghost?.enabled ?? null,
        approvalState: ghost?.approval?.state ?? null,
        harnessSpawnBlocked: this.harnessSpawnBlocked.has(ghostId),
        remoteWorkspace: options?.remoteWorkspace === true,
        reason,
      });
    };
    const reject = (reason: string, ghost: InstalledGhost | null, extra?: string, publicMessage?: string): never => {
      const detailed = `${reason} ${contextDetail(ghost, extra)}`;
      logRejection(detailed, ghost);
      throw new AgentStartupStoppedError(new Error(publicMessage ?? detailed));
    };
    const byokRelay = options?.hostModelProxy?.byokRelay;
    const revokedStartup = () => new AcpConnectionClosedError({
      reason: 'closed-by-client', hostStopReason: 'byok-model-relay-revoked',
      ...(byokRelay?.bindingRemoved?.() ? { byokBindingRemoved: true } as const : {}),
    });
    const rejectRevokedStartup = (): never => {
      const error = revokedStartup();
      logRejection(error.message, readGhostSafely());
      throw new AgentStartupStoppedError(error);
    };
    if (byokRelay && this.stopGeneration.get(ghostId)?.blockingReason !== 'plugin-update'
      && !byokRelay.current()) rejectRevokedStartup();
    if (this.destroyed) reject('Plugin runtime is shutting down', null);
    if (this.harnessSpawnBlocked.has(ghostId)) {
      reject('The plugin is stopping or updating; try again after it is enabled', readGhostSafely(), undefined,
        this.stopGeneration.get(ghostId)?.blockingReason === 'plugin-update'
          ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE : undefined);
    }
    const ownerScopeSnapshot = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
      reject('Plugin owner boundary changed', readGhostSafely());
    }
    const ghost = this.deps.getGhost(ghostId);
    const resolved = ghost ? this.resolveHarness(ghost, harnessId) : null;
    if (!ghost || !resolved) {
      return reject(
        'This task engine is not enabled, approved and declared by the plugin',
        ghost,
        `enabled=${ghost?.enabled ?? false}, approval=${ghost?.approval?.state ?? 'missing'}`,
      );
    }
    const identity = harnessIdentity(ghost);
    const openingGeneration = this.stopGeneration.get(ghostId) ?? { value: 0 };
    this.stopGeneration.set(ghostId, openingGeneration);
    const generation = openingGeneration.value;

    const stillApproved = (): boolean => {
      const current = this.deps.getGhost(ghostId);
      return !this.destroyed && !this.harnessSpawnBlocked.has(ghostId)
        && (this.stopGeneration.get(ghostId)?.value ?? 0) === generation
        && this.ownerScopeUsable(ghostId, ownerScopeSnapshot)
        && !!current && harnessIdentity(current) === identity && !!this.resolveHarness(current, harnessId)
        && !this.deps.startBlockedReason?.(ghostId);
    };
    let proc: NodeWorkerProcess;
    try {
      const entryArgs = [
        ...(options?.guestWorkspace
          ? [GHOST_HARNESS_REMOTE_WORKSPACE_ARG, GHOST_HARNESS_GUEST_WORKSPACE_ARG]
          : options?.remoteWorkspace
            ? [GHOST_HARNESS_REMOTE_WORKSPACE_ARG]
            : []),
        ...(options?.accountDir ? [GHOST_HARNESS_ACCOUNT_DIR_ARG, options.accountDir] : []),
        ...(options?.hostToolsOnly ? [GHOST_HARNESS_HOST_TOOLS_ONLY_ARG] : []),
      ];
      const isLocalWorkspace = !options?.remoteWorkspace && !options?.guestWorkspace;
      const pendingProxy = isLocalWorkspace
        ? this.deps.prepareLocalHarnessProxy?.() : undefined;
      const harnessProxy = pendingProxy ? await pendingProxy : undefined;
      if (pendingProxy && !byokRelay && !stillApproved()) throw new Error('The plugin changed while the task engine was starting');
      let resolveExtraEnv: ResolvePluginChildExtraEnv | undefined;
      if (isLocalWorkspace && this.deps.resolveLocalHarnessExtraEnv) {
        resolveExtraEnv = (baseEnv) => {
          try {
            return this.deps.resolveLocalHarnessExtraEnv?.(baseEnv);
          } catch (error) {
            this.deps.log?.warn('failed to resolve local harness extra env (ignored)', {
              ghostId,
              harnessId,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          }
        };
      }
      if (byokRelay && (!isLocalWorkspace || !stillApproved() || !byokRelay.current()
        || (!ghost.approvedByokModelRelay?.includes(harnessId) && !byokRelay.administratorAuthorized?.()))) {
        throw revokedStartup();
      }
      const hostModelProxy = options?.hostModelProxy;
      const hostModelEnv: Record<string, string> = hostModelProxy ? {
        [GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV]: hostModelProxy.url,
        [GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV]: hostModelProxy.token,
        [GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV]: hostModelProxy.protocol,
        [GHOST_HARNESS_HOST_MODEL_ID_ENV]: hostModelProxy.modelId,
        ...(hostModelProxy.profileDir ? { [GHOST_HARNESS_HOST_MODEL_PROFILE_DIR_ENV]: hostModelProxy.profileDir } : {}),
        ...(hostModelProxy.contextWindow !== undefined
          ? { [GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV]: String(hostModelProxy.contextWindow) } : {}),
        ...(hostModelProxy.maxOutputTokens !== undefined
          ? { [GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV]: String(hostModelProxy.maxOutputTokens) } : {}),
      } : {};
      const harnessCwd = isLocalWorkspace && !options?.hostToolsOnly
        ? resolvePluginChildCwd(options?.workingDir, resolved.root)
        : resolvePluginProcessCwd();
      proc = this.deps.spawnChildProcess(resolved.entryPath, harnessCwd, ghostId, entryArgs,
        ghost.manifest.node?.inheritEnv === true, harnessProxy, resolveExtraEnv, hostModelEnv);
    } catch (error) {
      if (openingGeneration.reason === 'plugin-update') {
        logRejection(error instanceof Error ? error.message : 'Task engine failed to start', ghost);
        throw new AgentStartupStoppedError(new Error(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, { cause: error }));
      }
      if (error instanceof AcpConnectionClosedError && error.info.hostStopReason === 'byok-model-relay-revoked') {
        logRejection(error.message, ghost);
        throw new AgentStartupStoppedError(error);
      }
      return reject(error instanceof Error ? error.message : 'Task engine failed to start', ghost);
    }
    this.trackLiveProcess(ghostId, proc);
    const entry: HarnessProcEntry = { ghostId, harnessId, proc, hardKillTimer: null, stopping: false,
      ...(byokRelay ? { revokeModelRelay: byokRelay.revoke } : {}) };
    const processes = this.harnessProcesses.get(ghostId) ?? new Set<HarnessProcEntry>();
    processes.add(entry);
    this.harnessProcesses.set(ghostId, processes);
    let exited = false;
    const whenStopped = new Promise<void>((resolve) => {
      proc.once('exit', () => {
        exited = true;
        this.forgetHarnessProcess(entry);
        resolve();
      });
    });
    proc.on('error', () => this.stopHarnessProcess(entry, true));
    try {
      proc.redactStderr = !!byokRelay || ghost.manifest.node?.inheritEnv === true;
      this.logHarnessStderr(entry);
      await new Promise<void>((resolve, fail) => {
        let settled = false;
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          this.clearTimer(startTimer);
          outcome();
        };
        const startTimer = this.setTimer(() => settle(() => fail(new Error(`Task engine start timed out ${contextDetail(ghost)}`))), DEFAULT_START_TIMEOUT_MS);
        startTimer.unref?.();
        proc.once('spawn', () => settle(resolve));
        proc.once('error', (error) => settle(() => fail(error)));
        proc.once('exit', (code) => settle(() => fail(new Error(`Task engine exited before it was ready (code=${code}) ${contextDetail(ghost)}`))));
      });
      if (exited || entry.stopping || !stillApproved() || (byokRelay && !byokRelay.current())) {
        throw new Error(`The plugin changed while the task engine was starting ${contextDetail(ghost)}`);
      }
    } catch (error) {
      const revoked = byokRelay && (proc.hostStopReason === 'byok-model-relay-revoked'
        || (!exited && !byokRelay.current()));
      if (!exited) this.stopHarnessProcess(entry, true);
      const cause = proc.hostStopReason === 'plugin-update'
        ? new Error(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, { cause: error })
        : revoked ? revokedStartup()
        : error instanceof Error ? error : new Error(`Task engine failed to start ${contextDetail(ghost)}`);
      logRejection(cause.message, ghost);
      if (exited) throw new AgentStartupStoppedError(cause);
      throw new AgentStartupCleanupPendingError(cause.message, {
        cause,
        whenStopped,
        retryCleanup: async () => {
          if (exited) return;
          const stopped = this.waitForProcessExit(proc, ghostId);
          try { proc.kill('SIGKILL'); } catch { }
          await stopped;
        },
      });
    }
    entry.ready = true;
    this.deps.log?.info('ghost harness spawned', { ghostId, harnessId, pid: proc.pid });
    return proc;
  }

  private resolveHarness(ghost: InstalledGhost, harnessId: string): { entryPath: string; root: string } | null {
    const node = ghost.manifest.node;
    if (!ghost.enabled || ghost.approval?.state !== 'approved' || !node) return null;
    const harness = approvedGhostHarnesses(ghost).find((item) => item.id === harnessId);
    if (!harness || harness.protocol !== 'acp' || !(node.entries ?? []).includes(harness.entry)) return null;
    const root = path.resolve(ghost.dir);
    const entryPath = path.resolve(root, ...harness.entry.split('/'));
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) return null;
    return { entryPath, root };
  }

  private logHarnessStderr(entry: HarnessProcEntry): void {
    const decoder = new StringDecoder('utf8');
    let seen = 0;
    let truncated = false;
    entry.proc.stderr.on('data', (chunk) => {
      if (truncated) return;
      const decoded = decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const remaining = HARNESS_STDERR_LOG_CAP - seen;
      seen += decoded.length;
      const text = (entry.proc.redactStderr && decoded ? '[REDACTED]' : decoded.trim()).slice(0, Math.min(4_096, remaining));
      if (text) this.deps.log?.warn('ghost harness stderr', { ghostId: entry.ghostId, harnessId: entry.harnessId, text });
      if (seen >= HARNESS_STDERR_LOG_CAP) {
        truncated = true;
        this.deps.log?.warn('ghost harness stderr truncated', { ghostId: entry.ghostId, harnessId: entry.harnessId });
      }
    });
  }

  private forgetHarnessProcess(entry: HarnessProcEntry): void {
    entry.revokeModelRelay?.();
    if (entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    const processes = this.harnessProcesses.get(entry.ghostId);
    if (!processes) return;
    processes.delete(entry);
    if (processes.size === 0) this.harnessProcesses.delete(entry.ghostId);
  }

  private stopHarnessProcess(entry: HarnessProcEntry, force = false, reason?: 'plugin-update', revokeAuthority = false): void {
    if (entry.stopping) return;
    entry.stopping = true;
    if (revokeAuthority && !reason && entry.revokeModelRelay) {
      entry.proc.hostStopReason = 'byok-model-relay-revoked';
    }
    entry.revokeModelRelay?.();
    const kill = (signal: NodeJS.Signals): void => {
      const previousReason = entry.proc.hostStopReason;
      let signalled = false;
      try {
        if (reason) entry.proc.hostStopReason = reason;
        signalled = entry.proc.kill(signal);
      } finally {
        if (reason && !signalled) {
          if (previousReason) entry.proc.hostStopReason = previousReason;
          else delete entry.proc.hostStopReason;
        }
      }
    };
    try {
      kill(force ? 'SIGKILL' : 'SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          kill('SIGKILL');
        } catch {
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
    }
  }

  stop(ghostId: string, reason?: 'plugin-update'): void {
    const previousGeneration = this.stopGeneration.get(ghostId);
    if (previousGeneration) previousGeneration.reason = reason;
    this.stopGeneration.set(ghostId, { value: (previousGeneration?.value ?? 0) + 1, blockingReason: reason });
    this.cancelProcessDrainWaiters(ghostId);
    this.stoppedGhosts.add(ghostId);
    for (const start of this.startControllers.values()) {
      if (start.id === ghostId) start.controller.abort(new WorkerStartError('Node 工作进程启动已取消', false, true));
    }
    this.harnessSpawnBlocked.add(ghostId);
    this.deps.onStopped?.(ghostId);
    for (const harness of [...(this.harnessProcesses.get(ghostId) ?? [])]) {
      this.stopHarnessProcess(harness, false, reason, true);
    }
    for (const starting of [...(this.startingChildren.get(ghostId) ?? [])]) {
      this.stopStartingChild(starting);
    }
    for (const [key, entry] of [...this.workers]) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) this.stopWorker(key, entry);
    }
  }

  async stopAndWait(ghostId: string, reason?: 'plugin-update', update?: LocalUpdateProcessWait, onSettledLate?: () => void): Promise<void> {
    this.stoppedGhosts.add(ghostId);
    this.reconcileProcessExits(ghostId);
    const processes = new Set(this.liveProcesses.get(ghostId) ?? []);
    const nextGeneration = (this.stopGeneration.get(ghostId)?.value ?? 0) + 1;
    const stopCurrent = () => !this.destroyed && this.stopGeneration.get(ghostId)?.value === nextGeneration &&
      this.harnessSpawnBlocked.has(ghostId) && !this.liveProcesses.get(ghostId)?.size;
    const wait = update && { signal: update.signal, onTimeout: (error: Error) => update.onTimeout(error, stopCurrent) };
    const exited = [...processes].map(process => this.waitForProcessExit(process, ghostId, wait));
    this.stop(ghostId, reason);
    const generation = this.stopGeneration.get(ghostId)?.value ?? 0;
    try {
      await Promise.all(exited);
    } catch (error) {
      if (onSettledLate && this.stopGeneration.get(ghostId)?.value === generation) {
        this.whenProcessesExited(ghostId, onSettledLate);
      }
      if (!update) this.notifyWhenStopSettlesLate(ghostId, processes, generation);
      throw error;
    }
  }

  private notifyWhenStopSettlesLate(
    ghostId: string,
    processes: ReadonlySet<NodeWorkerProcess>,
    generation: number,
  ): void {
    const live = this.liveProcesses.get(ghostId);
    const pending = [...processes].filter((process) => live?.has(process));
    const exits = pending.map((process) => new Promise<void>((resolve) => process.once('exit', () => resolve())));
    void Promise.all(exits).then(() => {
      this.setTimer(() => {
        if (this.destroyed || (this.stopGeneration.get(ghostId)?.value ?? 0) !== generation) return;
        this.deps.onStopSettledLate?.(ghostId);
      }, 0);
    });
  }

  private waitForProcessExit(process: NodeWorkerProcess, ghostId: string,
    update?: { signal: AbortSignal; onTimeout(error: Error): void }): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let processError: Error | null = null;
      let timer: NodeJS.Timeout | null = null;
      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) this.clearTimer(timer);
        update?.signal.removeEventListener('abort', abort);
        process.off?.('exit', exit);
        outcome();
      };
      const exit = () => settle(resolve);
      const abort = () => settle(() => reject(update?.signal.reason));
      const failure = (error: Error) => new Error(`插件 Node 进程停止失败(${ghostId}): ${error.message}`);
      const reconcile = () => {
        if (settled || !process.reconcileExit) return;
        try { process.reconcileExit(); } catch (error) { settle(() => reject(error)); }
        if (!settled) {
          timer = this.setTimer(reconcile, 1_000);
          timer.unref?.();
        }
      };
      timer = this.setTimer(() => {
        const error = processError ? failure(processError) : new Error(`插件 Node 进程停止超时(${ghostId})`);
        if (update && !processError) {
          update.onTimeout(error);
          reconcile();
        } else settle(() => reject(error));
      }, PROCESS_STOP_WAIT_TIMEOUT_MS);
      timer.unref?.();
      process.once('exit', exit);
      process.once('error', (error) => {
        processError = error;
        if (update) settle(() => reject(failure(error)));
      });
      update?.signal.addEventListener('abort', abort, { once: true });
      if (update?.signal.aborted) abort();
    });
  }

  whenProcessesExited(ghostId: string, onDrained: () => void): void {
    if (this.destroyed) return;
    const generation = this.stopGeneration.get(ghostId)?.value ?? 0;
    this.reconcileProcessExits(ghostId);
    const pending = new Set(this.liveProcesses.get(ghostId) ?? []);
    const invokeSafely = (): void => {
      if (this.destroyed || (this.stopGeneration.get(ghostId)?.value ?? 0) !== generation) return;
      try {
        onDrained();
      } catch (error) {
        this.deps.log?.warn('ghost process drain recovery callback failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (pending.size === 0) {
      invokeSafely();
      return;
    }
    let cancelled = false;
    const listeners = new Map<NodeWorkerProcess, () => void>();
    const cleanup = (): void => {
      cancelled = true;
      for (const [proc, listener] of listeners) {
        proc.off?.('exit', listener);
      }
      listeners.clear();
      pending.clear();
    };
    const waiter = { cleanup };
    const waiters = this.processDrainWaiters.get(ghostId) ?? new Set<{ cleanup: () => void }>();
    waiters.add(waiter);
    this.processDrainWaiters.set(ghostId, waiters);
    for (const proc of pending) {
      const onExit = (): void => {
        if (cancelled) return;
        listeners.delete(proc);
        pending.delete(proc);
        if (pending.size > 0) return;
        const set = this.processDrainWaiters.get(ghostId);
        set?.delete(waiter);
        if (set && set.size === 0) this.processDrainWaiters.delete(ghostId);
        invokeSafely();
      };
      listeners.set(proc, onExit);
      proc.once('exit', onExit);
    }
  }

  private cancelProcessDrainWaiters(ghostId: string): void {
    const waiters = this.processDrainWaiters.get(ghostId);
    if (!waiters) return;
    this.processDrainWaiters.delete(ghostId);
    for (const waiter of waiters) waiter.cleanup();
  }

  private readonly liveProcesses = new Map<string, Set<NodeWorkerProcess>>();
  private readonly processDrainWaiters = new Map<string, Set<{ cleanup: () => void }>>();

  private trackLiveProcess(ghostId: string, process: NodeWorkerProcess): void {
    const processes = this.liveProcesses.get(ghostId) ?? new Set<NodeWorkerProcess>();
    if (processes.has(process)) return;
    processes.add(process);
    this.liveProcesses.set(ghostId, processes);
    process.once('exit', () => {
      const current = this.liveProcesses.get(ghostId);
      if (!current) return;
      current.delete(process);
      if (current.size === 0) this.liveProcesses.delete(ghostId);
    });
  }

  private readonly startingChildren = new Map<string, Set<StartingChildProcEntry>>();

  private trackStartingChild(ghostId: string, proc: NodeWorkerProcess): StartingChildProcEntry {
    this.trackLiveProcess(ghostId, proc);
    const entry: StartingChildProcEntry = { ghostId, proc, hardKillTimer: null, stopping: false, exited: false };
    const children = this.startingChildren.get(ghostId) ?? new Set<StartingChildProcEntry>();
    children.add(entry);
    this.startingChildren.set(ghostId, children);
    proc.once('exit', () => {
      entry.exited = true;
      this.forgetStartingChild(entry);
    });
    return entry;
  }

  private forgetStartingChild(entry: StartingChildProcEntry): void {
    if (entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    const children = this.startingChildren.get(entry.ghostId);
    if (!children) return;
    children.delete(entry);
    if (children.size === 0) this.startingChildren.delete(entry.ghostId);
  }

  private stopStartingChild(entry: StartingChildProcEntry, force = false): void {
    if (entry.exited || entry.stopping) return;
    entry.stopping = true;
    try {
      entry.proc.kill(force ? 'SIGKILL' : 'SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          entry.proc.kill('SIGKILL');
        } catch {
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
    }
  }

  private stopWorker(key: string, entry: WorkerEntry): void {
    const hadGuestWork = entry.sharedGuestTainted;
    entry.stopping = true;
    this.workers.delete(key);
    this.exitGen.set(key, (this.exitGen.get(key) ?? 0) + 1);
    this.clearIdleTimer(entry);
    for (const child of [...entry.children.values()]) this.stopChild(entry, child, true);
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('exit', 'Node 工作进程已停止'));
    }
    entry.pending.clear();
    entry.exposedSecretValues.clear();
    entry.privateSecretValues.clear();
    const stopPid = entry.diagnosticPid;
    let sigtermKillReturned = false;
    try {
      sigtermKillReturned = entry.child.kill('SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          const killReturned = entry.child.kill('SIGKILL');
          debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
            ghostId: entry.ghost.manifest.id,
            entry: entry.entryRel,
            appRunId: entry.appRunId,
            attemptId: entry.attemptId,
            ...(entry.diagnosticPid !== undefined ? { pid: entry.diagnosticPid } : {}),
            stage: 'sigkill-requested',
            killReturned,
          });
        } catch {
          debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
            ghostId: entry.ghost.manifest.id,
            entry: entry.entryRel,
            appRunId: entry.appRunId,
            attemptId: entry.attemptId,
            ...(entry.diagnosticPid !== undefined ? { pid: entry.diagnosticPid } : {}),
            stage: 'sigkill-requested',
            killReturned: false,
          });
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
    }
    this.sendStatus(entry.ghost, 'stopped', undefined, entry.entryRel, hadGuestWork, entry.ownerScopeSnapshot);
    if (entry.stoppingStartedAt === undefined) entry.stoppingStartedAt = Date.now();
    debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
      ghostId: entry.ghost.manifest.id,
      entry: entry.entryRel,
      appRunId: entry.appRunId,
      attemptId: entry.attemptId,
      ...(stopPid !== undefined ? { pid: stopPid } : {}),
      stage: 'sigterm-requested',
      killReturned: sigtermKillReturned,
    });
  }

  destroyAll(): void {
    this.destroyed = true;
    for (const { controller } of this.startControllers.values()) {
      controller.abort(new WorkerStartError('Node 工作进程启动已取消', false, true));
    }
    for (const ghostId of [...this.processDrainWaiters.keys()]) {
      this.cancelProcessDrainWaiters(ghostId);
    }
    for (const processes of [...this.harnessProcesses.values()]) {
      for (const harness of [...processes]) this.stopHarnessProcess(harness);
    }
    for (const [key, entry] of [...this.workers]) this.stopWorker(key, entry);
    this.unacknowledgedGuestEvents.clear();
    this.logicRuntimeStates.clear();
    this.logicRuntimeGenerations.clear();
  }

  private readonly startControllers = new Map<string, { id: string; scope: unknown; controller: AbortController }>();
  private readonly startingWorkers = new Map<string, Promise<WorkerEntry>>();

  private readonly stoppedGhosts = new Set<string>();
  private readonly stopGeneration = new Map<string, {
    value: number;
    reason?: 'plugin-update';
    blockingReason?: 'plugin-update';
  }>();

  private readonly exitGen = new Map<string, number>();

  private destroyed = false;

  private async ensureWorker(
    ghost: InstalledGhost,
    entryRel: string,
    ownerScopeSnapshot: unknown,
  ): Promise<WorkerEntry> {
    const ghostId = GhostNodeRuntimeBroker.instanceId(ghost);
    const installIdentity = nodeInstallIdentity(ghost);
    const assertInstall = (entry?: WorkerEntry) => {
      const blocked = this.deps.startBlockedReason?.(ghostId);
      if (blocked) throw new WorkerStartError(blocked, false, true);
      if (this.hasDifferentWorkerInstall(ghostId, installIdentity) ||
        (entry && entry.installIdentity !== installIdentity)) {
        throw new WorkerStartError('插件正在切换版本，请稍后重试', false, true);
      }
    };
    assertInstall();
    const key = GhostNodeRuntimeBroker.keyOf(ghostId, entryRel);
    const inflight = this.startingWorkers.get(key);
    if (inflight) {
      const entry = await inflight;
      assertInstall(entry);
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), entry.ownerScopeSnapshot);
      return entry;
    }
    const existing = this.workers.get(key);
    if (existing) {
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), existing.ownerScopeSnapshot);
      return existing;
    }
    const controller = new AbortController();
    this.startControllers.set(key, { id: GhostNodeRuntimeBroker.instanceId(ghost), scope: ownerScopeSnapshot, controller });
    const starting = this.startWorkerWithRetry(ghost, entryRel, key, ownerScopeSnapshot, controller.signal);
    this.startingWorkers.set(key, starting);
    try {
      const entry = await starting;
      assertInstall(entry);
      return entry;
    } finally {
      this.startControllers.delete(key);
      this.startingWorkers.delete(key);
    }
  }

  private async startWorkerWithRetry(
    ghost: InstalledGhost,
    entryRel: string,
    key: string,
    ownerScopeSnapshot: unknown,
    signal: AbortSignal,
  ): Promise<WorkerEntry> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) {
      throw new WorkerStartError('Node 工作进程启动已取消', false, true);
    }
    const blocked = this.deps.startBlockedReason?.(GhostNodeRuntimeBroker.instanceId(ghost)) ?? null;
    if (blocked !== null) throw new WorkerStartError(blocked, false);
    this.sendStatus(ghost, 'starting', undefined, entryRel);
    let current = ghost;
    let lastError = new Error('Node 工作进程启动失败');
    for (let attempt = 1; attempt <= WORKER_START_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        signal.throwIfAborted();
        await this.delay(WORKER_START_RETRY_DELAYS_MS[attempt - 2] ?? 750, signal);
        signal.throwIfAborted();
        this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
        if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) throw lastError;
        const fresh = this.deps.getGhost(GhostNodeRuntimeBroker.instanceId(ghost));
        if (!fresh?.enabled) throw lastError;
        if (!fresh.manifest.node) throw lastError;
        const declaredEntries = [fresh.manifest.node.entry, ...(fresh.manifest.node.entries ?? [])];
        if (!declaredEntries.includes(entryRel)) throw lastError;
        current = fresh;
      }
      const attemptDiagnostic = this.createStartAttemptDiagnostic();
      debugDiagnostic(this.deps.log, 'ghost node startup attempt', {
        ghostId: ghost.manifest.id,
        entry: entryRel,
        attempt,
        appRunId: attemptDiagnostic.appRunId,
        attemptId: attemptDiagnostic.attemptId,
        stage: 'begin',
        observedMainWindowState: attemptDiagnostic.observedMainWindowState,
        observedScreenState: attemptDiagnostic.observedScreenState,
      });
      try {
        const entry = await this.startWorkerOnce(
          current,
          entryRel,
          key,
          ownerScopeSnapshot,
          attemptDiagnostic,
          signal,
        );
        debugDiagnostic(this.deps.log, 'ghost node startup settlement', {
          ghostId: ghost.manifest.id,
          entry: entryRel,
          attempt,
          ...this.startupSettlementMeta(attemptDiagnostic, 'ready'),
        });
        return entry;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const retryable = error instanceof WorkerStartError ? error.retryable : true;
        const diagnostic = error instanceof WorkerStartError ? error.diagnostic : undefined;
        const cancelled = error instanceof WorkerStartError && error.silent;
        const settlement = {
          ghostId: ghost.manifest.id,
          entry: entryRel,
          attempt,
          ...this.startupSettlementMeta(attemptDiagnostic, cancelled ? 'cancelled' : 'failed'),
          error:
            diagnostic?.error ??
            (attemptDiagnostic.observedTimeoutClass ? 'startup-timeout' : 'worker-start-failed'),
          ...(attemptDiagnostic.observedTimeoutClass
            ? { observedTimeoutClass: attemptDiagnostic.observedTimeoutClass }
            : {}),
        };
        if (cancelled) {
          debugDiagnostic(this.deps.log, 'ghost node startup settlement', settlement);
        } else {
          warnDiagnostic(this.deps.log, 'ghost node start attempt failed', {
            ...settlement,
            ...(attemptDiagnostic.observedTimeoutClass
              ? {
                  messageCount: attemptDiagnostic.messageCount,
                  readySeen: attemptDiagnostic.readySeen,
                  adapterReady: attemptDiagnostic.adapterReady,
                  adapterKilledAtDeadline: attemptDiagnostic.adapterKilledAtDeadline,
                }
              : {}),
          });
        }
        if (!retryable) break;
      }
    }
    if (!(lastError instanceof WorkerStartError) || !lastError.silent) {
      this.sendStatus(current, 'crashed', lastError.message, entryRel);
    }
    throw lastError;
  }

  private async startWorkerOnce(
    ghost: InstalledGhost,
    entryRel: string,
    key: string,
    ownerScopeSnapshot: unknown,
    attemptDiagnostic: StartAttemptDiagnostic,
    signal: AbortSignal,
  ): Promise<WorkerEntry> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    const node = ghost.manifest.node;
    if (!node) throw new WorkerStartError('ghost.json 缺少 node 工作进程详单', false);
    const entryPath = path.resolve(ghost.dir, ...entryRel.split('/'));
    const root = path.resolve(ghost.dir);
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) {
      throw new WorkerStartError('node 入口越出插件安装目录', false);
    }
    const forkStartedAt = this.diagnosticNow();
    let child: NodeWorkerProcess;
    try {
      child = this.deps.spawnProcess(entryPath, root, ghost.manifest.id, node.inheritEnv === true);
    } catch (error) {
      throw new WorkerStartError(
        error instanceof Error ? error.message : String(error),
        true,
        false,
        false,
        { error: 'utility-process-fork-threw' },
      );
    }
    this.trackLiveProcess(GhostNodeRuntimeBroker.instanceId(ghost), child);
    const readChildDiagnosticPid = (): number | undefined => readDiagnosticPid(child);
    attemptDiagnostic.pid = readChildDiagnosticPid();
    const entry: WorkerEntry = {
      ghost,
      installIdentity: nodeInstallIdentity(ghost),
      hostToolIdentity: { dir: ghost.dir,
        approvalRevision: ghost.approval?.state === 'approved' ? ghost.approval.revision : undefined },
      ownerScopeSnapshot,
      entryRel,
      child,
      startupPhase: true,
      startupStages: attemptDiagnostic.observedStages,
      appRunId: attemptDiagnostic.appRunId,
      attemptId: attemptDiagnostic.attemptId,
      diagnosticPid: attemptDiagnostic.pid,
      startupStderr: '',
      stderrSegments: [],
      stderrTotalChars: 0,
      stderrDecoder: new StringDecoder('utf8'),
      stdoutDecoder: new StringDecoder('utf8'),
      stdoutBuffer: '',
      nextId: 1,
      pending: new Map(),
      sharedGuestTainted:
        this.hasPendingSharedGuestRpcFor(GhostNodeRuntimeBroker.instanceId(ghost))
        || this.deps.isSharedGuestCall?.(GhostNodeRuntimeBroker.instanceId(ghost), undefined) === true,
      hostToolRequests: 0,
      networkRequests: 0,
      children: new Map(),
      idleTimer: null,
      hardKillTimer: null,
      mcpInitPromise: null,
      stopping: false,
      exposedSecretValues: new Set(),
      privateSecretValues: new Set(),
      exitDrain: null,
    };
    const recordStartupObservation = (observation: NodeWorkerStartupObservation): void => {
      if (
        observation.stage !== 'utility-process-spawned' &&
        observation.stage !== 'parent-port-ready'
      ) {
        return;
      }
      if (entry.startupStages.has(observation.stage)) return;
      entry.startupStages.add(observation.stage);
      const observedPid =
        typeof observation.pid === 'number' &&
        Number.isInteger(observation.pid) &&
        observation.pid > 0
          ? observation.pid
          : readChildDiagnosticPid();
      if (observedPid !== undefined) {
        attemptDiagnostic.pid = observedPid;
        entry.diagnosticPid = observedPid;
      }
      const observedAt = this.diagnosticNow();
      debugDiagnostic(this.deps.log, 'ghost node startup stage', {
        ghostId: ghost.manifest.id,
        entry: entryRel,
        appRunId: attemptDiagnostic.appRunId,
        attemptId: attemptDiagnostic.attemptId,
        ...(observedPid !== undefined ? { pid: observedPid } : {}),
        stage: observation.stage,
        ...(forkStartedAt !== undefined && observedAt !== undefined
          ? { elapsedMs: observedAt - forkStartedAt }
          : {}),
      });
    };
    try {
      child.onStartupObservation?.((observation) => {
        if (observation.stage === 'utility-process-spawned') {
          recordStartupObservation(observation);
        }
      });
    } catch {
    }
    this.workers.set(key, entry);
    if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) {
      this.workers.delete(key);
      try { child.kill('SIGKILL'); } catch { }
      throw new WorkerStartError('Node 工作进程启动已取消', false, true);
    }
    child.onControl?.((message) => this.handleWorkerControl(entry, message));
    child.stdout.on('data', (chunk) => this.handleStdout(entry, chunk));
    child.stderr.on('data', (chunk) => {
      if (entry.stopping || (this.workers.get(key) !== entry && !entry.exitDrain)) return;
      const decoded = this.redactStderrChunk(entry,
        entry.stderrDecoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
      if (entry.startupPhase && entry.startupStderr.length < STARTUP_STDERR_CAP) {
        entry.startupStderr = (entry.startupStderr + decoded).slice(0, STARTUP_STDERR_CAP);
      }
      if (decoded) entry.stderrSegments.push({ text: decoded, at: this.now() });
      entry.stderrTotalChars += decoded.length;
      if (entry.stderrTotalChars > EXIT_STDERR_CAP) {
        let excess = entry.stderrTotalChars - EXIT_STDERR_CAP;
        while (excess > 0 && entry.stderrSegments.length > 0) {
          const oldest = entry.stderrSegments[0];
          if (excess >= oldest.text.length) {
            entry.stderrSegments.shift();
            excess -= oldest.text.length;
          } else {
            oldest.text = oldest.text.slice(excess);
            excess = 0;
          }
        }
        entry.stderrTotalChars = EXIT_STDERR_CAP;
      }
      const text = decoded.trim().slice(0, 4_096);
      if (text) this.deps.log?.warn('ghost node stderr', { ghostId: ghost.manifest.id, text });
      if (
        !entry.exitDrain
        && this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)
      ) {
        this.renewPendingOnActivity(entry);
      }
    });
    child.on('exit', (code, signal) => this.handleExit(entry, code, signal, null));
    child.on('error', (error) => this.handleExit(entry, null, null, error));

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let startTimer: NodeJS.Timeout | null = null;
        const abort = () => settle(() => reject(signal.reason));
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', abort);
          if (startTimer) this.clearTimer(startTimer);
          outcome();
        };
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
        startTimer = this.setTimer(
          () =>
            settle(() => {
              const observedTimeoutClass: NodeWorkerObservedTimeoutClass = entry.startupStages.has(
                'utility-process-spawned',
              )
                ? 'native-observed-ready-not-observed'
                : 'native-not-observed';
              attemptDiagnostic.observedTimeoutClass = observedTimeoutClass;
              attemptDiagnostic.observedStagesAtDeadline = STARTUP_STAGE_ORDER.filter((stage) =>
                entry.startupStages.has(stage),
              );
              attemptDiagnostic.messageCount = 'unknown';
              attemptDiagnostic.readySeen = 'unknown';
              attemptDiagnostic.adapterReady = 'unknown';
              const state = readDiagnosticStartupState(entry.child);
              attemptDiagnostic.messageCount = state.messageCount;
              attemptDiagnostic.readySeen = state.readySeen;
              attemptDiagnostic.adapterReady = state.adapterReady;
              attemptDiagnostic.adapterKilledAtDeadline = readDiagnosticAdapterKilled(entry.child);
              reject(new WorkerStartError('Node 工作进程启动超时', false));
            }),
          DEFAULT_START_TIMEOUT_MS,
        );
        startTimer.unref?.();
        child.once('spawn', () => {
          settle(resolve);
          const pid = readChildDiagnosticPid();
          recordStartupObservation({
            stage: 'parent-port-ready',
            ...(pid !== undefined ? { pid } : {}),
          });
        });
        child.once('error', (error) =>
          settle(() =>
            reject(
              new WorkerStartError(error.message, true, false, false, {
                error: 'utility-process-error',
              }),
            ),
          ),
        );
        child.once('exit', (code, signal) => {
          const drainTimer = this.setTimer(() => {
            settle(() => {
              if (entry.stopping) {
                reject(new WorkerStartError('Node 工作进程启动已取消', false, true));
              } else {
                const hint = stderrHint(entry.startupStderr);
                reject(
                  new WorkerStartError(
                    `Node 工作进程启动前退出(code=${code}, signal=${signal ?? 'none'})${hint ? `:${hint}` : ''}`,
                    true,
                    false,
                    false,
                    { error: 'utility-process-exited-before-ready' },
                  ),
                );
              }
            });
          }, 10);
          drainTimer.unref?.();
        });
      });
    } catch (error) {
      if (this.workers.get(key) === entry) this.workers.delete(key);
      try {
        child.kill('SIGKILL');
      } catch {
      }
      const failedPid = readChildDiagnosticPid();
      if (failedPid !== undefined) attemptDiagnostic.pid = failedPid;
      throw error;
    }
    entry.startupPhase = false;
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    this.sendStatus(ghost, 'running', undefined, entryRel, undefined, ownerScopeSnapshot);
    this.scheduleIdleStop(entry);
    return entry;
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.clearTimer(timer);
        reject(signal.reason);
      };
      const timer = this.setTimer(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal.addEventListener('abort', abort, { once: true });
      timer.unref?.();
    });
  }

  private async ensureMcpInitialized(entry: WorkerEntry): Promise<void> {
    if (!entry.mcpInitPromise) {
      entry.mcpInitPromise = this.sendRpc(
        entry,
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'Cindy', version: '1' },
        },
        10_000,
      ).then(() => {
        this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot);
        this.writeLine(entry, {
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        });
      });
      entry.mcpInitPromise.catch(() => {
        entry.mcpInitPromise = null;
      });
    }
    await entry.mcpInitPromise;
  }

  private sendRpc(
    entry: WorkerEntry,
    method: string,
    params: unknown,
    timeoutMs: number,
    maxTotalMs?: number,
    hostSecrets?: Readonly<Record<string, string>>,
    ownerScopeSnapshot: unknown = entry.ownerScopeSnapshot,
    signal?: AbortSignal,
    callId?: string,
    secretInputCompleted = false,
    usageFeedback?: UsageRpcFeedback,
    sharedGuest = false,
  ): Promise<unknown> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), ownerScopeSnapshot);
    if (signal?.aborted) return Promise.reject(new NodeRpcError('cancelled', 'The tool call was cancelled'));
    this.clearIdleTimer(entry);
    const id = String(entry.nextId++);
    return new Promise((resolve, reject) => {
      const pending: PendingRpc = {
        onUsagePreview: usageFeedback?.onPreview,
        manifestSnapshot: JSON.stringify(entry.ghost.manifest),
        approvalRevision: entry.ghost.approval?.state === 'approved' ? entry.ghost.approval.revision : undefined,
        hostAbort: new AbortController(),
        resolve,
        reject,
        timer: null as unknown as NodeJS.Timeout,
        timeoutMs,
        deadlineAt: maxTotalMs !== undefined ? this.now() + maxTotalMs : null,
        expire: () => {
          entry.pending.delete(id);
          pending.cleanup();
          reject(new NodeRpcError('timeout', `Node 请求 ${method} 等待超时`));
          this.scheduleIdleStop(entry);
        },
        ownerScopeSnapshot,
        signal,
        callId,
        ...(sharedGuest ? { sharedGuest: true } : {}),
        cancel: () => abort(),
        cleanup: () => {
          pending.hostAbort.abort();
          pending.authorization?.dispose();
          signal?.removeEventListener('abort', abort);
          if (!signal) return;
          try { entry.child.sendControl?.({ type: 'request-settled', rpcId: id }); }
          catch { }
          for (const child of entry.children.values()) {
            if (child.rpcId === id) this.stopChild(entry, child, false);
          }
        },
      };
      const abort = () => {
        if (entry.pending.get(id) !== pending) return;
        entry.pending.delete(id);
        this.clearTimer(pending.timer);
        pending.cleanup();
        reject(new NodeRpcError('cancelled', 'The tool call was cancelled'));
        this.scheduleIdleStop(entry);
      };
      entry.pending.set(id, pending);
      this.armPendingTimer(pending);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      if (sharedGuest) entry.sharedGuestTainted = true;
      try {
        this.writeLine(entry, {
          jsonrpc: '2.0',
          id,
          method,
          params,
          ...(signal || usageFeedback || (hostSecrets && Object.keys(hostSecrets).length > 0)
            ? { cindy: {
                ...(usageFeedback ? { usagePreview: true, retryTimedOutUsage: usageFeedback.retryTimedOutUsage === true } : {}),
                ...(signal ? { cancelWithCall: true } : {}),
                ...(secretInputCompleted ? { secretInputCompleted: true } : {}),
                ...(hostSecrets && Object.keys(hostSecrets).length > 0 ? { secrets: hostSecrets } : {}),
              } }
            : {}),
        });
      } catch (error) {
        entry.pending.delete(id);
        this.clearTimer(pending.timer);
        pending.cleanup();
        reject(error);
      }
    });
  }

  private isLiveBoundRpc(entry: WorkerEntry, id: string): boolean {
    const signal = entry.pending.get(id)?.signal;
    return signal !== undefined && !signal.aborted;
  }

  private armPendingTimer(pending: PendingRpc): void {
    const delay =
      pending.deadlineAt === null
        ? pending.timeoutMs
        : Math.min(pending.timeoutMs, Math.max(0, pending.deadlineAt - this.now()));
    pending.timer = this.setTimer(pending.expire, delay);
    pending.timer.unref?.();
  }

  private renewPendingOnActivity(entry: WorkerEntry): void {
    if (entry.pending.size === 0) return;
    const now = this.now();
    for (const pending of entry.pending.values()) {
      if (pending.deadlineAt === null) continue;
      this.clearTimer(pending.timer);
      if (now >= pending.deadlineAt) {
        pending.expire();
        continue;
      }
      this.armPendingTimer(pending);
    }
  }

  private writeLine(entry: WorkerEntry, message: Record<string, unknown>): void {
    if (entry.child.stdin.destroyed) throw new NodeRpcError('exit', 'Node stdin 已关闭');
    entry.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdout(entry: WorkerEntry, chunk: Buffer | string): void {
    const key = GhostNodeRuntimeBroker.keyOf(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.entryRel);
    if (this.workers.get(key) !== entry) return;
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    entry.stdoutBuffer += entry.stdoutDecoder.write(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'),
    );
    for (;;) {
      const newline = entry.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = entry.stdoutBuffer.slice(0, newline).trim();
      entry.stdoutBuffer = entry.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.failProtocol(entry, 'Node stdout 不是合法的逐行 JSON-RPC');
        return;
      }
      this.renewPendingOnActivity(entry);
      this.handleRpcMessage(entry, message);
      if (this.workers.get(key) !== entry) return;
    }
    if (Buffer.byteLength(entry.stdoutBuffer, 'utf8') > MAX_STDIO_LINE_BYTES) {
      this.failProtocol(entry, 'Node stdout 单行超过 4MB');
    }
  }

  private handleRpcMessage(entry: WorkerEntry, message: unknown): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.failProtocol(entry, 'Node 返回的 JSON-RPC 消息必须是对象');
      return;
    }
    let msg = message as Record<string, unknown>;
    const serialized = JSON.stringify(message);
    if ([...entry.privateSecretValues].some(value => serialized.includes(JSON.stringify(value).slice(1, -1)))) {
      if (msg.id === undefined) return;
      msg = { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'NODE_CREDENTIAL_OUTPUT_BLOCKED' } };
    }
    if (msg.jsonrpc !== '2.0') {
      this.failProtocol(entry, 'Node 返回的消息缺少 jsonrpc: "2.0"');
      return;
    }
    if (msg.id !== undefined && typeof msg.method !== 'string') {
      const pending = entry.pending.get(String(msg.id));
      if (!pending) return;
      const value = msg.result as {
        isError?: unknown;
        ok?: unknown;
        structuredContent?: { ok?: unknown };
      } | null;
      const authorizationOk =
        !msg.error &&
        'result' in msg &&
        !!value &&
        typeof value === 'object' &&
        value.isError !== true &&
        value.ok !== false &&
        value.structuredContent?.ok !== false;
      pending.authorization?.finish(authorizationOk);
      entry.pending.delete(String(msg.id));
      this.clearTimer(pending.timer);
      pending.cleanup();
      if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), pending.ownerScopeSnapshot)) {
        pending.reject(new NodeRpcError('exit', 'Plugin owner boundary changed before response'));
        return;
      }
      if (msg.error && typeof msg.error === 'object') {
        const rpcError = msg.error as Record<string, unknown>;
        pending.reject(
          new NodeRpcError(
            'remote',
            typeof rpcError.message === 'string' ? rpcError.message : 'Node JSON-RPC 返回错误',
            rpcError.data,
          ),
        );
      } else if ('result' in msg) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new NodeRpcError('protocol', 'Node response 同时缺少 result 与 error'));
      }
      this.scheduleIdleStop(entry);
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      this.writeLine(entry, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Cindy host does not expose reverse RPC methods' },
      });
      return;
    }
    if (msg.method === 'cindy/harness-usage-preview' && msg.params && typeof msg.params === 'object') {
      const { requestId, usage } = msg.params as Record<string, unknown>;
      const pending = typeof requestId === 'string' ? entry.pending.get(requestId) : undefined;
      if (pending?.onUsagePreview && this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), pending.ownerScopeSnapshot)) {
        const accept = pending.onUsagePreview;
        pending.onUsagePreview = undefined;
        accept(usage);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
      const isGuest = this.isSharedGuestWorkerWork(entry, ghostId);
      if (isGuest) entry.sharedGuestTainted = true;
      this.dispatchGhostEvent(
        ghostId,
        {
          type: 'event',
          name: 'node-notification',
          method: msg.method,
          ...('params' in msg ? { params: msg.params } : {}),
          ts: this.now(),
        },
        isGuest ? { isGuest: true, ownerScopeSnapshot: entry.ownerScopeSnapshot } : null,
      );
      return;
    }
    this.failProtocol(entry, '无法识别 Node JSON-RPC 消息');
  }

  private failProtocol(entry: WorkerEntry, message: string): void {
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('protocol', message));
    }
    entry.pending.clear();
    this.deps.log?.warn('ghost node protocol failed', {
      ghostId: entry.ghost.manifest.id,
      message,
    });
    try {
      entry.child.kill('SIGKILL');
    } catch {
    }
  }

  private captureOwnerScope(): unknown {
    return this.deps.ownerScope?.capture();
  }

  private ownerScopeUsable(ghostId: string, captured: unknown): boolean {
    if (isGhostOwnerScopeUsable(this.deps.ownerScope, captured)) return true;
    let hasCurrentWorker = false;
    for (const [key, entry] of [...this.workers]) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) !== ghostId) continue;
      if (isGhostOwnerScopeUsable(this.deps.ownerScope, entry.ownerScopeSnapshot)) {
        hasCurrentWorker = true;
        continue;
      }
      this.stopWorker(key, entry);
    }
    if (!hasCurrentWorker) {
      for (const { id, scope } of this.startControllers.values()) {
        if (id === ghostId && isGhostOwnerScopeUsable(this.deps.ownerScope, scope)) {
          hasCurrentWorker = true;
          break;
        }
      }
    }
    if (!hasCurrentWorker) this.deps.ownerScope?.onInvalidated?.(ghostId);
    return false;
  }

  private assertOwnerScopeUsable(ghostId: string, captured: unknown): void {
    if (this.ownerScopeUsable(ghostId, captured)) return;
    throw new WorkerStartError(
      'Plugin owner boundary changed before Node dispatch',
      false,
      true,
      true,
    );
  }

  private handleExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    error: Error | null,
  ): void {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const key = GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel);
    if (this.workers.get(key) !== entry) {
      if (!error && entry.hardKillTimer) {
        this.clearTimer(entry.hardKillTimer);
        entry.hardKillTimer = null;
      }
      if (!error) this.debugProcessExit(entry, code, signal, Date.now());
      return;
    }
    if (error && !entry.stopping && !entry.hardKillTimer) {
      try {
        entry.child.kill('SIGTERM');
        entry.hardKillTimer = this.setTimer(() => {
          entry.hardKillTimer = null;
          try {
            entry.child.kill('SIGKILL');
          } catch {
          }
        }, PROCESS_STOP_GRACE_MS);
        entry.hardKillTimer.unref?.();
      } catch {
      }
    }
    if (!error && entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    const hadGuestWork = entry.sharedGuestTainted;
    this.workers.delete(key);
    this.clearIdleTimer(entry);
    for (const child of [...entry.children.values()]) this.stopChild(entry, child, true);
    for (const pending of entry.pending.values()) this.clearTimer(pending.timer);
    const gen = (this.exitGen.get(key) ?? 0) + 1;
    this.exitGen.set(key, gen);
    const settle = () => this.settleExit(entry, code, signal, error);
    const timer = this.setTimer(settle, 500);
    timer.unref?.();
    entry.exitDrain = {
      code,
      signal,
      error,
      timer,
      exitedAt: this.now(),
      exitObservedAt: Date.now(),
      gen,
      hadGuestWork,
    };
    entry.child.stderr.once?.('end', settle);
  }

  private settleExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    error: Error | null,
  ): void {
    if (!entry.exitDrain) return;
    const { exitedAt, exitObservedAt, gen, hadGuestWork: exitHadGuestWork } = entry.exitDrain;
    this.clearTimer(entry.exitDrain.timer);
    entry.exitDrain = null;
    const tail = this.redactStderrChunk(entry, entry.stderrDecoder.end());
    if (tail) {
      entry.stderrSegments.push({ text: tail, at: this.now() });
      entry.stderrTotalChars += tail.length;
    }
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const hadGuestWork = exitHadGuestWork || entry.sharedGuestTainted;
    const exitHint = this.exitStderrHint(entry, exitedAt);
    const detail = `${error ? this.redactSecrets(entry, error.message) : `code=${code}, signal=${signal ?? 'none'}`}${
      exitHint ? `:${exitHint}` : ''
    }`;
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('exit', `Node 工作进程已退出(${detail})`));
    }
    entry.pending.clear();
    entry.exposedSecretValues.clear();
    entry.privateSecretValues.clear();
    if (!entry.stopping && !entry.startupPhase) {
      this.deps.log?.warn('ghost node process exited', { ghostId, entry: entry.entryRel, detail });
      const key = GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel);
      const isLatest = this.exitGen.get(key) === gen;
      if (!this.workers.has(key) && !this.stoppedGhosts.has(ghostId) && isLatest) {
        this.sendStatus(entry.ghost, 'crashed', detail, entry.entryRel, hadGuestWork, entry.ownerScopeSnapshot);
      }
    }
    if (!error) this.debugProcessExit(entry, code, signal, exitObservedAt);
  }

  private debugProcessExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    exitObservedAt: number,
  ): void {
    const pid = entry.diagnosticPid;
    debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
      ghostId: entry.ghost.manifest.id,
      entry: entry.entryRel,
      appRunId: entry.appRunId,
      attemptId: entry.attemptId,
      ...(pid !== undefined ? { pid } : {}),
      stage: 'exit',
      code,
      signal,
      ...(entry.stoppingStartedAt !== undefined
        ? { stoppingElapsedMs: exitObservedAt - entry.stoppingStartedAt }
        : {}),
    });
  }

  private exitStderrHint(entry: WorkerEntry, exitedAt: number): string | null {
    if (entry.stopping) return null;
    const recent = entry.stderrSegments
      .filter((seg) => exitedAt - seg.at <= EXIT_STDERR_LOOKBACK_MS)
      .map((seg) => seg.text)
      .join('');
    if (!recent) return null;
    return stderrHint(this.redactSecrets(entry, recent), true);
  }

  private rememberPrivateSecret(entry: WorkerEntry, value: string): void {
    if (entry.privateSecretValues.size >= 256 && !entry.privateSecretValues.has(value))
      throw new Error('NODE_CREDENTIAL_WORKER_RESTART_REQUIRED');
    entry.privateSecretValues.add(value); entry.exposedSecretValues.add(value);
  }

  private redactSecrets(entry: WorkerEntry, text: string): string {
    if (entry.ghost.manifest.node?.inheritEnv === true) return text ? '[REDACTED]' : text;
    if (!entry.exposedSecretValues.size) return text;
    const sorted = [...entry.exposedSecretValues].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (text.includes(secret)) text = text.replaceAll(secret, '[REDACTED]');
    }
    return text;
  }

  private redactStderrChunk(entry: WorkerEntry, chunk: string): string {
    return chunk && (entry.ghost.manifest.node?.inheritEnv === true || entry.exposedSecretValues.size > 0) ? '[REDACTED]' : chunk;
  }

  private scheduleIdleStop(entry: WorkerEntry): void {
    const key = GhostNodeRuntimeBroker.keyOf(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.entryRel);
    if (this.workers.get(key) !== entry) return;
    if (entry.ghost.manifest.node?.lifecycle === 'resident' || entry.pending.size > 0 || entry.hostToolRequests > 0 || entry.networkRequests > 0) return;
    if (entry.children.size > 0) return;
    this.clearIdleTimer(entry);
    const timeoutMs =
      (entry.ghost.manifest.node?.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_MS / 1_000) * 1_000;
    entry.idleTimer = this.setTimer(() => {
      if (this.workers.get(key) === entry) {
        const pid = entry.diagnosticPid;
        this.stopWorker(key, entry);
        debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
          ghostId: entry.ghost.manifest.id,
          entry: entry.entryRel,
          appRunId: entry.appRunId,
          attemptId: entry.attemptId,
          ...(pid !== undefined ? { pid } : {}),
          stage: 'idle-stop',
        });
      }
    }, timeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: WorkerEntry): void {
    if (!entry.idleTimer) return;
    this.clearTimer(entry.idleTimer);
    entry.idleTimer = null;
  }

  private sendStatus(
    ghost: InstalledGhost,
    state: 'starting' | 'running' | 'stopped' | 'crashed',
    message?: string,
    entryRel?: string,
    sharedGuest?: boolean,
    ownerScopeSnapshot?: unknown,
  ): void {
    const ghostId = GhostNodeRuntimeBroker.instanceId(ghost);
    let guestInfo: { isGuest: boolean; ownerScopeSnapshot: unknown } | null = null;
    if (this.deps.sendToGhost) {
      const isGuest =
        sharedGuest === true
        || this.hasPendingSharedGuestRpcFor(ghostId)
        || this.deps.isSharedGuestCall?.(ghostId, undefined) === true;
      if (isGuest) {
        let scope = ownerScopeSnapshot;
        let scopeReady = true;
        if (scope === undefined && this.deps.ownerScope) {
          try {
            scope = this.captureOwnerScope();
          } catch {
            scopeReady = false;
          }
        }
        if (scopeReady) guestInfo = { isGuest: true, ownerScopeSnapshot: scope };
      }
    }
    const isExtraEntry = entryRel !== undefined && entryRel !== ghost.manifest.node?.entry;
    this.dispatchGhostEvent(
      ghostId,
      {
        type: 'event',
        name: 'node-status',
        state,
        ...(message ? { message } : {}),
        ...(isExtraEntry ? { entry: entryRel } : {}),
        ts: this.now(),
      },
      guestInfo,
    );
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private diagnosticNow(): number | undefined {
    try {
      return this.deps.diagnosticNow?.() ?? Date.now();
    } catch {
      return undefined;
    }
  }

  private setTimer(callback: () => void, delayMs: number): NodeJS.Timeout {
    if (this.deps.setTimer) return this.deps.setTimer(callback, delayMs);
    return setTimeout(callback, delayMs) as NodeJS.Timeout;
  }

  private clearTimer(timer: NodeJS.Timeout): void {
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer);
  }
}
