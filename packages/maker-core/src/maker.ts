import { withProjectCheckout } from './agents/shared/project-checkout.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import fs from 'node:fs';
import path from 'node:path';
import { clearTimeout as clearNodeTimeout, setTimeout as setNodeTimeout } from 'node:timers';
import { filterDisabledSkillEntries } from './agents/shared/skill-activation.js';
import type { PluginEngineBriefingSkill } from './agents/acp/briefing.js';
import { formatPluginEngineAgentSkills } from './agents/acp/skill-invocation.js';
import type {
  AcpAttachedNativeSession,
  AcpNativeSessionList,
  AttachNativeSessionInput,
  ListNativeSessionsInput,
} from './agents/acp/native-sessions.js';

import type { AgentKind, EngineKind, UserMessage } from './types/common.js';
import type { Capabilities } from './types/capabilities.js';
import {
  isTerminalAgentErrorEvent,
  type AgentEvent,
  type ForkSdkSessionOptions,
  type ForkSdkSessionResult,
} from './types/events.js';
import type {
  ScanAtResourcesOptions,
  ScanAtResourcesResult,
  AgentBuiltinCommand,
  ListAgentSkillsOptions,
  ListAgentSkillsResult,
  ListRuntimeSkillsOptions,
} from './types/palette.js';
import type {
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from './types/customizations.js';
import type { PiRuntimeCapabilityManifest } from './types/pi-runtime-capabilities.js';
import { piExplicitSkillRuntimePath } from './agents/pi/skill-runtime-provenance.js';
import { fingerprintPiProjectSkillEntrypoint } from './agents/pi/project-resource-assembly.js';
import { Session, generateSessionId, type SessionStartupPreferences } from './session.js';
import { withFastModePolicy } from './agents/shared/fast-mode-policy.js';
import { NotSupportedError } from './types/capabilities.js';
import {
  AgentNotAuthenticatedError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  LOCAL_AGENT_CLIENT,
  isolatedBotProfile,
} from './agents/base-agent.js';
import type {
  AgentSessionHandle,
  AgentSessionTeardownOptions,
  AgentSessionTeardownReason,
  BaseAgent,
  BotRuntimeProfile,
  StartSessionOptions,
  OneShotOptions,
  RefreshLocalModelsOptions,
} from './agents/base-agent.js';
import type { MemoryStatus, MemorySetResult, MemoryResetResult } from './types/memory.js';
import type { ConsumeAccountRateLimitResetCreditParams } from './types/account-rate-limits.js';
import type { NativeSessionOwner, SessionStorage, SessionMeta } from './interfaces/session-storage.js';
import type { Logger } from './interfaces/logger.js';
import type { AuthAdapterOptions, AuthLoginOptions } from './interfaces/auth-adapter.js';
import type { MakerMemoryManager } from './memory/manager.js';

export interface SessionBeforeStartContext {
  agentKind: EngineKind;
  workingDir: string;
  remoteHostId?: string;
}

export function consumesStartupUserPrompt(kind: EngineKind): boolean {
  switch (kind) {
    case 'claude-code':
    case 'codex':
    case 'pi':
      return true;
    case 'acp':
      return false;
    default: {
      const exhaustive: never = kind;
      void exhaustive;
      return true;
    }
  }
}

export interface StartupUserPromptConsumerShape {
  agentKind: EngineKind;
  consumesStartupUserPrompt?: false;
  remoteHostId?: string | null;
  agentDeviceId?: string;
  reviewMode?: true;
  botRuntimeProfile?: BotRuntimeProfile;
  isolatedBot?: boolean;
}

export function startReadsLocalStartupUserPrompt(shape: StartupUserPromptConsumerShape): boolean {
  return consumesStartupUserPrompt(shape.agentKind) && !startupShapeExcludedFromLocalUserPrompt(shape);
}

export function startupShapeExcludedFromLocalUserPrompt(
  shape: Pick<StartupUserPromptConsumerShape, 'remoteHostId' | 'agentDeviceId' | 'reviewMode' | 'botRuntimeProfile' | 'isolatedBot' | 'consumesStartupUserPrompt'>,
): boolean {
  return shape.consumesStartupUserPrompt === false
    || Boolean(shape.remoteHostId)
    || Boolean(shape.agentDeviceId)
    || shape.reviewMode === true
    || shape.isolatedBot === true
    || isolatedBotProfile(shape.botRuntimeProfile) !== undefined;
}

export function resumeReadsLocalCodexHistoryMarker(
  shape: Pick<StartupUserPromptConsumerShape, 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'reviewMode' | 'botRuntimeProfile' | 'isolatedBot'>,
): boolean {
  return shape.agentKind === 'codex'
    && !startupShapeExcludedFromLocalUserPrompt(shape);
}

export interface SessionStartFailureContext {
  sessionId: string;
  options: CreateSessionOptions;
  stage: 'prepare' | 'agent-start' | 'storage';
  error: unknown;
  runtimeMayBeAlive?: boolean;
}

export interface SessionLifecycleHooks {
  beforeTurn?: (session: Session, signal?: AbortSignal, start?: Readonly<CreateSessionOptions>) => Promise<void>;
  assertUserInputSupported?: (session: Session, message: UserMessage) => void;
  prepareStartOptions?: (sessionId: string, options: CreateSessionOptions) => void | Promise<void>;
  assertStartCurrent?: (sessionId: string, options: CreateSessionOptions) => void;
  onBeforeStart?: (context: SessionBeforeStartContext) => void | Promise<void>;
  onStartSucceeded?: (sessionId: string, options: CreateSessionOptions) => void | Promise<void>;
  beforeSessionPublish?: (session: Session, options: CreateSessionOptions) => Promise<void>;
  onStartFailed?: (context: SessionStartFailureContext) => void | Promise<void>;
  onStartCleanupSucceeded?: (sessionId: string, options: CreateSessionOptions) => void | Promise<void>;
  isTransientCloseRequest?: (sessionId: string) => boolean;
  onClose?: (
    sessionId: string,
    options: CreateSessionOptions,
    close: MakerSessionCloseFacts,
  ) => void | Promise<void>;
  getCodexHistoryHasProductPrompt?: (sessionId: string) => boolean | undefined | Promise<boolean | undefined>;
  onCodexProductPromptDelivery?: (args: {
    sessionId: string;
    threadId: string;
    historyHasProductPrompt: boolean;
  }) => void | Promise<void>;
}

export interface MakerDeps {
  createOneShotUsageRecorder?: (agentKind: AgentKind, opts?: OneShotOptions) => {
    onUsage: NonNullable<OneShotOptions['onUsage']>;
    close(): void;
  };

  agents: Partial<Record<EngineKind, BaseAgent>>;
  startDeviceAgentSession?: (input: {
    agentKind: EngineKind;
    deviceId: string;
    options: StartSessionOptions;
  }) => Promise<AgentSessionHandle>;
  listFallbackPluginEngineSkills?: (ctx: { workingDir?: string }) => Promise<readonly PluginEngineBriefingSkill[]>;
  storage: SessionStorage;
  logger: Logger;
  lifecycleHooks?: SessionLifecycleHooks;
  makerMemory?: MakerMemoryManager;
  toolLoopReviewer?: import('./agents/shared/tool-loop-review.js').ToolLoopReviewer;
  startupPromptRevision?: () => string | null | undefined;
  whenColdCodexMarkerSweepSettled?: () => Promise<void>;
}

export class SessionCreationCleanupPendingError extends Error {
  readonly code = 'SESSION_CLEANUP_PENDING';
  constructor(options?: ErrorOptions) {
    super('Previous session startup cleanup is still pending; retry the task.', options);
    this.name = 'SessionCreationCleanupPendingError';
  }
}

interface SessionCreationObserver {
  assertStartCurrent(): void;
  onMetadataCreated?(session: Session): void;
  onCreated?(session: Session): void;
}

export interface CreateSessionOptions extends StartSessionOptions {
  creationSource?: 'scheduler';
  preserveStartupStoppedError?: boolean;
  hostStartupPreferences?: SessionStartupPreferences;
  agentKind: EngineKind;
  title?: string;
  parentSessionId?: string;
  agentDeviceId?: string;
  hiddenAt?: number | null;
  id?: string;
}

export type MakerSessionCloseReason =
  | 'requested'
  | 'agent-switch'
  | 'runtime-refresh'
  | 'unexpected';

export interface MakerSessionCloseFacts {
  reason: MakerSessionCloseReason;
  transient: boolean;
}

type SessionCloseRequest = Exclude<MakerSessionCloseReason, 'unexpected'> | 'orca-archive';

export type MakerEvent =
  | { type: 'session:created'; session: Session }
  | {
      type: 'session:closed';
      sessionId: string;
      session: Session;
      reason: MakerSessionCloseReason;
    };

export type MakerEventListener = (event: MakerEvent) => void;

function codexThreadOwnerKey(opts: { remoteHostId?: string; agentDeviceId?: string }): string | undefined {
  return opts.remoteHostId ?? (opts.agentDeviceId ? `device:${opts.agentDeviceId}` : undefined);
}

function captureProjectQueryFullAccess(session: Session, isCurrentOwner: () => boolean): (() => boolean) | undefined {
  const origin = session.getCurrentTurnOrigin();
  if (origin && (origin.kind !== 'user' || origin.surface === 'im')) return;
  const permission = session.stablePermissionModeState;
  const plan = session.stablePlanModeState;
  const turn = session.getTurnGeneration();
  if (permission?.mode !== 'bypassPermissions' || !plan || plan.enabled || turn === 0) return;
  const current = () => {
    const currentPlan = session.stablePlanModeState;
    return session.getTurnGeneration() === turn && session.getObservedCurrentTurnTerminal().kind === 'none'
      && session.stablePermissionModeState?.generation === permission.generation
      && currentPlan?.generation === plan.generation && !currentPlan.enabled && isCurrentOwner();
  };
  return current() ? current : undefined;
}

function capabilitiesForSession(
  agentKind: EngineKind,
  base: Capabilities,
  remoteHostId?: string | null,
  agentDeviceId?: string | null,
): Capabilities {
  if (agentDeviceId) {
    return base;
  }
  if (agentKind !== 'codex' || !remoteHostId) return base;
  return {
    ...base,
    rewind: {
      supported: false,
      reason: 'platform-limited',
      message: '远端 Codex 会话暂不支持对话 rewind',
    },
  };
}

function applicationHandleCapabilities(handle: AgentSessionHandle): Capabilities {
  const no = { supported: false, reason: 'not-implemented' } as const;
  const yes = { supported: true } as const;
  return {
    switchModel: no, availableModels: [], hasFastMode: false,
    effort: handle.setEffort ? yes : no, effortLevels: [], reasoningDisplay: [],
    permissionModes: [], setPermissionModeMidSession: no,
    multimodal: { text: yes, image: yes, file: no },
    fork: no, rewind: no, abort: yes, sameTurnSteer: yes,
    memory: { supported: no }, extraDirs: no,
  };
}

function canonicalPiRuntimePath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

const PI_PROJECT_SKILL_PALETTE_FINGERPRINT_TIMEOUT_MS = 1_000;
const PI_PROJECT_SKILL_PALETTE_FINGERPRINT_ENTRY_BUDGET = 2_048;

async function fingerprintPiProjectSkillForPalette(
  sourcePath: string,
  canonicalRepoRoot: string,
  budget: { remainingEntries: number; deadlineAtMs: number },
): ReturnType<typeof fingerprintPiProjectSkillEntrypoint> {
  const remainingMs = budget.deadlineAtMs - Date.now();
  if (remainingMs <= 0) return null;
  let timeout: number | NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fingerprintPiProjectSkillEntrypoint(sourcePath, canonicalRepoRoot, { budget }),
      new Promise<null>((resolve) => {
        timeout = setNodeTimeout(() => resolve(null), remainingMs);
      }),
    ]);
  } finally {
    if (timeout) clearNodeTimeout(timeout);
  }
}

