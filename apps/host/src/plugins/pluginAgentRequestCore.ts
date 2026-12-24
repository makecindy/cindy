import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@cindy/maker-core';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import {
  GhostAgentSlot, type GhostAgentTurnRunRequest, type GhostAgentTurnRunResult,
} from '../../../desktop/src/main/cindy-brain/agentSlot.js';
import { GhostErrandSlot, type GhostErrandRunner } from '../../../desktop/src/main/cindy-brain/errandSlot.js';
import { isGhostCardModelRouteAvailable } from '../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { isGhostPickedDir } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import {
  readGhostErrandSessionId, readPluginTaskConfig, writeGhostErrandSessionId, type PluginTaskConfig,
} from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import type { ObservableSession } from '../../../desktop/src/main/hook-control/turnObserver.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { visibleMessageTextForConversationSearch } from '../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { createPluginTaskSession } from '../../../desktop/src/main/localDb/ipc/pluginWorkspaceSessions.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  createGhostErrandRunner, type GhostErrandExecution, type GhostErrandRunnerDeps, type GhostErrandSessionRow,
} from '../../../desktop/src/main/maker-ipc/ghostErrandRunner.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import type { GhostPipeAgentErrandResult, GhostPipeAgentResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { GhostRuntimeState } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import type { RemoteSessionCreation } from '../../../desktop/src/shared/remoteSessionCreation.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import type { CardUserActionPeek } from '../agent/wave4/plugin43/cardDelivery.js';
import {
  localAgent, readHostDefaultExecution, readStoredExecution, savedRouteNeedsDesktop, selectExecution, SOURCE_UNAVAILABLE,
  type HostPluginWorkspaceExecution,
} from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import { pluginTaskDefaultsOf } from './pluginTaskDefaultRouteCore.js';

const MAX_ASSOCIATED_SESSIONS = 128;
const ERRAND_START_TIMEOUT_MS = 60_000;
const AGENT_CLIENT_PREFIX = 'plugin-agent:';
const NOT_READY = 'Agent turns are not ready on this Host. Try again shortly.';
const UNSUPPORTED_FORK = 'This Host cannot fork tasks for plugins yet. Fork from the desktop app.';
const OTHER_DEVICE_TASK = 'This task runs on another device. Use it there.';
const DESKTOP_ROUTE = 'This plugin task uses a remote device, model group or plugin engine that only the desktop app can run. Change the model in the plugin task settings.';
const OTHER_DEVICE = 'This plugin errand task runs on another device or SSH host. Use it there; this Host never replaces it.';
const ROUTE_UNAVAILABLE = 'The plugin task model is unavailable. Choose another model in the plugin task settings; the model is never switched automatically.';
const OWNER_CHANGED = 'The plugin or Host owner changed. Ask the user to try again.';
const HELD = 'Host is paused or handing writes to the desktop app. Try again shortly.';

export interface HostPluginAgentCall {
  readonly signal: AbortSignal;
  isLive(): boolean;
  canWrite(): boolean;
}

export type HostPluginAgentSession = ObservableSession & {
  readonly stablePermissionModeState?: { readonly mode?: string | null } | null;
};

export type HostPluginErrandSessionRow = GhostErrandSessionRow & { remoteHostId: string | null; projectDir: string | null };

type Failure = { ok: false; errorCode: string; message: string };

export interface HostPluginAgentTaskSessions {
  ready(): boolean;
  create(input: RemoteSessionCreation, providerId: string | null, guard: () => Promise<void>):
    Promise<{ ok: true; sessionId: string } | Failure>;
}

export interface HostPluginErrandStore {
  readConfig(id: string): PluginTaskConfig;
  readSessionId(id: string, sessionKey?: string): string | null;
  writeSessionId(id: string, sessionId: string | null, sessionKey?: string): void;
  readSessionRow(id: string): Promise<HostPluginErrandSessionRow | null>;
  createSession(params: Parameters<typeof createPluginTaskSession>[0]): Promise<string>;
  readLatestAssistantText(id: string, sinceMs: number): Promise<string | null>;
  readSourceExecution(id: string): Promise<HostPluginWorkspaceExecution>;
  readDefaultExecution(): Promise<HostPluginWorkspaceExecution | undefined>;
  isUserPickedDir(id: string, dir: string): boolean;
}

export interface HostPluginAgentRequestPorts {
  getGhost(id: string): InstalledGhost | null;
  userActions: {
    peek(token: string, id: string): CardUserActionPeek;
    consume(token: string, id: string, session: string): boolean;
  };
  execution(): HostPluginTaskExecutionPorts | undefined;
  taskSessions?: HostPluginAgentTaskSessions;
  getSession(id: string): HostPluginAgentSession | undefined;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  callSession(id: string, callId: string): string | undefined;
  isSharedGuestCall?(id: string, callId?: string): boolean;
  getOwnerScopeKey?(): string;
  isOwnerBoundaryPending?(): boolean;
  isDispatchedSessionActive?(sessionId: string): boolean;
  holdCall?(id: string, callId: string, budgetMs: number): void;
  releaseCall?(id: string, callId: string): void;
  store?: Partial<HostPluginErrandStore>;
  turnTimeoutMs?: number;
  startTimeoutMs?: number;
  now?(): number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginAgentRequests {
  handleAgentRequest(id: string, payload: unknown, call: HostPluginAgentCall): Promise<GhostPipeAgentResult>;
  handleErrandRequest(id: string, payload: unknown, call: HostPluginAgentCall): Promise<GhostPipeAgentErrandResult>;
  userActionIssued(id: string, session: string): void;
  busy(id: string): boolean;
  hasPendingSharedGuestWorkFor(id: string): boolean;
  onRuntimeState(id: string, state: GhostRuntimeState): void;
  invalidatePlugin(id: string): void;
  close(): void;
}

interface Context {
  id: string;
  epoch: number;
  call: HostPluginAgentCall;
  execution: HostPluginTaskExecutionPorts;
  tasks: NonNullable<HostPluginTaskExecutionPorts['tasks']>;
  check(): void;
}

const silentLog = { info() {}, warn() {} };

type SessionStatus = Parameters<Parameters<ObservableSession['onStatusChange']>[0]>[0];

function recordTurn(session: HostPluginAgentSession) {
  type Item = { event: AgentEvent } | { status: SessionStatus };
  const pending: Item[] = [];
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const statusListeners = new Set<(status: SessionStatus) => void>();
  let attached = false;
  let flushing = false;
  const deliver = (item: Item) => {
    if ('event' in item) for (const listener of [...eventListeners]) listener(item.event);
    else for (const listener of [...statusListeners]) listener(item.status);
  };
  const push = (item: Item) => {
    if (attached && !flushing) deliver(item);
    else pending.push(item);
  };
  const offEvent = session.onEvent(event => push({ event }));
  const offStatus = session.onStatusChange(status => push({ status }));
  const recorded: ObservableSession & { stop(): void } = {
    id: session.id,
    onEvent(listener) {
      eventListeners.add(listener);
      if (!attached) {
        attached = true;
        flushing = true;
        queueMicrotask(() => {
          while (pending.length > 0) deliver(pending.shift()!);
          flushing = false;
        });
      }
      return () => { eventListeners.delete(listener); };
    },
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    ...(session.beginTurnContinuationWait
      ? { beginTurnContinuationWait: (id?: number) => session.beginTurnContinuationWait!(id) } : {}),
    ...(session.onTurnContinuationChange
      ? { onTurnContinuationChange: (listener: Parameters<NonNullable<ObservableSession['onTurnContinuationChange']>>[0]) =>
        session.onTurnContinuationChange!(listener) } : {}),
    stop() {
      offEvent();
      offStatus();
      eventListeners.clear();
      statusListeners.clear();
      pending.length = 0;
    },
  };
  return recorded;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failureOf(error: unknown): Failure {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'TASK_BUSY' || code === 'BUSY') return { ok: false, errorCode: 'BUSY', message };
  if (code === 'PERMISSION_DENIED' || code === 'HOST_NOT_READY' || code === 'PRECONDITION_FAILED'
    || message.startsWith('HOST_PROFILE_IN_USE_BY_DESKTOP')) {
    return { ok: false, errorCode: 'HOST_NOT_READY', message };
  }
  return { ok: false, errorCode: 'INTERNAL', message };
}

async function readSessionRow(id: string): Promise<HostPluginErrandSessionRow | null> {
  const [row] = await getDbClient().drizzle.select({
    status: sessions.status,
    agentKind: sessions.agentKind,
    model: sessions.model,
    providerId: sessions.providerId,
    effort: sessions.effort,
    fastMode: sessions.fastMode,
    agentDeviceId: sessions.agentDeviceId,
    permissionMode: sessions.permissionMode,
    workingDir: sessions.workingDir,
    workspaceKind: sessions.workspaceKind,
    projectDir: sessions.projectDir,
    remoteHostId: sessions.remoteHostId,
  }).from(sessions).where(eq(sessions.id, id)).limit(1);
  return row ?? null;
}

async function readLatestAssistantText(id: string, sinceMs: number): Promise<string | null> {
  const [row] = await getDbClient().drizzle.select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.sessionId, id), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
      gte(messages.createdAt, sinceMs)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(1);
  if (!row) return null;
  const text = visibleMessageTextForConversationSearch('assistant', row.content ?? '');
  return text.length > 0 ? text : null;
}