async function mergePiRuntimeSkillStatuses(
  result: ListAgentSkillsResult,
  manifest: PiRuntimeCapabilityManifest | undefined,
): Promise<ListAgentSkillsResult> {
  const currentManagedSkills = result.skills.filter((skill) => skill.runtimeStatus === 'approved');
  const nonManagedSkills = result.skills.filter((skill) => skill.runtimeStatus !== 'approved');
  const managedSnapshot = manifest?.managedPackageSkills;
  const managedSkills = managedSnapshot
    ? managedSnapshot.map((skill) => ({
        kind: 'agent-skill' as const,
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        source: 'skill' as const,
        path: skill.sourcePath,
        origin: 'package' as const,
        scope: 'user' as const,
        enabled: true,
        runtimeStatus: skill.runtimeCommandName ? 'loaded' as const : 'unknown' as const,
        ...(skill.runtimeCommandName ? { runtimeCommandName: skill.runtimeCommandName } : {}),
      }))
    : currentManagedSkills.map((skill) => ({
        ...skill,
        runtimeStatus: 'unknown' as const,
        runtimeCommandName: undefined,
      }));
  const sessionResult: ListAgentSkillsResult = {
    ...result,
    skills: [...nonManagedSkills, ...managedSkills],
  };
  if (manifest?.status !== 'loaded') return sessionResult;
  const listedNames = new Set(sessionResult.skills.map((skill) => skill.name));
  for (const command of manifest.commands) {
    const { path: sourcePath, origin, scope } = command.sourceInfo;
    if (command.source !== 'skill' || origin !== 'package' || scope !== 'user'
      || !sourcePath || !command.name.startsWith('skill:')) continue;
    const name = command.name.slice('skill:'.length);
    if (!name || listedNames.has(name)) continue;
    listedNames.add(name);
    sessionResult.skills.push({
      kind: 'agent-skill', name, description: command.description, source: 'skill',
      path: sourcePath, scope: 'user', origin: 'package', enabled: true,
      runtimeStatus: 'loaded', runtimeCommandName: command.name,
    });
  }
  const loadedExplicitSkills = new Map<string, string>();
  const loadedLegacyProjectSkills = new Map<string, string>();
  const changedProjectSkills = new Map<string, string>();
  const fingerprintBudget = {
    remainingEntries: PI_PROJECT_SKILL_PALETTE_FINGERPRINT_ENTRY_BUDGET,
    deadlineAtMs: Date.now() + PI_PROJECT_SKILL_PALETTE_FINGERPRINT_TIMEOUT_MS,
  };
  for (const skill of manifest.projectResources?.loadedSkills ?? []) {
    const canonicalSourcePath = canonicalPiRuntimePath(skill.sourcePath);
    if (!skill.snapshotDigest || !skill.sourceFingerprint || !skill.canonicalRepoRoot) {
      changedProjectSkills.set(canonicalSourcePath, skill.sourcePath);
      continue;
    }
    const currentFingerprint = await fingerprintPiProjectSkillForPalette(
      skill.sourcePath,
      skill.canonicalRepoRoot,
      fingerprintBudget,
    );
    if (
      currentFingerprint?.contentDigest !== skill.snapshotDigest
      || currentFingerprint.sourceStateDigest !== skill.sourceFingerprint
    ) {
      changedProjectSkills.set(canonicalSourcePath, skill.sourcePath);
      continue;
    }
    loadedExplicitSkills.set(canonicalSourcePath, skill.commandName);
  }
  for (const command of manifest.commands) {
    const baseDir = command.sourceInfo.baseDir;
    if (command.source !== 'skill' || !command.name.startsWith('skill:')) continue;
    const skillName = command.name.slice('skill:'.length);
    const explicitPath = piExplicitSkillRuntimePath(command);
    if (explicitPath) {
      loadedExplicitSkills.set(canonicalPiRuntimePath(explicitPath), command.name);
      if (typeof command.sourceInfo.path === 'string') {
        loadedExplicitSkills.set(canonicalPiRuntimePath(command.sourceInfo.path), command.name);
      }
      continue;
    }
    if (command.sourceInfo.scope === 'project' && typeof baseDir === 'string') {
      loadedLegacyProjectSkills.set(
        [skillName, canonicalPiRuntimePath(baseDir)].join('\0'),
        command.name,
      );
    }
  }
  if (
    loadedExplicitSkills.size === 0
    && loadedLegacyProjectSkills.size === 0
    && changedProjectSkills.size === 0
  ) return sessionResult;
  const changedSkillErrors = [...changedProjectSkills.values()].map((skillPath) => ({
    path: skillPath,
    message: 'Project skill changed after this Pi session started; restart the session to load the current version.',
  }));
  return {
    ...sessionResult,
    skills: sessionResult.skills.map((skill) => {
      let runtimeCommandName: string | undefined;
      if (skill.scope === 'repo' && skill.path) {
        const canonicalSkillPath = canonicalPiRuntimePath(skill.path);
        if (!changedProjectSkills.has(canonicalSkillPath)) {
          runtimeCommandName = loadedExplicitSkills.get(canonicalSkillPath)
            ?? loadedExplicitSkills.get(canonicalPiRuntimePath(path.dirname(skill.path)))
            ?? [skill.path, path.dirname(skill.path), path.dirname(path.dirname(skill.path))]
              .map(canonicalPiRuntimePath)
              .map((skillPath) => loadedLegacyProjectSkills.get([skill.name, skillPath].join('\0')))
              .find((commandName) => commandName !== undefined);
        }
      }
      return runtimeCommandName
        ? { ...skill, runtimeStatus: 'loaded' as const, runtimeCommandName }
        : skill;
    }),
    ...(changedSkillErrors.length > 0
      ? { errors: [...(sessionResult.errors ?? []), ...changedSkillErrors] }
      : {}),
  };
}

function isClaimableCodexThreadId(id: string | undefined): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    !id.startsWith('<') &&
    /^[0-9a-fA-F-]+$/.test(id)
  );
}

function codexThreadClaimKey(remoteHostId: string | undefined, threadId: string): string {
  return JSON.stringify([remoteHostId ?? null, threadId]);
}

interface CodexThreadClaimOwner {
  token: symbol;
  sessionId: string;
  sessionInstanceId: string;
}

interface CodexThreadClaimLease {
  moveTo(threadId: string): void;
  release(): void;
}

export interface MakerShutdownReport {
  sessionFailures: Array<{ sessionId: string; agentKind: EngineKind; error: unknown }>;
}

export interface McpHotMountSummary {
  generation: number;
  syncedSessionIds: string[];
  unchangedSessionIds: string[];
  recycledSessionIds: string[];
  deferredSessionIds: string[];
  skippedSessionIds: string[];
}

interface FailedHandleCleanup {
  handle: Pick<AgentSessionHandle, 'close'>;
  promise: Promise<void> | null;
  onCleaned?: () => void;
}

interface DeferredSdkSessionCommit {
  pending?: string;
}

const UNFINISHED_TURN_REASONS = new Set([
  'remote_agent_closed',
  'remote_agent_lost',
  'sdk_stream_crashed',
  'bridge_sdk_stream_crashed',
  'resume_session_not_found',
  'resume_session_recovery_failed',
]);

function isUnfinishedRemoteTurnEvent(evt: AgentEvent): boolean {
  const data = evt.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const { reason, message } = data as { reason?: unknown; message?: unknown };
  if (typeof reason === 'string' && UNFINISHED_TURN_REASONS.has(reason)) return true;
  return typeof message === 'string'
    && /\[REMOTE_AGENT_(EXPIRED|DEVICE_UNREACHABLE|NOT_FOUND|UNAVAILABLE)\]/.test(message);
}

export class Maker {
  protected readonly agents: Partial<Record<EngineKind, BaseAgent>>;
  protected readonly storage: SessionStorage;
  protected readonly logger: Logger;
  protected readonly lifecycleHooks: SessionLifecycleHooks;
  protected readonly activeSessions = new Map<string, Session>();
  private readonly isolatedBotSessionIds = new Set<string>();
  private readonly voidedCodexHistoryMarkers = new Set<string>();
  protected readonly listeners = new Set<MakerEventListener>();
  private readonly inFlightSessionCreations = new Map<
    string,
    { promise: Promise<Session>; signal?: AbortSignal }
  >();
  private readonly pendingSessionCreations = new Set<Promise<Session>>();
  private readonly localAgentSessions = new Set<Session>();
  private readonly remoteLocalAgentSessions = new WeakSet<Session>();
  private readonly hostedAgentSessions = new Set<{ kind: EngineKind; close: () => Promise<void> }>();
  private readonly pendingLocalEngineCreations = new Set<{ kind: EngineKind; promise: Promise<unknown> }>();
  private shutdownStarted = false;
  private localPiPackageRuntimeGeneration = 0;
  onStaleStartupPromptRetired?: (session: Session) => void | Promise<void>;
  private mcpHotMountGeneration = 0;
  private readonly failedHandleCleanups = new Map<string, FailedHandleCleanup>();
  private readonly activeCodexThreadClaims = new Map<string, CodexThreadClaimOwner>();
  private readonly sdkSessionPersistenceTails = new Map<string, Promise<void>>();
  private readonly invalidSdkSessionIds = new Map<string, Set<string>>();
  private readonly closeFacts = new WeakMap<Session, MakerSessionCloseFacts>();
  private readonly pendingLifecycleCloses = new Set<Promise<void>>();
  public readonly makerMemory: MakerMemoryManager | undefined;
  private readonly toolLoopReviewer: import('./agents/shared/tool-loop-review.js').ToolLoopReviewer | undefined;
  private readonly startDeviceAgentSession: MakerDeps['startDeviceAgentSession'];
  private readonly listFallbackPluginEngineSkills: MakerDeps['listFallbackPluginEngineSkills'];
  private readonly createOneShotUsageRecorder: MakerDeps['createOneShotUsageRecorder'];
  private readonly startupPromptRevision: MakerDeps['startupPromptRevision'];
  private readonly whenColdCodexMarkerSweepSettled: MakerDeps['whenColdCodexMarkerSweepSettled'];