const defaultStore: HostPluginErrandStore = {
  readConfig: id => readPluginTaskConfig(id, { allowMigrate: false }),
  readSessionId: readGhostErrandSessionId,
  writeSessionId: writeGhostErrandSessionId,
  readSessionRow,
  createSession: createPluginTaskSession,
  readLatestAssistantText,
  readSourceExecution: readStoredExecution,
  readDefaultExecution: readHostDefaultExecution,
  isUserPickedDir: isGhostPickedDir,
};

function sourcePlugin(ghost: InstalledGhost | null, id: string) {
  const name = ghost?.manifest.name?.trim().slice(0, 80);
  return { pluginId: id, ...(name ? { name } : {}) };
}

export function createHostPluginAgentRequests(ports: HostPluginAgentRequestPorts): HostPluginAgentRequests {
  const store: HostPluginErrandStore = { ...defaultStore, ...ports.store };
  const log = ports.log ?? silentLog;
  const epochs = new Map<string, number>();
  const associations = new Map<string, Set<string>>();
  const agentCalls = new Map<string, Context>();
  const errandCalls = new Map<string, Context>();
  const startWaits = new Set<{ id: string; stop(): void }>();
  let closed = false;

  const epochOf = (id: string) => epochs.get(id) ?? 0;

  function enter(id: string, call: HostPluginAgentCall): Context | null {
    if (closed || !call.canWrite()) return null;
    const execution = ports.execution();
    const tasks = execution?.tasks;
    if (!execution || !tasks) return null;
    let check: () => void;
    try {
      check = execution.capture();
      check();
    } catch {
      return null;
    }
    return { id, epoch: epochOf(id), call, execution, tasks, check: () => check() };
  }

  function live(ctx: Context) {
    if (closed || epochOf(ctx.id) !== ctx.epoch || !ctx.call.isLive() || ports.execution() !== ctx.execution) {
      throw new PluginTaskError('PERMISSION_DENIED', OWNER_CHANGED);
    }
    ctx.check();
  }

  function writable(ctx: Context) {
    live(ctx);
    if (!ctx.call.canWrite()) throw new PluginTaskError('HOST_NOT_READY', HELD);
  }

  function enqueue(ctx: Context, target: string, text: string, persistedContent: string, ghostId: string,
    options: { onAccepted?: () => void; firstInput?: true } = {}) {
    return ctx.tasks.queue().enqueueAgentInput(target, {
      clientId: AGENT_CLIENT_PREFIX + randomUUID(),
      text,
      persistedContent,
      sourcePlugin: sourcePlugin(ports.getGhost(ghostId), ghostId),
      onQueueAcceptanceStarted() {},
      ...options,
    }, async () => writable(ctx));
  }

  async function enqueueTurn(ctx: Context, target: string, request: GhostAgentTurnRunRequest, firstInput: boolean) {
    let accepted = false;
    try {
      const outcome = await enqueue(ctx, target, request.prompt, request.persistedContent, request.ghostId,
        { onAccepted() { accepted = true; }, ...(firstInput ? { firstInput: true as const } : {}) });
      if (outcome.ok || accepted) return { ok: true as const, wakeKind: outcome.ok ? outcome.wakeKind : undefined };
      live(ctx);
      return outcome;
    } catch (error) {
      if (accepted) return { ok: true as const, wakeKind: undefined };
      throw error;
    }
  }

  function waitForStart(id: string, started: Promise<void>) {
    let stop!: () => void;
    const stopped = new Promise<false>(resolve => { stop = () => resolve(false); });
    const wait = { id, stop };
    startWaits.add(wait);
    const timer = setTimeout(stop, ports.startTimeoutMs ?? ERRAND_START_TIMEOUT_MS);
    timer.unref?.();
    return Promise.race([started.then(() => true), stopped]).finally(() => {
      clearTimeout(timer);
      startWaits.delete(wait);
    });
  }

  async function readLocalSource(ctx: Context, id: string): Promise<HostPluginErrandSessionRow | Failure> {
    writable(ctx);
    const row = await store.readSessionRow(id);
    writable(ctx);
    if (!row) return { ok: false, errorCode: 'NOT_FOUND', message: 'The task no longer exists.' };
    if (row.status !== 'active') {
      return { ok: false, errorCode: row.status === 'deleted' ? 'DELETED' : 'ARCHIVED', message: 'The task is archived or deleted.' };
    }
    if (row.remoteHostId || row.agentDeviceId) return { ok: false, errorCode: 'SESSION_UNAVAILABLE', message: OTHER_DEVICE_TASK };
    return row;
  }

  async function runContinue(ctx: Context, request: GhostAgentTurnRunRequest): Promise<GhostAgentTurnRunResult> {
    const target = request.sourceSessionId;
    const row = await readLocalSource(ctx, target);
    if ('ok' in row) return row;
    const running = !ctx.tasks.idle(target);
    const wasLive = ports.getSession(target) !== undefined;
    const outcome = await enqueueTurn(ctx, target, request, false);
    if (!outcome.ok) return { ok: false, errorCode: outcome.errorCode, message: outcome.message };
    const disposition = outcome.wakeKind === 'steered' ? 'active'
      : outcome.wakeKind === 'queued' || running ? 'queued' : wasLive ? 'active' : 'resumed';
    return { ok: true, sessionId: target, disposition };
  }

  async function runNew(ctx: Context, sessions: HostPluginAgentTaskSessions,
    request: GhostAgentTurnRunRequest): Promise<GhostAgentTurnRunResult> {
    const source = await readLocalSource(ctx, request.sourceSessionId);
    if ('ok' in source) return source;
    const agent = localAgent(source.agentKind);
    if (!agent || !source.model) {
      return { ok: false, errorCode: 'MODEL_UNAVAILABLE', message: 'The task engine cannot start new tasks on this Host.' };
    }
    const dialogue = source.workspaceKind === 'dialogue';
    const created = await sessions.create({
      title: request.title ?? normalizeAutoTitle(request.prompt),
      agentKind: agent === 'cc' ? 'claude-code' : agent,
      model: source.model,
      ...(source.effort ? { effort: source.effort as RemoteSessionCreation['effort'] } : {}),
      fast: source.fastMode ?? false,
      projectDir: dialogue ? null : source.projectDir ?? null,
      ...(!dialogue && source.workingDir ? { workingDir: source.workingDir } : {}),
      permissionMode: permissionModeOrAsk(source.permissionMode),
    }, source.providerId ?? null, async () => writable(ctx));
    if (!created.ok) {
      writable(ctx);
      return created;
    }
    live(ctx);
    const outcome = await enqueueTurn(ctx, created.sessionId, request, true);
    if (!outcome.ok) {
      log.warn('plugin agent task created without its first input', { ghostId: request.ghostId, sessionId: created.sessionId });
      return { ok: false, errorCode: outcome.errorCode, message: outcome.message };
    }
    return { ok: true, sessionId: created.sessionId, disposition: 'created' };
  }

  async function runTurn(request: GhostAgentTurnRunRequest): Promise<GhostAgentTurnRunResult> {
    const ctx = agentCalls.get(request.ghostId);
    if (!ctx) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
    const sessions = ports.taskSessions;
    if (request.mode === 'fork') return { ok: false, errorCode: 'FORK_FAILED', message: UNSUPPORTED_FORK };
    if (request.mode === 'new' && !sessions?.ready()) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
    try {
      return request.mode === 'new' ? await runNew(ctx, sessions!, request) : await runContinue(ctx, request);
    } catch (error) {
      return failureOf(error);
    }
  }

  function consumeFor(ctx: Context | undefined, token: string, id: string, session: string) {
    if (!ctx) return false;
    try {
      writable(ctx);
    } catch {
      return false;
    }
    return ports.userActions.consume(token, id, session);
  }

  const isDispatchedSessionActive = (sessionId: string): boolean => {
    if (ports.isDispatchedSessionActive) return ports.isDispatchedSessionActive(sessionId);
    const tasks = ports.execution()?.tasks;
    return tasks ? !tasks.idle(sessionId) : !closed;
  };

  const agentSlot = new GhostAgentSlot({
    getGhost: id => ports.getGhost(id),
    ...(ports.isSharedGuestCall ? { isSharedGuestCall: (id: string) => ports.isSharedGuestCall!(id) } : {}),
    ...(ports.getOwnerScopeKey ? { getOwnerScopeKey: ports.getOwnerScopeKey } : {}),
    ...(ports.isOwnerBoundaryPending ? { isOwnerBoundaryPending: ports.isOwnerBoundaryPending } : {}),
    isDispatchedSessionActive,
    userActions: {
      peek: (token, id) => ports.userActions.peek(token, id),
      consume: (token, id, session) => consumeFor(agentCalls.get(id), token, id, session),
      isAssociated: (id, session) => associations.get(id)?.has(session) === true,
    },
    runner: runTurn,
    ...(ports.now ? { now: ports.now } : {}),
    log,
  });

  async function resolveErrandExecution(ctx: Context, config: PluginTaskConfig, sourceSessionId?: string,
    existing?: GhostErrandSessionRow): Promise<GhostErrandExecution> {
    if (savedRouteNeedsDesktop(config)) throw new Error(DESKTOP_ROUTE);
    const existingAgent = existing && !existing.agentDeviceId ? localAgent(existing.agentKind) : undefined;
    let base: HostPluginWorkspaceExecution | undefined = existing && existingAgent ? {
      agentKind: existingAgent, model: existing.model, providerId: existing.providerId ?? null,
      effort: existing.effort ?? undefined, fastMode: existing.fastMode ?? false,
    } : undefined;
    if (!base && sourceSessionId) base = await store.readSourceExecution(sourceSessionId).catch(() => undefined);
    live(ctx);
    if (!base && !(localAgent(config.agentKind) && config.model)) base = await store.readDefaultExecution();
    live(ctx);
    const selected = selectExecution(config, base);
    if (!selected.agentKind || !selected.model || !selected.providerId) throw new Error(SOURCE_UNAVAILABLE);
    const route = {
      agentKind: selected.agentKind, model: selected.model, providerId: selected.providerId,
      effort: selected.effort, fastMode: selected.fastMode,
    };
    const available = await isGhostCardModelRouteAvailable(route, ports.modelRouteSources());
    live(ctx);
    if (!available) throw new Error(ROUTE_UNAVAILABLE);
    return {
      agentKind: selected.agentKind === 'cc' ? 'claude-code' : selected.agentKind,
      model: selected.model,
      providerId: selected.providerId,
      ...(selected.effort ? { effort: selected.effort as GhostErrandExecution['effort'] } : {}),
      fastMode: selected.fastMode,
    };
  }

  function errandDeps(ctx: Context, turn: { recorded?: ReturnType<typeof recordTurn>; done: boolean }): GhostErrandRunnerDeps {
    const onSilentStopSettled = ctx.tasks.onSilentStopSettled;
    return {
      readConfig: id => pluginTaskDefaultsOf(ports.getGhost(id), store.readConfig(id)) ?? {},
      readSessionId: (id, key) => store.readSessionId(id, key),
      writeSessionId(id, sessionId, key) {
        writable(ctx);
        store.writeSessionId(id, sessionId, key);
      },
      async getSessionRow(id) {
        const row = await store.readSessionRow(id);
        live(ctx);
        if (!row) return null;
        const { remoteHostId, ...local } = row;
        if (remoteHostId || local.agentDeviceId) throw new Error(OTHER_DEVICE);
        const session = ports.getSession(id);
        const mode = session ? session.stablePermissionModeState?.mode : row.permissionMode;
        if (session && !mode) throw new Error('The task is switching permission mode. Try again shortly.');
        return { ...local, permissionMode: mode ?? row.permissionMode };
      },
      async createSession(params) {
        writable(ctx);
        if (params.agentDeviceId || params.agentKind === 'acp') throw new Error(DESKTOP_ROUTE);
        const sessionId = await store.createSession({
          ...params,
          shouldContinue: () => {
            writable(ctx);
            return params.shouldContinue?.() ?? true;
          },
        });
        writable(ctx);
        ctx.execution.sessionCreated(sessionId);
        return sessionId;
      },
      getGhostName: id => ports.getGhost(id)?.manifest.name ?? null,
      resolveExecution: (config, source, existing) => resolveErrandExecution(ctx, config, source, existing),
      captureOwner: () => () => live(ctx),
      normalizeWorkingDir: dir => normalizeWorkingDirForStorage(dir),
      isUserPickedDir: (id, dir) => store.isUserPickedDir(id, dir),
      isSessionBusy: id => !ctx.tasks.idle(id),
      async dispatch({ targetSessionId, message, ghostId }) {
        let started!: () => void;
        const accepted = new Promise<void>(resolve => { started = resolve; });
        try {
          const outcome = await enqueue(ctx, targetSessionId, message, message, ghostId, { onAccepted() {
            const session = ports.getSession(targetSessionId);
            if (!turn.done && !turn.recorded && session) turn.recorded = recordTurn(session);
            started();
          } });
          live(ctx);
          if (!outcome.ok) return { ok: false, errorCode: outcome.errorCode, message: outcome.message };
          if (outcome.wakeKind === 'queued' || outcome.wakeKind === 'steered') return { ok: true, wakeKind: 'queued' };
          const running = await waitForStart(ctx.id, accepted);
          live(ctx);
          return { ok: true, wakeKind: running && turn.recorded ? 'resumed' : 'queued' };
        } catch (error) {
          return failureOf(error);
        }
      },
      getObservableSession: id => (turn.recorded?.id === id ? turn.recorded : null),
      onSilentStopSettled: (id, cb) => onSilentStopSettled ? onSilentStopSettled(id, cb) : () => {},
      readLatestAssistantText: (id, since) => store.readLatestAssistantText(id, since),
      log,
      ...(ports.now ? { now: ports.now } : {}),
      ...(ports.turnTimeoutMs ? { turnTimeoutMs: ports.turnTimeoutMs } : {}),
    };
  }

  const runErrand: GhostErrandRunner = (request, hooks) => {
    const ctx = errandCalls.get(request.ghostId);
    if (!ctx) return Promise.resolve({ ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY });
    const turn: { recorded?: ReturnType<typeof recordTurn>; done: boolean } = { done: false };
    return createGhostErrandRunner(errandDeps(ctx, turn))(request, hooks).finally(() => {
      turn.done = true;
      turn.recorded?.stop();
    });
  };

  const errandSlot = new GhostErrandSlot({
    getGhost: id => ports.getGhost(id),
    resolveSourceSessionId: (id, callId) => (callId === 'unattributed' ? undefined : ports.callSession(id, callId)),
    ...(ports.isSharedGuestCall ? { isSharedGuestCall: (id: string, callId?: string) => ports.isSharedGuestCall!(id, callId) } : {}),
    ...(ports.getOwnerScopeKey ? { getOwnerScopeKey: ports.getOwnerScopeKey } : {}),
    ...(ports.isOwnerBoundaryPending ? { isOwnerBoundaryPending: ports.isOwnerBoundaryPending } : {}),
    isDispatchedSessionActive,
    runner: runErrand,
    ...(ports.holdCall ? { holdPipeCall: ports.holdCall } : {}),
    ...(ports.releaseCall ? { releasePipeCall: ports.releaseCall } : {}),
    consumeUserActionToken(token, id) {
      const peeked = ports.userActions.peek(token, id);
      return peeked.ok && consumeFor(errandCalls.get(id), token, id, peeked.sessionId);
    },
    ...(ports.now ? { now: ports.now } : {}),
    log,
  });

  return {
    async handleAgentRequest(id, payload, call) {
      const ghost = ports.getGhost(id);
      if (ghost?.enabled && ghost.manifest.agent && isRecord(payload) && payload.type === 'agent-request') {
        if (payload.mode === 'fork') return { ok: false, errorCode: 'FORK_FAILED', message: UNSUPPORTED_FORK };
        if (payload.mode === 'new' && !ports.taskSessions?.ready()) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
      }
      if (agentCalls.has(id)) {
        return { ok: false, errorCode: 'RATE_LIMITED', message: 'This plugin already has an agent request in progress.' };
      }
      const ctx = enter(id, call);
      if (!ctx) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
      agentCalls.set(id, ctx);
      try {
        return await agentSlot.handleRequest(id, payload);
      } finally {
        if (agentCalls.get(id) === ctx) agentCalls.delete(id);
      }
    },

    async handleErrandRequest(id, payload, call) {
      if (isRecord(payload) && payload.kind === 'query') {
        if (closed || !call.isLive()) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
        return errandSlot.handleRequest(id, payload);
      }
      if (errandCalls.has(id) || errandSlot.hasActiveErrandFor(id)) {
        return { ok: false, errorCode: 'BUSY', message: 'This plugin already has an errand in progress.' };
      }
      const ctx = enter(id, call);
      if (!ctx || !ctx.tasks.onSilentStopSettled) return { ok: false, errorCode: 'HOST_NOT_READY', message: NOT_READY };
      errandCalls.set(id, ctx);
      try {
        return await errandSlot.handleRequest(id, payload);
      } finally {
        if (errandCalls.get(id) === ctx) errandCalls.delete(id);
      }
    },

    userActionIssued(id, session) {
      const ghost = ports.getGhost(id);
      if (closed || !ghost?.enabled || !ghost.manifest.agent) return;
      let known = associations.get(id);
      if (!known) associations.set(id, known = new Set());
      known.delete(session);
      if (known.size >= MAX_ASSOCIATED_SESSIONS) {
        const oldest = known.values().next().value;
        if (oldest !== undefined) known.delete(oldest);
      }
      known.add(session);
    },

    busy: id => agentCalls.has(id) || errandCalls.has(id) || errandSlot.hasActiveErrandFor(id),

    hasPendingSharedGuestWorkFor: id => !closed && (errandSlot.hasPendingSharedGuestWorkFor(id) || agentSlot.hasPendingSharedGuestWorkFor(id)),

    onRuntimeState(id, state) {
      errandSlot.onRuntimeState(id, state);
    },

    invalidatePlugin(id) {
      epochs.set(id, epochOf(id) + 1);
      for (const wait of [...startWaits]) if (wait.id === id) wait.stop();
      associations.delete(id);
      agentSlot.clearGhost(id);
      errandSlot.clearGhost(id);
    },

    close() {
      closed = true;
      for (const wait of [...startWaits]) wait.stop();
      for (const id of new Set([...associations.keys(), ...agentCalls.keys(), ...errandCalls.keys(), ...epochs.keys()])) {
        epochs.set(id, epochOf(id) + 1);
        agentSlot.clearGhost(id);
        errandSlot.clearGhost(id);
      }
      associations.clear();
    },
  };
}