  private async notifyStartFailedAfterColdMarkerBarrier(
    notifyStartFailed: (stage: 'prepare', error: unknown) => Promise<void>,
    sessionId: string,
  ): Promise<void> {
    try {
      await this.whenColdCodexMarkerSweepSettled?.();
    } catch (error) {
      await notifyStartFailed('prepare', error);
      throw error;
    }
  }

  constructor(deps: MakerDeps) {
    this.agents = deps.agents;
    this.createOneShotUsageRecorder = deps.createOneShotUsageRecorder;
    this.storage = deps.storage;
    this.startDeviceAgentSession = deps.startDeviceAgentSession;
    this.listFallbackPluginEngineSkills = deps.listFallbackPluginEngineSkills;
    this.toolLoopReviewer = deps.toolLoopReviewer;
    this.startupPromptRevision = deps.startupPromptRevision;
    this.whenColdCodexMarkerSweepSettled = deps.whenColdCodexMarkerSweepSettled;
    this.logger = deps.logger;
    this.lifecycleHooks = deps.lifecycleHooks ?? {};
    this.makerMemory = deps.makerMemory;
    this.logger.info('Maker initialized', {
      agents: Object.keys(this.agents),
      hasOnBeforeStartHook: !!this.lifecycleHooks.onBeforeStart,
      hasOnCloseHook: !!this.lifecycleHooks.onClose,
      makerMemory: !!this.makerMemory,
    });
  }

  private claimCodexThread(params: {
    sessionId: string;
    sessionInstanceId: string;
    remoteHostId?: string;
    threadId: string;
  }): CodexThreadClaimLease {
    const owner: CodexThreadClaimOwner = {
      token: Symbol('codex-thread-claim'),
      sessionId: params.sessionId,
      sessionInstanceId: params.sessionInstanceId,
    };
    let currentKey: string | null = null;
    let released = false;

    const moveTo = (threadId: string): void => {
      if (released) throw new Error('Codex thread claim was already released');
      const nextKey = codexThreadClaimKey(params.remoteHostId, threadId);
      if (nextKey === currentKey) return;
      const existing = this.activeCodexThreadClaims.get(nextKey);
      if (existing && existing.token !== owner.token) {
        throw new Error(
          `Codex thread ${threadId} is already active in another Cindy task. Close that task and try again.`,
        );
      }
      this.activeCodexThreadClaims.set(nextKey, owner);
      const previousKey = currentKey;
      currentKey = nextKey;
      if (
        previousKey &&
        previousKey !== nextKey &&
        this.activeCodexThreadClaims.get(previousKey)?.token === owner.token
      ) {
        this.activeCodexThreadClaims.delete(previousKey);
      }
    };

    moveTo(params.threadId);
    return {
      moveTo,
      release: () => {
        if (released) return;
        released = true;
        if (
          currentKey &&
          this.activeCodexThreadClaims.get(currentKey)?.token === owner.token
        ) {
          this.activeCodexThreadClaims.delete(currentKey);
        }
        currentKey = null;
      },
    };
  }

  private async retryFailedHandleCleanup(
    sessionId: string,
    expectedEntry?: FailedHandleCleanup,
  ): Promise<void> {
    const entry = this.failedHandleCleanups.get(sessionId);
    if (!entry || (expectedEntry && entry !== expectedEntry)) return;
    const cleanup = entry.promise ?? entry.handle.close({ reason: 'navigation' });
    entry.promise = cleanup;
    try {
      await cleanup;
    } catch (error) {
      if (this.failedHandleCleanups.get(sessionId) === entry && entry.promise === cleanup) {
        entry.promise = null;
      }
      throw error;
    }
    if (this.failedHandleCleanups.get(sessionId) === entry) {
      this.failedHandleCleanups.delete(sessionId);
      entry.onCleaned?.();
    }
  }

  async createSession(opts: CreateSessionOptions, signal?: AbortSignal, observer?: SessionCreationObserver): Promise<Session> {
    signal?.throwIfAborted();
    if (this.shutdownStarted) {
      throw new Error('Maker is shutting down; refusing to create a new session');
    }
    const creation = this.createSessionWhileRunning(opts, signal, observer);
    const isLocal = !opts.remoteHostId && !opts.agentDeviceId && !opts[LOCAL_AGENT_CLIENT]?.agentDeviceId;
    const pendingLocal = isLocal ? { kind: opts.agentKind, promise: creation } : null;
    this.pendingSessionCreations.add(creation);
    if (pendingLocal) this.pendingLocalEngineCreations.add(pendingLocal);
    try {
      return await creation;
    } finally {
      this.pendingSessionCreations.delete(creation);
      if (pendingLocal) this.pendingLocalEngineCreations.delete(pendingLocal);
    }
  }

  private waitForSessionCleanup(cleanup: Promise<unknown>, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (failed: boolean, error?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        if (failed) reject(error); else resolve();
      };
      const timeout = setTimeout(() => finish(true, new SessionCreationCleanupPendingError()), 1000);
      const abort = () => finish(true, signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      void cleanup.then(() => finish(false), error => finish(true,
        new SessionCreationCleanupPendingError({ cause: error })));
    });
  }

  private async createSessionWhileRunning(opts: CreateSessionOptions, signal?: AbortSignal, observer?: SessionCreationObserver): Promise<Session> {
    signal?.throwIfAborted();
    if (!opts.id) {
      return this.createSessionOnce(opts, signal, observer);
    }

    if (this.failedHandleCleanups.has(opts.id)) {
      await this.waitForSessionCleanup(this.retryFailedHandleCleanup(opts.id), signal);
      signal?.throwIfAborted();
    }

    const cancelled = this.inFlightSessionCreations.get(opts.id);
    if (cancelled?.signal?.aborted) {
      await this.waitForSessionCleanup(cancelled.promise.then(() => undefined, () => undefined), signal);
      return this.createSessionWhileRunning(opts, signal, observer);
    }

    const existing = this.activeSessions.get(opts.id);
    if (existing?.hasStartedClosing()) {
      await this.waitForSessionCleanup(existing.close(), signal);
      return this.createSessionWhileRunning(opts, signal, observer);
    }
    if (existing?.getStatus() === 'error') {
      try {
        await existing.close();
      } catch (error) {
        throw error instanceof SessionCreationCleanupPendingError
          ? error : new SessionCreationCleanupPendingError({ cause: error });
      }
      signal?.throwIfAborted();
    }
    const reusable = this.activeSessions.get(opts.id);
    if (reusable) return reusable;

    const inFlight = this.inFlightSessionCreations.get(opts.id);
    if (inFlight) return inFlight.promise;

    const creation = { promise: this.createSessionOnce(opts, signal, observer), signal };
    this.inFlightSessionCreations.set(opts.id, creation);
    try {
      return await creation.promise;
    } finally {
      if (this.inFlightSessionCreations.get(opts.id) === creation) {
        this.inFlightSessionCreations.delete(opts.id);
      }
    }
  }

  private async createSessionOnce(opts: CreateSessionOptions, signal?: AbortSignal, observer?: SessionCreationObserver): Promise<Session> {
    signal?.throwIfAborted();
    const agent = opts.agentDeviceId && (this.startDeviceAgentSession || opts[LOCAL_AGENT_CLIENT] || opts.agentKind === 'acp')
      ? this.agents[opts.agentKind] : this.requireAgent(opts.agentKind);
    const id = opts.id ?? generateSessionId();
    const localPiPackageGeneration = (
      opts.agentKind === 'pi' && !opts.remoteHostId && !opts.agentDeviceId && !opts.reviewMode
    ) ? this.localPiPackageRuntimeGeneration : null;
    const staleLocalStartupCause = (): 'pi-package' | null => {
      if (
        localPiPackageGeneration !== null
        && localPiPackageGeneration !== this.localPiPackageRuntimeGeneration
      ) return 'pi-package';
      return null;
    };

    this.logger.debug('createSession ↓', {
      localSessionId: id,
      providedId: !!opts.id,
      agentKind: opts.agentKind,
      workingDir: opts.workingDir,
      model: opts.model,
      title: opts.title,
      effort: opts.effort,
      fastMode: opts.fastMode ?? 'default',
      permissionMode: opts.permissionMode,
      displayReasoning: opts.displayReasoning,
      resumeSessionId: opts.resumeSessionId,
      vendorOptionKeys: opts.vendorOptions ? Object.keys(opts.vendorOptions) : undefined,
    });

    const startedAt = Date.now();
    const { preserveStartupStoppedError, creationSource, ...startOpts }: CreateSessionOptions = { ...opts };
    const notifyStartFailed = async (
      stage: SessionStartFailureContext['stage'],
      error: unknown,
      runtimeMayBeAlive = false,
    ): Promise<void> => {
      if (!this.lifecycleHooks.onStartFailed) return;
      try {
        await this.lifecycleHooks.onStartFailed({
          sessionId: id,
          options: startOpts,
          stage,
          error,
          runtimeMayBeAlive,
        });
      } catch (hookError) {
        this.logger.warn('lifecycleHooks.onStartFailed threw; preserving original startup error', {
          sessionId: id,
          stage,
          error: String(hookError),
        });
      }
    };
    let startCleanupNotification: Promise<void> | undefined;
    const notifyStartCleanupSucceeded = (): Promise<void> => {
      if (startCleanupNotification) return startCleanupNotification;
      const cleanup = Promise.resolve()
        .then(() => this.lifecycleHooks.onStartCleanupSucceeded?.(id, startOpts))
        .catch((error) => this.logger.warn('lifecycleHooks.onStartCleanupSucceeded threw', {
          sessionId: id, error: String(error),
        }));
      this.pendingLifecycleCloses.add(cleanup);
      startCleanupNotification = cleanup;
      void cleanup.then(() => {
        this.pendingLifecycleCloses.delete(cleanup);
      });
      return cleanup;
    };
    if (this.lifecycleHooks.prepareStartOptions) {
      try {
        await this.lifecycleHooks.prepareStartOptions(id, startOpts);
        signal?.throwIfAborted();
      } catch (error) {
        await notifyStartFailed('prepare', error);
        throw error;
      }
    }
    const beforeTurn = this.lifecycleHooks.beforeTurn;
    const runBeforeStartHook = async (workingDir: string, remoteHostId: string | undefined, signal?: AbortSignal) => {
      if (!this.lifecycleHooks.onBeforeStart) return;
      try {
        await this.lifecycleHooks.onBeforeStart({
          agentKind: opts.agentKind,
          workingDir,
          ...(remoteHostId ? { remoteHostId } : {}),
        });
      } catch (err) {
        signal?.throwIfAborted();
        this.logger.warn('lifecycleHooks.onBeforeStart threw; continuing session startup', {
          sessionId: id,
          workingDir,
          error: String(err),
        });
      }
    };
    if (this.lifecycleHooks.onBeforeStart && !startOpts.imProjectQuery?.snapshot) {
      await runBeforeStartHook(startOpts.workingDir, opts.remoteHostId);
    }
    const voidedCodexMarkerOverride = opts.agentKind === 'codex' && this.voidedCodexHistoryMarkers.has(id);
    if (voidedCodexMarkerOverride) {
      startOpts.codexHistoryHasProductPrompt = false;
    }
    if (
      opts.resumeSessionId
      && startOpts.codexHistoryHasProductPrompt === undefined
      && this.lifecycleHooks.getCodexHistoryHasProductPrompt
      && resumeReadsLocalCodexHistoryMarker(opts)
    ) {
      await this.notifyStartFailedAfterColdMarkerBarrier(notifyStartFailed, id);
      try {
        startOpts.codexHistoryHasProductPrompt =
          await this.lifecycleHooks.getCodexHistoryHasProductPrompt(id);
      } catch (err) {
        this.logger.warn('failed to read codex prompt history state; resume will fail toward restore', {
          sessionId: id,
          error: String(err),
        });
        startOpts.codexHistoryHasProductPrompt = undefined;
      }
    }
    const localUserPromptRevision = (
      startReadsLocalStartupUserPrompt(startOpts)
      && typeof startOpts.startupUserPromptRevision === 'string'
    ) ? startOpts.startupUserPromptRevision
    : null;
    const sessionInstanceId = generateSessionId();
    let codexThreadClaim: CodexThreadClaimLease | null = null;
    let handle: AgentSessionHandle;
    let registerSessionForCheckout: ((session: Session) => void) | undefined;
    let agentStartAttempted = false;
    const nativeOwner: NativeSessionOwner = {
      agentKind: opts.agentKind, providerId: startOpts.providerId, sdkSessionId: startOpts.resumeSessionId,
    };
    const checkPluginOwner = (row: SessionMeta | null) => {
      if (!row || (row.agentKind !== 'acp' && nativeOwner.agentKind !== 'acp')) return;
      if (row.agentKind !== nativeOwner.agentKind || row.providerId !== nativeOwner.providerId
        || (row.sdkSessionId ?? undefined) !== nativeOwner.sdkSessionId) {
        throw new Error('Plugin session ownership changed during startup');
      }
    };
    const onInvalidResumeSession: StartSessionOptions['onInvalidResumeSession'] =
      startOpts[LOCAL_AGENT_CLIENT]
        ? async () => false
        : opts.agentKind === 'claude-code' || opts.agentKind === 'pi'
          ? (expectedSdkSessionId) => this.invalidateAndClearSdkSessionId(id, expectedSdkSessionId, nativeOwner)
          : undefined;
    try {
      signal?.throwIfAborted();
      if (nativeOwner.agentKind !== 'acp' && nativeOwner.providerId?.startsWith('acp-plugin:')) {
        throw new Error('A plugin provider requires its own engine');
      }
      if (startOpts.imProjectQuery && (!startOpts.readOnlyTools || startOpts.reviewMode || startOpts.botRuntimeProfile ||
        startOpts[LOCAL_AGENT_CLIENT])) {
        throw new AgentStartupStoppedError(new Error('Project queries require an isolated read-only runtime'));
      }
      if (startOpts.readOnlyTools && (startOpts.remoteHostId || startOpts.deviceHosted
        || opts.agentKind === 'acp' || (startOpts.agentDeviceId
          && (!startOpts.imProjectQuery || startOpts.imProjectQuery.snapshot)))) {
        throw new AgentStartupStoppedError(new Error('Read-only project access requires a supported local engine'));
      }
      if (opts.agentKind === 'codex' && isClaimableCodexThreadId(startOpts.resumeSessionId)) {
        codexThreadClaim = this.claimCodexThread({
          sessionId: id,
          sessionInstanceId,
          remoteHostId: codexThreadOwnerKey(startOpts),
          threadId: startOpts.resumeSessionId,
        });
      }
      observer?.assertStartCurrent();
      this.lifecycleHooks.assertStartCurrent?.(id, startOpts);
      agentStartAttempted = true;
      if (startOpts.fastModePolicy && !(startOpts.fastModePolicy.isRequestAllowed?.() ?? startOpts.fastModePolicy.isAllowed())) startOpts.fastMode = false;
      if (opts.agentKind === 'acp') {
        startOpts.userPrompt = startOpts.reviewMode === true || isolatedBotProfile(startOpts.botRuntimeProfile) !== undefined
          ? undefined
          : startOpts.hostStartupPreferences?.userPrompt;
      }
      if (startOpts.agentDeviceId) {
        if (startOpts.remoteHostId) {
          throw new Error('A session cannot run its agent on another computer and on an SSH host at the same time');
        }
        if (!this.startDeviceAgentSession) {
          throw new NotSupportedError('remoteSession', {
            supported: false,
            reason: 'not-implemented',
            message: 'Running the agent on another computer is not available in this host',
          });
        }
        handle = await this.startDeviceAgentSession({
          agentKind: opts.agentKind,
          deviceId: startOpts.agentDeviceId,
          options: {
            ...startOpts,
            sessionId: id,
            sessionInstanceId,
            ...(signal ? { startupSignal: signal } : {}),
            onInvalidResumeSession,
          },
        });
      } else {
        const engine = agent ?? this.requireAgent(opts.agentKind);
        const launch: StartSessionOptions = {
          ...startOpts,
          sessionId: id,
          sessionInstanceId,
          isNewMakerTask: opts.agentKind === 'pi'
            ? async () => !opts.id || (await this.storage.get(id)) === null
            : undefined,
          onInvalidResumeSession,
        };
        const query = startOpts.imProjectQuery;
        let sessionForCheckout: Session | undefined;
        if (query?.snapshot) {
          const snapshot = query.snapshot;
          snapshot.captureFullAccess = (callerId, instanceId) => {
            const session = sessionForCheckout;
            if (!session || session.id !== callerId || session.instanceId !== instanceId) return;
            return captureProjectQueryFullAccess(session, () => this.activeSessions.get(id) === session
              && !query.requested && !snapshot.activated && snapshot.isOwnerTurn?.() === true);
          };
          registerSessionForCheckout = (session) => { sessionForCheckout = session; };
          const startReadOnly = (previous?: AgentSessionHandle, changes?: Partial<StartSessionOptions>) => engine.startSession({
            ...launch,
            ...(previous?.model ? { model: previous.model } : {}),
            ...changes,
            extraDirs: [],
            writableDirs: [],
            ...(previous ? {
              resumeSessionId: previous.id && !previous.id.startsWith('<') ? previous.id : launch.resumeSessionId,
              isNewMakerTask: previous.id && !previous.id.startsWith('<') ? undefined : launch.isNewMakerTask,
            } : {}),
          });
          const initial = await startReadOnly();
          handle = withProjectCheckout(initial, query, async (previous, activationSignal, changes) => {
            await runBeforeStartHook(launch.workingDir, launch.remoteHostId, activationSignal);
            activationSignal.throwIfAborted();
            return engine.startSession({
              ...launch, model: previous.model || launch.model, ...changes, readOnlyTools: undefined, imProjectQuery: undefined,
              restoreWorktreeTools: opts.agentKind === 'pi' ? true : undefined,
              resumeSessionId: previous.id && !previous.id.startsWith('<') ? previous.id : undefined,
              isNewMakerTask: undefined,
            });
          }, beforeTurn
            ? async (continuationSignal) => {
                if (sessionForCheckout) await beforeTurn(sessionForCheckout, continuationSignal, startOpts);
              }
            : undefined, startReadOnly);
        } else {
          handle = await engine.startSession(launch);
        }
      }
      handle = withFastModePolicy(handle, startOpts.fastModePolicy);
    } catch (error) {
      codexThreadClaim?.release();
      const runtimeStopped = error instanceof AgentStartupStoppedError;
      const resourcesReleased = runtimeStopped || error instanceof AgentStartupResourcesReleasedError;
      const authenticationFailed = error instanceof AgentNotAuthenticatedError;
      const startupError = resourcesReleased ? error.cause : error;
      await notifyStartFailed(
        'agent-start',
        startupError,
        agentStartAttempted && !resourcesReleased && !authenticationFailed,
      );
      if (error instanceof AgentStartupCleanupPendingError) {
        if (error.retryCleanup) {
          const retryCleanup = error.retryCleanup;
          this.failedHandleCleanups.set(id, {
            handle: { close: async () => { await retryCleanup(); await notifyStartCleanupSucceeded(); } },
            promise: null,
          });
        }
        void error.whenStopped.then(notifyStartCleanupSucceeded).catch((cleanupError) => {
          this.logger.warn('adapter startup cleanup remains unconfirmed', {
            sessionId: id, error: String(cleanupError),
          });
        });
      }
      throw runtimeStopped && preserveStartupStoppedError ? error : startupError;
    }
    const rejectCancelledStartup = async (error = signal?.reason ?? new Error('Session startup cancelled')): Promise<never> => {
      let cleanupFailed = false;
      try {
        await handle.close({ reason: 'navigation' });
      } catch (closeError) {
        cleanupFailed = true;
        this.failedHandleCleanups.set(id, {
          handle, promise: null,
          onCleaned: () => { codexThreadClaim?.release(); notifyStartCleanupSucceeded(); },
        });
        this.logger.warn('failed to close cancelled startup', { sessionId: id, error: String(closeError) });
      }
      if (!cleanupFailed) codexThreadClaim?.release();
      await notifyStartFailed('agent-start', error, cleanupFailed);
      throw error;
    };
    if (signal?.aborted) return rejectCancelledStartup();
    if (opts.agentKind === 'codex' && isClaimableCodexThreadId(handle.id)) {
      try {
        if (codexThreadClaim) {
          codexThreadClaim.moveTo(handle.id);
        } else {
          codexThreadClaim = this.claimCodexThread({
            sessionId: id,
            sessionInstanceId,
            remoteHostId: codexThreadOwnerKey(startOpts),
            threadId: handle.id,
          });
        }
      } catch (error) {
        let cleanupFailed = false;
        try {
          await handle.close({ reason: 'navigation' });
        } catch (closeError) {
          cleanupFailed = true;
          this.failedHandleCleanups.set(id, {
            handle, promise: null, onCleaned: notifyStartCleanupSucceeded,
          });
          this.logger.warn('failed to close Codex handle after thread claim conflict', {
            sessionId: id,
            error: String(closeError),
          });
        }
        codexThreadClaim?.release();
        await notifyStartFailed('agent-start', error, cleanupFailed);
        throw error;
      }
    }
    this.logger.debug('createSession ↑ agent.startSession returned', {
      localSessionId: id,
      sdkSessionId: handle.id,
      elapsedMs: Date.now() - startedAt,
    });

    const staleCauseAtStart = staleLocalStartupCause();
    if (staleCauseAtStart) {
      let cleanupFailed = false;
      try {
        await handle.close({ reason: 'navigation' });
      } catch (closeError) {
        cleanupFailed = true;
        this.failedHandleCleanups.set(id, {
          handle,
          promise: null,
          onCleaned: notifyStartCleanupSucceeded,
        });
        this.logger.warn('failed to close stale local Pi handle after package mutation', {
          sessionId: id,
          error: String(closeError),
        });
      }
      const error = new Error(
        'Local Pi runtime startup was invalidated by a package change; retry the task.',
      );
      await notifyStartFailed('agent-start', error, cleanupFailed);
      throw error;
    }

    let meta: SessionMeta;
    let existingRowBeforePersistence: SessionMeta | null = null;
    let createdMetadata = false;
    let updatedSdkSessionId = false;
    try {
      existingRowBeforePersistence = opts.id ? await this.storage.get(opts.id) : null;
      signal?.throwIfAborted();
      checkPluginOwner(existingRowBeforePersistence);
      observer?.assertStartCurrent();
      if (existingRowBeforePersistence) {
        if (opts.agentKind !== 'acp') nativeOwner.sdkSessionId = existingRowBeforePersistence.sdkSessionId;
        updatedSdkSessionId = handle.id !== '<pending>'
          && existingRowBeforePersistence.sdkSessionId !== handle.id;
        meta = updatedSdkSessionId
          ? await this.storage.update(id, { sdkSessionId: handle.id }, nativeOwner)
          : existingRowBeforePersistence;
      } else {
        meta = await this.storage.create({
          id,
          agentKind: opts.agentKind,
          workDir: opts.workingDir,
          title: opts.title ?? DEFAULT_DRAFT_SESSION_TITLE,
          model: opts.model,
          providerId: startOpts.providerId,
          workspaceKind: opts.workspaceKind,
          projectDir: opts.projectDir,
          effort: opts.effort,
          permissionMode: opts[LOCAL_AGENT_CLIENT] ? 'ask' : opts.permissionMode,
          fastMode: opts.fastMode,
          ...(typeof opts.planMode === 'boolean' ? { planMode: opts.planMode } : {}),
          ...(creationSource === 'scheduler' ? { creationSource } : {}),
          reviewMode: opts.reviewMode,
          parentSessionId: opts.parentSessionId,
          remoteHostId: opts.remoteHostId,
          ...(opts.agentDeviceId ? { agentDeviceId: opts.agentDeviceId } : {}),
          ...(opts.hiddenAt != null ? { hiddenAt: opts.hiddenAt } : {}),
          sdkSessionId: handle.id !== '<pending>' ? handle.id : undefined,
        });
        createdMetadata = true;
      }
      nativeOwner.sdkSessionId = meta.sdkSessionId;
    } catch (error) {
      let cleanupFailed = false;
      try {
        await handle.close({ reason: 'navigation' });
      } catch (closeError) {
        cleanupFailed = true;
        this.failedHandleCleanups.set(id, {
          handle,
          promise: null,
          onCleaned: () => {
            codexThreadClaim?.release();
            notifyStartCleanupSucceeded();
          },
        });
        this.logger.warn('failed to close agent handle after session storage failure', {
          sessionId: id,
          error: String(closeError),
        });
      }
      if (!cleanupFailed && codexThreadClaim) {
        codexThreadClaim.release();
      }
      await notifyStartFailed('storage', error, cleanupFailed);
      throw error;
    }

    if (signal?.aborted) return rejectCancelledStartup();

    const rollbackUnpublishedMetadata = async (): Promise<void> => {
      const current = await this.storage.get(id);
      if (createdMetadata) {
        if (current?.createdAt === meta.createdAt && current.sdkSessionId === meta.sdkSessionId) {
          await this.storage.delete(id);
        }
        return;
      }
      if (!updatedSdkSessionId || current?.sdkSessionId !== handle.id) return;
      if (existingRowBeforePersistence?.sdkSessionId) {
        await this.storage.update(id, {
          sdkSessionId: existingRowBeforePersistence.sdkSessionId,
        }, nativeOwner);
      } else {
        await this.storage.compareAndClearSdkSessionId(id, handle.id, nativeOwner);
      }
    };
    const rejectStaleLocalPiAfterPersistence = async (
      cause: 'pi-package' | 'user-prompt' = 'pi-package',
    ): Promise<never> => {
      try {
        await rollbackUnpublishedMetadata();
      } catch (error) {
        this.logger.error('failed to roll back stale local Pi task metadata', {
          sessionId: id,
          error: String(error),
        });
      }
      let cleanupFailed = false;
      try {
        await handle.close({ reason: 'navigation' });
      } catch (closeError) {
        cleanupFailed = true;
        this.failedHandleCleanups.set(id, {
          handle,
          promise: null,
          onCleaned: notifyStartCleanupSucceeded,
        });
        this.logger.warn('failed to close stale local Pi handle after package mutation', {
          sessionId: id,
          error: String(closeError),
        });
      }
      const error = new Error(
        'Local Pi runtime startup was invalidated by a package change; retry the task.',
      );
      await notifyStartFailed('storage', error, cleanupFailed);
      throw error;
    };
    const staleCauseAfterPersistence = staleLocalStartupCause();
    if (staleCauseAfterPersistence) {
      return rejectStaleLocalPiAfterPersistence(staleCauseAfterPersistence);
    }

    const delivery = handle.codexProductPromptDelivery;
    if (
      opts.agentKind === 'codex' &&
      delivery &&
      handle.id !== '<pending>' &&
      handle.id !== '<failed>' &&
      this.lifecycleHooks.onCodexProductPromptDelivery
    ) {
      try {
        await this.lifecycleHooks.onCodexProductPromptDelivery({
          sessionId: id,
          threadId: delivery.threadId,
          historyHasProductPrompt: delivery.historyHasProductPrompt,
        });
      } catch (err) {
        this.logger.warn('failed to persist codex prompt delivery state', {
          sessionId: id,
          threadId: delivery.threadId,
          error: String(err),
        });
      }
    }

    if (signal?.aborted) return rejectCancelledStartup();
    if (this.lifecycleHooks.onStartSucceeded) {
      try {
        await this.lifecycleHooks.onStartSucceeded(id, startOpts);
      } catch (err) {
        this.logger.warn('lifecycleHooks.onStartSucceeded threw; continuing session publish', {
          sessionId: id,
          error: String(err),
        });
      }
    }

    const staleCauseBeforePublish = staleLocalStartupCause();
    if (staleCauseBeforePublish) {
      return rejectStaleLocalPiAfterPersistence(staleCauseBeforePublish);
    }
    if (signal?.aborted) return rejectCancelledStartup();
    if (voidedCodexMarkerOverride) this.voidedCodexHistoryMarkers.delete(id);
    let verifyRemoteWorkerOnFirstTurn = startOpts.vendorOptions?.orcaRemoteWorker === true;
    const session = new Session({
      id: meta.id,
      sessionInstanceId,
      agentKind: meta.agentKind,
      workDir: startOpts.workingDir,
      vendorOptions: startOpts.vendorOptions,
      imProjectQuery: startOpts.imProjectQuery,
      projectDir: meta.projectDir,
      workspaceKind: meta.workspaceKind,
      handle,
      hostStartupPreferences: startOpts.hostStartupPreferences,
      beforeTurn: verifyRemoteWorkerOnFirstTurn || beforeTurn ? async (current, turnSignal) => {
        if (verifyRemoteWorkerOnFirstTurn && this.lifecycleHooks.beforeSessionPublish) {
          if (current.isRemoteOrcaWorker()) await this.lifecycleHooks.beforeSessionPublish(current, startOpts);
          verifyRemoteWorkerOnFirstTurn = false;
        }
        await beforeTurn?.(current, turnSignal, startOpts);
      } : undefined,
      onMcpRequiresRecycle: (targetSession) => {
        if (!targetSession.canResumeAfterClose()) return;
        void this.closeSessionIfCurrent(targetSession, 'runtime-refresh', { afterCurrentTurn: true }).catch((error) => {
          this.logger.warn('MCP hot-mount recycle close failed', {
            sessionId: targetSession.id,
            error: String(error),
          });
        });
      },
      assertUserInputSupported: this.lifecycleHooks.assertUserInputSupported,
      capabilities: capabilitiesForSession(
        meta.agentKind,
        handle.negotiatedCapabilities ?? agent?.capabilities ?? applicationHandleCapabilities(handle),
        meta.remoteHostId,
        startOpts.agentDeviceId || null,
      ),
      logger: this.logger,
      permissionMode: startOpts.permissionMode,
      resumedFromNativeSession: Boolean(startOpts.resumeSessionId),
      remoteHostId: meta.remoteHostId ?? null,
      agentDeviceId: startOpts.agentDeviceId || null,
      toolLoopReviewer: this.toolLoopReviewer,
      isHostShuttingDown: () => this.shutdownStarted,
      startupUserPromptRevision: localUserPromptRevision,
    });
    if (startOpts.vendorOptions?.orcaRemoteWorker === true && this.lifecycleHooks.beforeSessionPublish) {
      try {
        await this.lifecycleHooks.beforeSessionPublish(session, startOpts);
        signal?.throwIfAborted();
        observer?.assertStartCurrent();
      } catch (error) {
        try {
          await rollbackUnpublishedMetadata();
        } catch (rollbackError) {
          this.logger.error('failed to roll back unpublished task metadata', { sessionId: id, error: String(rollbackError) });
        }
        return rejectCancelledStartup(error);
      }
    }
    registerSessionForCheckout?.(session);

    const deferredSdkSessionCommit: DeferredSdkSessionCommit | undefined =
      opts.agentKind === 'claude-code' && startOpts.agentDeviceId ? {} : undefined;

    session.onEvent((evt) => {
      if (evt.type === 'session_id' && typeof evt.data === 'string' && evt.data) {
        if (opts.agentKind === 'codex' && isClaimableCodexThreadId(evt.data)) {
          try {
            if (codexThreadClaim) {
              codexThreadClaim.moveTo(evt.data);
            } else {
              codexThreadClaim = this.claimCodexThread({
                sessionId: id,
                sessionInstanceId,
                remoteHostId: codexThreadOwnerKey(startOpts),
                threadId: evt.data,
              });
            }
          } catch (error) {
            this.logger.error('Codex thread claim move failed; closing conflicting session', {
              sessionId: id,
              sdkSessionId: evt.data,
              error: String(error),
            });
            void session.close();
            return;
          }
        }
        void this.persistSdkSessionId(meta.id, evt.data, nativeOwner, deferredSdkSessionCommit).catch((e) => {
          this.logger.warn('failed to persist sdkSessionId', { error: String(e) });
        });
        return;
      }
      if (!deferredSdkSessionCommit) return;
      if (evt.type === 'done' && !isUnfinishedRemoteTurnEvent(evt)) {
        void this.commitDeferredSdkSessionId(meta.id, deferredSdkSessionCommit, nativeOwner).catch((e) => {
          this.logger.warn('failed to commit deferred sdkSessionId', { error: String(e) });
        });
      } else if (evt.type === 'done' || (isTerminalAgentErrorEvent(evt) && isUnfinishedRemoteTurnEvent(evt))) {
        void this.discardDeferredSdkSessionId(meta.id, deferredSdkSessionCommit);
      }
    });

    session.onStatusChange((status) => {
      if (status === 'closed') {
        if (deferredSdkSessionCommit) void this.discardDeferredSdkSessionId(meta.id, deferredSdkSessionCommit);
        codexThreadClaim?.release();
        this.activeSessions.delete(meta.id);
        const close = this.getSessionCloseFacts(session);
        this.emit({
          type: 'session:closed',
          sessionId: meta.id,
          session,
          reason: close.reason,
        });
        if (this.lifecycleHooks.onClose) {
          const cleanup = Promise.resolve()
            .then(() => this.lifecycleHooks.onClose!(meta.id, startOpts, close))
            .catch((err) => {
              this.logger.warn('lifecycleHooks.onClose threw', { sessionId: meta.id, error: String(err) });
            });
          this.pendingLifecycleCloses.add(cleanup);
          void cleanup.then(() => {
            this.pendingLifecycleCloses.delete(cleanup);
          });
        }
      }
    });

    this.activeSessions.set(meta.id, session);
    if (isolatedBotProfile(startOpts.botRuntimeProfile)) this.isolatedBotSessionIds.add(meta.id);
    else this.isolatedBotSessionIds.delete(meta.id);
    this.emit({ type: 'session:created', session });
    if (createdMetadata) observer?.onMetadataCreated?.(session);
    observer?.onCreated?.(session);
    const startupPromptRevisionNow = localUserPromptRevision !== null
      ? this.startupPromptRevision?.()
      : undefined;
    if (
      localUserPromptRevision !== null
      && typeof startupPromptRevisionNow === 'string'
      && localUserPromptRevision !== startupPromptRevisionNow
      && !startupShapeExcludedFromLocalUserPrompt(startOpts)
    ) {
      void this.closeSessionIfCurrent(session, 'runtime-refresh', {
        afterCurrentTurn: true,
        soft: true,
      })
        .catch((error) => {
          this.logger.warn('failed to retire runtime after a custom prompt change', {
            sessionId: meta.id,
            error: String(error),
          });
        });
      if (opts.agentKind === 'codex') this.voidedCodexHistoryMarkers.add(meta.id);
      try {
        await this.onStaleStartupPromptRetired?.(session);
      } catch (error) {
        this.logger.warn('failed to clear the stale codex history marker', {
          sessionId: meta.id,
          error: String(error),
        });
      }
    }
    return session;
  }

  private enqueueSdkSessionPersistence<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.sdkSessionPersistenceTails.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.sdkSessionPersistenceTails.set(sessionId, tail);
    void tail.finally(() => {
      if (this.sdkSessionPersistenceTails.get(sessionId) === tail) {
        this.sdkSessionPersistenceTails.delete(sessionId);
      }
    });
    return result;
  }

  private invalidateAndClearSdkSessionId(sessionId: string, expectedSdkSessionId: string, owner: NativeSessionOwner): Promise<boolean> {
    return this.enqueueSdkSessionPersistence(sessionId, async () => {
      const cleared = await this.storage.compareAndClearSdkSessionId(sessionId, expectedSdkSessionId, owner);
      if (cleared) {
        let invalidIds = this.invalidSdkSessionIds.get(sessionId);
        if (!invalidIds) {
          invalidIds = new Set();
          this.invalidSdkSessionIds.set(sessionId, invalidIds);
        }
        invalidIds.add(expectedSdkSessionId);
        owner.sdkSessionId = undefined;
      }
      return cleared;
    });
  }

  private persistSdkSessionId(
    sessionId: string,
    sdkSessionId: string,
    owner: NativeSessionOwner,
    deferred?: DeferredSdkSessionCommit,
  ): Promise<void> {
    return this.enqueueSdkSessionPersistence(sessionId, async () => {
      if (this.invalidSdkSessionIds.get(sessionId)?.has(sdkSessionId)) {
        this.logger.debug('ignored stale sdkSessionId event after invalid-resume recovery', {
          sessionId,
          sdkSessionId,
        });
        return;
      }
      if (deferred) {
        const current = (await this.storage.get(sessionId))?.sdkSessionId;
        if (current && current !== sdkSessionId) {
          deferred.pending = sdkSessionId;
          this.logger.debug('deferred sdkSessionId until the remote turn succeeds', {
            sessionId,
            sdkSessionId,
          });
          return;
        }
        deferred.pending = undefined;
      }
      await this.storage.update(sessionId, { sdkSessionId }, owner);
      owner.sdkSessionId = sdkSessionId;
    });
  }

  private commitDeferredSdkSessionId(sessionId: string, deferred: DeferredSdkSessionCommit, owner: NativeSessionOwner): Promise<void> {
    return this.enqueueSdkSessionPersistence(sessionId, async () => {
      const sdkSessionId = deferred.pending;
      deferred.pending = undefined;
      if (!sdkSessionId) return;
      if (this.invalidSdkSessionIds.get(sessionId)?.has(sdkSessionId)) return;
      await this.storage.update(sessionId, { sdkSessionId }, owner);
      owner.sdkSessionId = sdkSessionId;
    });
  }

  private discardDeferredSdkSessionId(sessionId: string, deferred: DeferredSdkSessionCommit): Promise<void> {
    return this.enqueueSdkSessionPersistence(sessionId, async () => {
      if (deferred.pending) {
        this.logger.warn('dropped uncommitted sdkSessionId after the remote turn did not finish', {
          sessionId,
          sdkSessionId: deferred.pending,
        });
      }
      deferred.pending = undefined;
    });
  }

  getSession(id: string): Session | undefined {
    return this.activeSessions.get(id);
  }

  isIsolatedBotSession(id: string): boolean {
    return this.isolatedBotSessionIds.has(id);
  }

  getSessionRuntimeCapabilities(id: string): PiRuntimeCapabilityManifest | undefined {
    return this.activeSessions.get(id)?.getRuntimeCapabilities();
  }

  onSessionRuntimeCapabilitiesChange(
    id: string,
    listener: (manifest: PiRuntimeCapabilityManifest | undefined) => void,
  ): () => void {
    return this.activeSessions.get(id)?.onRuntimeCapabilitiesChange(listener) ?? (() => undefined);
  }

  async getSessionMeta(id: string): Promise<SessionMeta | null> {
    return this.storage.get(id);
  }

  isSessionAlive(id: string): boolean {
    const sess = this.activeSessions.get(id);
    return sess !== undefined && sess.getStatus() !== 'closed';
  }

  advanceLocalPiPackageRuntimeGeneration(): void {
    this.localPiPackageRuntimeGeneration += 1;
  }

  async syncLiveSessionsMcp(opts?: { reason?: string }): Promise<McpHotMountSummary> {
    const generation = ++this.mcpHotMountGeneration;
    const syncedSessionIds: string[] = [];
    const unchangedSessionIds: string[] = [];
    const recycledSessionIds: string[] = [];
    const deferredSessionIds: string[] = [];
    const skippedSessionIds: string[] = [];
    if (this.shutdownStarted) {
      return {
        generation,
        syncedSessionIds,
        unchangedSessionIds,
        recycledSessionIds,
        deferredSessionIds,
        skippedSessionIds,
      };
    }
    const candidates = this.listActiveSessions();
    await Promise.all(candidates.map(async (session) => {
      if (this.localAgentSessions.has(session) || session.remoteHostId || session.agentDeviceId) {
        skippedSessionIds.push(session.id);
        return;
      }
      try {
        const meta = await this.getSessionMeta(session.id);
        if (meta?.reviewMode || meta?.remoteHostId) {
          skippedSessionIds.push(session.id);
          return;
        }
      } catch {
        skippedSessionIds.push(session.id);
        return;
      }
      const result = await session.syncMcpServers(generation, { autoRecycle: true });
      if (result.status === 'synced') {
        syncedSessionIds.push(session.id);
        this.logger.info('hot-mounted MCP configuration on live session', {
          sessionId: session.id,
          agentKind: session.agentKind,
          reason: opts?.reason ?? 'mcp-change',
          added: result.added,
          removed: result.removed,
          updated: result.updated ?? [],
        });
        return;
      }
      if (result.status === 'unchanged') {
        unchangedSessionIds.push(session.id);
        return;
      }
      if (result.status === 'deferred') {
        deferredSessionIds.push(session.id);
        return;
      }
      if (result.status === 'requires-recycle' && session.canResumeAfterClose()) {
        try {
          const outcome = await this.closeSessionIfCurrent(session, 'runtime-refresh', { afterCurrentTurn: true });
          if (outcome === 'deferred') deferredSessionIds.push(session.id);
          else recycledSessionIds.push(session.id);
          this.logger.info('recycled live session for MCP hot-mount', {
            sessionId: session.id,
            agentKind: session.agentKind,
            reason: opts?.reason ?? 'mcp-change',
            outcome: outcome ?? 'closed',
          });
        } catch (error) {
          this.logger.warn('failed to recycle live session for MCP hot-mount', {
            sessionId: session.id,
            agentKind: session.agentKind,
            error: String(error),
          });
          skippedSessionIds.push(session.id);
        }
        return;
      }
      skippedSessionIds.push(session.id);
    }));
    return {
      generation,
      syncedSessionIds,
      unchangedSessionIds,
      recycledSessionIds,
      deferredSessionIds,
      skippedSessionIds,
    };
  }

  listActiveSessions(): Session[] {
    return Array.from(this.activeSessions.values());
  }

  async listAllMeta(): Promise<SessionMeta[]> {
    return this.storage.list();
  }

  async closeSessionIfCurrent(
    session: Session,
    reason: SessionCloseRequest = 'requested',
    opts?: {
    afterCurrentTurn?: boolean;
    soft?: boolean;
    failureEvent?: () => AgentEvent;
    onlyIfIdle?: boolean;
  },
  ): Promise<'closed' | 'deferred' | void> {
    if (this.activeSessions.get(session.id) !== session) return;
    let idleClose: Promise<boolean> | undefined;
    if (opts?.onlyIfIdle) {
      if (session.hasStartedClosing()) return;
      idleClose = session.closeIfIdle();
      if (!session.hasStartedClosing()) return;
    }
    const previous = this.closeFacts.get(session);
    if (previous === undefined || (
      previous.reason === 'runtime-refresh' && !opts?.afterCurrentTurn && !session.hasStartedClosing()
    )) {
      this.closeFacts.set(session, {
        reason: reason === 'orca-archive' ? 'requested' : reason,
        transient: this.lifecycleHooks.isTransientCloseRequest?.(session.id) ?? false,
      });
    }
    if (idleClose) {
      await idleClose;
      return 'closed';
    }
    if (opts?.afterCurrentTurn) return session.closeAfterCurrentTurn(opts);
    await session.close(reason === 'orca-archive' ? { reason: 'navigation', origin: reason } : undefined);
    return 'closed';
  }

  async recyclePiRuntimeIfResourcesDrifted(session: Session): Promise<boolean> {
    if (this.activeSessions.get(session.id) !== session) return false;
    if (!session.hasRecyclableProjectResourceDrift()) return false;
    await this.closeSessionIfCurrent(session, 'runtime-refresh');
    return true;
  }

  async closeSession(
    id: string,
    reason: SessionCloseRequest = 'requested',
  ): Promise<void> {
    const session = this.activeSessions.get(id);
    if (session) await this.closeSessionIfCurrent(session, reason);
  }

  getSessionCloseReason(session: Session): MakerSessionCloseReason {
    return this.getSessionCloseFacts(session).reason;
  }

  private getSessionCloseFacts(session: Session): MakerSessionCloseFacts {
    return this.closeFacts.get(session) ?? { reason: 'unexpected', transient: false };
  }

  prepareForAppQuit(): void {
    this.shutdownStarted = true;
    for (const session of [...this.activeSessions.values(), ...this.localAgentSessions]) {
      if (!this.closeFacts.has(session)) {
        this.closeFacts.set(session, { reason: 'requested', transient: false });
      }
      session.prepareForHostShutdown();
    }
  }

  async shutdown(opts?: { reason?: AgentSessionTeardownReason }): Promise<MakerShutdownReport> {
    if (opts?.reason === 'app-quit') this.prepareForAppQuit();
    this.shutdownStarted = true;
    const teardown: AgentSessionTeardownOptions = { reason: opts?.reason ?? 'account-boundary' };
    const agentEntries = Object.entries(this.agents);
    const errors: Array<{ kind: string; name: string; error: unknown }> = [];
    const sessionFailures: MakerShutdownReport['sessionFailures'] = [];

    const initialSessionSnapshot = [...this.activeSessions.values(), ...this.localAgentSessions];
    const initialSessionIdentities = new Set(initialSessionSnapshot);
    const queueSessionDetaches = (
      sessions: readonly Session[],
      phase: 'initial' | 'late',
    ): Array<Promise<void>> => {
      for (const session of sessions) {
        if (!this.closeFacts.has(session)) {
          this.closeFacts.set(session, { reason: 'requested', transient: false });
        }
      }
      return sessions.map((session) =>
        Promise.resolve()
          .then(() => session.detach(teardown))
          .catch((e) => {
            errors.push({ kind: `session-${phase}`, name: session.id, error: e });
            sessionFailures.push({ sessionId: session.id, agentKind: session.agentKind, error: e });
          }),
      );
    };

    const initialAgentDisposes = agentEntries.map(([kind, agent]) =>
      Promise.resolve()
        .then(() => agent.dispose())
        .catch((e) => {
          errors.push({ kind: 'agent', name: kind, error: e });
        }),
    );
    const initialSessionDetaches = queueSessionDetaches(initialSessionSnapshot, 'initial');

    const creationSnapshot = Array.from(this.pendingSessionCreations);
    await Promise.allSettled(creationSnapshot);

    const finalAgentDisposes = agentEntries.map(([kind, agent], index) =>
      initialAgentDisposes[index]!
        .then(() => agent.dispose())
        .catch((e) => {
          errors.push({ kind: 'agent-final', name: kind, error: e });
        }),
    );

    const lateSessionSnapshot = [...this.activeSessions.values(), ...this.localAgentSessions]
      .filter((session) => !initialSessionIdentities.has(session));
    const lateSessionDetaches = queueSessionDetaches(lateSessionSnapshot, 'late');
    const failedHandleCleanupSnapshot = Array.from(this.failedHandleCleanups.entries());

    const failedHandleCloses = failedHandleCleanupSnapshot.map(([sessionId, entry]) =>
      Promise.resolve()
        .then(() => this.retryFailedHandleCleanup(sessionId, entry))
        .catch((e) => {
          errors.push({ kind: 'unpublished-handle', name: sessionId, error: e });
        }),
    );

    await Promise.allSettled([
      ...initialSessionDetaches,
      ...finalAgentDisposes,
      ...failedHandleCloses,
      ...lateSessionDetaches,
    ]);

    while (this.pendingLifecycleCloses.size > 0) {
      await Promise.allSettled(Array.from(this.pendingLifecycleCloses));
    }

    if (errors.length > 0) {
      console.error('[Maker.shutdown] some disposers failed', errors);
    }

    try {
      this.makerMemory?.dispose();
    } catch (e) {
      console.error('[Maker.shutdown] makerMemory.dispose failed', e);
    }
    return { sessionFailures };
  }

  getCapabilities(agentKind: EngineKind) {
    return this.requireAgent(agentKind).capabilities;
  }

  listAvailableAgents(): AgentKind[] {
    return (Object.keys(this.agents) as EngineKind[]).filter((kind): kind is AgentKind => kind !== 'acp');
  }

  registerAgent(kind: EngineKind, agent: BaseAgent): boolean {
    if (this.shutdownStarted) return false;
    if (this.agents[kind]) return false;
    this.agents[kind] = agent;
    return true;
  }

  async startHostedAgentSession(kind: EngineKind, opts: StartSessionOptions): Promise<AgentSessionHandle> {
    let agent: BaseAgent;
    try {
      if (this.shutdownStarted) throw new Error('Maker is shutting down; refusing to start a hosted session');
      if (!opts.deviceHosted) throw new Error('hosted sessions require deviceHosted');
      if (opts.remoteHostId) throw new Error('hosted sessions cannot target an SSH host');
      if (opts.fastModePolicy && !(opts.fastModePolicy.isRequestAllowed?.() ?? opts.fastModePolicy.isAllowed())) opts.fastMode = false;
      agent = this.requireAgent(kind);
    } catch (error) {
      throw new AgentStartupStoppedError(error);
    }
    const creation = (async () => {
      const handle = withFastModePolicy(await agent.startSession(opts), opts.fastModePolicy);
      if (this.shutdownStarted) {
        await handle.close({ reason: 'account-boundary' });
        throw new AgentStartupStoppedError(new Error('Maker is shutting down; refusing to start a hosted session'));
      }
      const hostedSessions = this.hostedAgentSessions;
      let closePromise: Promise<void> | null = null;
      let closed = false;
      const closeOnce = (closeOpts?: AgentSessionTeardownOptions): Promise<void> => {
        if (closed) return Promise.resolve();
        if (!closePromise) {
          closePromise = handle.close(closeOpts).then(
            () => {
              closed = true;
              hostedSessions.delete(entry);
            },
            (error) => {
              closePromise = null;
              throw error;
            },
          );
        }
        return closePromise;
      };
      const entry = { kind, close: () => closeOnce() };
      hostedSessions.add(entry);
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'close') {
            return (closeOpts?: AgentSessionTeardownOptions) => closeOnce(closeOpts);
          }
          if (key === 'detach' && typeof target.detach === 'function') {
            return (detachOpts?: AgentSessionTeardownOptions) =>
              Promise.resolve(target.detach!(detachOpts)).then(() => {
                hostedSessions.delete(entry);
              });
          }
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    })();
    const pending = { kind, promise: creation };
    this.pendingLocalEngineCreations.add(pending);
    try {
      return await creation;
    } finally {
      this.pendingLocalEngineCreations.delete(pending);
    }
  }

  async startLocalAgentSession(kind: AgentKind, opts: StartSessionOptions): Promise<Session> {
    if (this.shutdownStarted) throw new Error('Maker is shutting down');
    if (!opts[LOCAL_AGENT_CLIENT] || opts.deviceHosted || opts.remoteHostId) {
      throw new Error('Local application sessions require a Main-process capability');
    }
    const deviceId = opts[LOCAL_AGENT_CLIENT]!.agentDeviceId;
    const agent = deviceId ? undefined : this.requireAgent(kind);
    if (deviceId && !this.startDeviceAgentSession) throw new Error('Remote agent execution is unavailable');
    const creation = (async () => {
      const handle = deviceId
        ? await this.startDeviceAgentSession!({ agentKind: kind, deviceId, options: opts })
        : await agent!.startSession(opts);
      if (this.shutdownStarted) {
        await handle.close({ reason: 'account-boundary' });
        throw new Error('Maker stopped before the local application session started');
      }
      const session = new Session({
        id: opts.sessionId ?? generateSessionId(),
        vendorOptions: opts.vendorOptions,
        agentKind: kind,
        workDir: opts.workingDir,
        handle,
        logger: this.logger,
        permissionMode: opts.permissionMode,
        capabilities: deviceId ? applicationHandleCapabilities(handle) : capabilitiesForSession(kind, agent!.capabilities, undefined, undefined),
        toolLoopReviewer: this.toolLoopReviewer,
        isHostShuttingDown: () => this.shutdownStarted,
      });
      this.localAgentSessions.add(session);
      if (deviceId) this.remoteLocalAgentSessions.add(session);
      session.onStatusChange(status => {
        if (status === 'closed') this.localAgentSessions.delete(session);
      });
      return session;
    })();
    const pendingLocal = deviceId ? null : { kind, promise: creation };
    this.pendingSessionCreations.add(creation);
    if (pendingLocal) this.pendingLocalEngineCreations.add(pendingLocal);
    try {
      return await creation;
    } finally {
      this.pendingSessionCreations.delete(creation);
      if (pendingLocal) this.pendingLocalEngineCreations.delete(pendingLocal);
    }
  }

  async closeLocalAgentSessionsForEngine(kind: AgentKind): Promise<void> {
    while (true) {
      const pending = [...this.pendingLocalEngineCreations].filter((entry) => entry.kind === kind);
      if (pending.length === 0) break;
      await Promise.allSettled(pending.map((entry) => entry.promise));
    }
    const targets = [...this.localAgentSessions].filter(
      (session) => session.agentKind === kind && !this.remoteLocalAgentSessions.has(session),
    );
    for (const session of targets) {
      if (!this.closeFacts.has(session)) {
        this.closeFacts.set(session, { reason: 'requested', transient: false });
      }
      try {
        await session.close();
      } catch (error) {
        this.logger.warn('closeLocalAgentSessionsForEngine: close failed', {
          kind,
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const hostedTargets = [...this.hostedAgentSessions].filter((entry) => entry.kind === kind);
    for (const entry of hostedTargets) {
      try {
        await entry.close();
      } catch (error) {
        this.logger.warn('closeLocalAgentSessionsForEngine: close hosted failed', {
          kind,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async listPluginEngineSessions(input: ListNativeSessionsInput): Promise<AcpNativeSessionList> {
    const agent = this.requireAgent('acp');
    if (!agent.listNativeSessions) throw new Error('Plugin engine sessions are unavailable');
    return agent.listNativeSessions(input);
  }

  async attachPluginEngineSession(input: AttachNativeSessionInput): Promise<AcpAttachedNativeSession> {
    const agent = this.requireAgent('acp');
    if (!agent.attachNativeSession) throw new Error('Plugin engine sessions are unavailable');
    return agent.attachNativeSession(input);
  }

  listAgentCommands(agentKind: AgentKind): AgentBuiltinCommand[] {
    return this.requireAgent(agentKind).listAgentCommands();
  }

  async listAgentSkills(
    agentKind: EngineKind,
    opts: ListAgentSkillsOptions & { sessionId?: string },
    readDisabledSkillPaths?: () => Promise<readonly string[]>,
  ): Promise<ListAgentSkillsResult> {
    const { sessionId, ...agentOpts } = opts;
    const sessionMeta = sessionId ? await this.storage.get(sessionId) : null;
    const includeManagedPiPackages = agentKind === 'pi'
      && (!sessionId || (
        sessionMeta?.agentKind === 'pi'
        && sessionMeta.reviewMode !== true
        && !sessionMeta.remoteHostId
      ));
    const fallbackPluginSkills = agentKind === 'acp' && !this.agents?.acp
      ? this.listFallbackPluginEngineSkills
      : undefined;
    const agent = fallbackPluginSkills ? undefined : this.requireAgent(agentKind);
    const session = sessionId ? this.getSession(sessionId) : undefined;
    const remoteHostId = agentOpts.remoteHostId ?? sessionMeta?.remoteHostId ?? undefined;
    const filter = async (result: ListAgentSkillsResult) => {
      const snapshot = session?.agentKind === agentKind ? session.getDisabledSkillPaths() : undefined;
      const current = !remoteHostId && snapshot === undefined ? await readDisabledSkillPaths?.() : undefined;
      if (agent) return agent.filterActiveSkillCommands(result, remoteHostId, snapshot, current);
      const disabled = remoteHostId ? [] : snapshot ?? current ?? [];
      return disabled.length === 0
        ? result
        : { ...result, skills: await filterDisabledSkillEntries(result.skills, disabled, snapshot) };
    };
    const raw = agent
      ? await agent.listAgentSkills({ ...agentOpts, includeManagedPiPackages })
      : remoteHostId
        ? { skills: [] }
        : formatPluginEngineAgentSkills(await fallbackPluginSkills!({ workingDir: agentOpts.workingDir }));
    const result = await filter(raw);
    if (agentKind !== 'pi' || !sessionId) return result;
    if (
      session?.agentKind !== 'pi'
      || !opts.workingDir
      || canonicalPiRuntimePath(opts.workingDir) !== canonicalPiRuntimePath(session.workDir)
    ) {
      return result;
    }
    return filter(await mergePiRuntimeSkillStatuses(result, session.getRuntimeCapabilities()));
  }

  async listAgentRuntimeSkills(
    agentKind: AgentKind,
    opts: ListRuntimeSkillsOptions & { sessionId?: string },
  ): Promise<ListAgentSkillsResult> {
    const { sessionId, ...agentOpts } = opts;
    const agent = this.requireAgent(agentKind);
    const session = sessionId ? this.getSession(sessionId) : undefined;
    const result = await agent.listRuntimeSkills(agentOpts);
    return agent.filterActiveSkillCommands(
      result,
      agentOpts.remoteHostId ?? session?.remoteHostId ?? undefined,
      session?.agentKind === agentKind ? session.getDisabledSkillPaths() : undefined,
    );
  }

  async scanAtResources(
    agentKind: AgentKind,
    opts: ScanAtResourcesOptions,
  ): Promise<ScanAtResourcesResult> {
    return this.requireAgent(agentKind).scanAtResources(opts);
  }

  async listCustomizations(
    opts: ListCustomizationsOptions & { agentKind?: AgentKind },
  ): Promise<ListCustomizationsResult> {
    const { agentKind, ...rest } = opts;
    if (agentKind) {
      return this.requireAgent(agentKind).listCustomizations(rest);
    }
    const kinds = this.listAvailableAgents();
    const results = await Promise.allSettled(
      kinds.map((k) => this.requireAgent(k).listCustomizations(rest)),
    );
    const merged: ListCustomizationsResult = { items: [], errors: [] };
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        merged.items.push(...r.value.items);
        merged.errors.push(...r.value.errors);
      } else {
        merged.errors.push({
          message: `[${kinds[i]}] ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
        });
      }
    });
    return merged;
  }

  async oneShot(agentKind: AgentKind, prompt: string, opts?: OneShotOptions): Promise<string> {
    const recorder = this.createOneShotUsageRecorder?.(agentKind, opts);
    try {
      return await this.requireAgent(agentKind).oneShot(prompt, {
        ...opts,
        onUsage: async usage => {
          try { await recorder?.onUsage(usage); }
          catch { this.logger.warn('oneShot usage could not be recorded'); }
          try { await opts?.onUsage?.(usage); }
          catch { this.logger.warn('oneShot usage observer failed'); }
        },
      });
    } finally {
      recorder?.close();
    }
  }

  async forkSdkSession(agentKind: AgentKind, opts: ForkSdkSessionOptions): Promise<ForkSdkSessionResult> {
    return this.requireAgent(agentKind).forkSdkSession(opts);
  }

  async requiresCodexThreadHostTransfer(
    opts: Parameters<BaseAgent['requiresCodexThreadHostTransfer']>[0],
  ): Promise<boolean> {
    return this.requireAgent('codex').requiresCodexThreadHostTransfer(opts);
  }

  async getAgentAuthState(agentKind: AgentKind, options?: AuthAdapterOptions) {
    return this.requireAgent(agentKind).getAuthState(options);
  }

  async triggerAgentLogin(agentKind: AgentKind, opts?: AuthLoginOptions) {
    return this.requireAgent(agentKind).triggerLogin(opts);
  }

  async logoutAgent(agentKind: AgentKind): Promise<void> {
    return this.requireAgent(agentKind).logout();
  }

  async refreshAgentLocalModels(
    agentKind: AgentKind,
    options?: RefreshLocalModelsOptions,
  ): Promise<boolean> {
    return this.requireAgent(agentKind).refreshLocalModels(options);
  }

  async readAgentAccountRateLimits(agentKind: AgentKind, providerId?: string) {
    return this.requireAgent(agentKind).readAccountRateLimits(providerId);
  }

  async consumeAgentAccountRateLimitResetCredit(
    agentKind: AgentKind,
    params: ConsumeAccountRateLimitResetCreditParams,
    providerId?: string,
  ) {
    return this.requireAgent(agentKind).consumeAccountRateLimitResetCredit(params, providerId);
  }

  cancelAgentLogin(agentKind: AgentKind): void {
    this.requireAgent(agentKind).cancelLogin();
  }

  async getAgentMemoryStatus(agentKind: AgentKind): Promise<MemoryStatus> {
    return this.requireAgent(agentKind).getMemoryStatus();
  }

  async setAgentMemory(agentKind: AgentKind, enabled: boolean): Promise<MemorySetResult> {
    return this.requireAgent(agentKind).setMemory(enabled);
  }

  async resetAgentMemory(agentKind: AgentKind, assertCurrent?: () => void): Promise<MemoryResetResult> {
    return this.requireAgent(agentKind).resetMemory(assertCurrent);
  }

  async getAgentStatus(
    agentKind: AgentKind,
    options?: { binaryOnly?: boolean },
  ): Promise<{
    binaryReady: boolean;
    binaryPath: string | null;
    authReady: boolean;
    identity?: string;
  }> {
    const agent = this.agents[agentKind];
    if (!agent) {
      return { binaryReady: false, binaryPath: null, authReady: false };
    }
    let binaryPath: string | null = null;
    try {
      binaryPath = agent.getBinaryPath() || null;
    } catch {
      binaryPath = null;
    }
    if (options?.binaryOnly) {
      return {
        binaryReady: binaryPath !== null,
        binaryPath,
        authReady: false,
      };
    }
    const auth = await agent.getAuthState();
    return {
      binaryReady: binaryPath !== null,
      binaryPath,
      authReady: auth.authenticated,
      identity: auth.identity,
    };
  }

  on(listener: MakerEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(event: MakerEvent): void {
    this.listeners.forEach((cb) => {
      try { cb(event); } catch (e) { this.logger.error('maker event listener threw', { error: String(e) }); }
    });
  }

  protected requireAgent(kind: EngineKind): BaseAgent {
    const agent = this.agents[kind];
    if (!agent) {
      throw new Error(`Agent '${kind}' is not registered (available: ${this.listAvailableAgents().join(', ')})`);
    }
    return agent;
  }
}
