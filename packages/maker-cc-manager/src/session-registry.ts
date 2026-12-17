import type {
  QueryEventNotification,
  QueryToolGuard,
  SubagentModelAccessResult,
  SessionClosedNotification,
  SessionListEntry,
  ClientReplacedNotification,
} from './protocol.js';
import { createAsyncQueue, type AsyncQueue } from './async-queue.js';

export interface SdkQueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<void>;
  close?(): void;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  getContextUsage?(): Promise<unknown>;
  mcpServerStatus?(): Promise<Array<{
    name: string;
    status: string;
    scope?: string;
  }>>;
  stopTask?(taskId: string): Promise<void>;
}

export type CanUseToolCallback = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    toolUseID: string;
    title?: string;
    displayName?: string;
    description?: string;
    suggestions?: unknown[];
    blockedPath?: string;
    decisionReason?: string;
    agentID?: string;
  },
) => Promise<{
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
}>;

type SdkHookCallback = (input: unknown) => Promise<unknown>;

export type SdkHooks = Record<
  string,
  Array<{
    matcher?: string;
    hooks: SdkHookCallback[];
  }>
>;

export interface SdkQueryFactoryOptions {
  inputStream: AsyncIterable<unknown>;
  cwd: string;
  model: string;
  env: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  permissionMode?: string;
  systemPrompt?: unknown;
  additionalDirectories?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  tools?: unknown;
  resume?: string;
  extraOptions?: Record<string, unknown>;
  hooks?: SdkHooks;
  canUseTool?: CanUseToolCallback;
  getOAuthToken?: () => Promise<string | null>;
}

export type SdkQueryFactory = (opts: SdkQueryFactoryOptions) => SdkQueryLike;

export interface CreateSessionOptions {
  sessionId: string;
  cwd: string;
  model: string;
  env: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  permissionMode?: string;
  systemPrompt?: unknown;
  additionalDirectories?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  tools?: unknown;
  toolGuards?: QueryToolGuard[];
  resumeSdkSessionId?: string;
  extraOptions?: Record<string, unknown>;
}

interface BufferedEvent {
  seq: number;
  ts: string;
  message: unknown;
}

interface SessionState {
  sessionId: string;
  cwd: string;
  model: string;
  inputQueue: AsyncQueue<unknown>;
  query: SdkQueryLike;
  nextSeq: number;
  lastSeq: number;
  startedAt: string;
  lastEventAt: string | null;
  sdkSessionId: string | null;
  alive: boolean;
  toolGuardSelectionText: string;
  toolGuardTurnActive: boolean;
  toolGuardMcpServerNames: ReadonlySet<string>;
  toolGuardHostMcpServerNames: ReadonlySet<string>;
  killing?: boolean;
  consumeLoopDone?: Promise<void>;
  attachedNotify: AttachedNotify | null;
  buffer: BufferedEvent[];
  bufferCapacity: number;
  bufferFirstSeq: number;
}

export type AttachedNotify = (
  kind: 'event' | 'closed' | 'replaced',
  n: QueryEventNotification | SessionClosedNotification | ClientReplacedNotification,
) => void;

export type ApprovalRequestForwarder = (
  sessionId: string,
  params: import('./protocol.js').ApprovalRequestParams,
) => Promise<import('./protocol.js').ApprovalRequestResult>;

export type OAuthRefreshForwarder = (
  sessionId: string,
  params: import('./protocol.js').OAuthRefreshParams,
) => Promise<import('./protocol.js').OAuthRefreshResult>;

export type SubagentModelAccessForwarder = (
  sessionId: string,
  params: import('./protocol.js').SubagentModelAccessParams,
) => Promise<import('./protocol.js').SubagentModelAccessResult>;

export interface SessionRegistryOptions {
  sdkQueryFactory: SdkQueryFactory;
  bufferCapacity?: number;
  killSettleWatchdogMs?: number;
  killCloseGraceMs?: number;
  onApprovalRequest?: ApprovalRequestForwarder;
  onSubagentModelAccessRequest?: SubagentModelAccessForwarder;
  onOAuthRefresh?: OAuthRefreshForwarder;
  logger?: {
    debug(msg: string, ctx?: Record<string, unknown>): void;
    info(msg: string, ctx?: Record<string, unknown>): void;
    warn(msg: string, ctx?: Record<string, unknown>): void;
    error(msg: string, ctx?: Record<string, unknown>): void;
  };
}

const DEFAULT_BUFFER_CAPACITY = 1000;
const DEFAULT_KILL_SETTLE_WATCHDOG_MS = 10_000;
const DEFAULT_KILL_CLOSE_GRACE_MS = 5_000;

export class SessionRegistry {
  private readonly sessions = new Map<string, SessionState>();
  private readonly factory: SdkQueryFactory;
  private readonly logger: NonNullable<SessionRegistryOptions['logger']>;
  private readonly bufferCapacity: number;
  private readonly onApprovalRequest?: ApprovalRequestForwarder;
  private readonly onSubagentModelAccessRequest?: SubagentModelAccessForwarder;
  private readonly onOAuthRefresh?: OAuthRefreshForwarder;
  private readonly killSettleWatchdogMs: number;
  private readonly killCloseGraceMs: number;

  constructor(opts: SessionRegistryOptions) {
    this.factory = opts.sdkQueryFactory;
    this.bufferCapacity = opts.bufferCapacity ?? DEFAULT_BUFFER_CAPACITY;
    this.onApprovalRequest = opts.onApprovalRequest;
    this.onSubagentModelAccessRequest = opts.onSubagentModelAccessRequest;
    this.onOAuthRefresh = opts.onOAuthRefresh;
    this.killSettleWatchdogMs = opts.killSettleWatchdogMs ?? DEFAULT_KILL_SETTLE_WATCHDOG_MS;
    this.killCloseGraceMs = opts.killCloseGraceMs ?? DEFAULT_KILL_CLOSE_GRACE_MS;
    this.logger =
      opts.logger ?? {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      };
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  create(opts: CreateSessionOptions): SessionState {
    const existing = this.sessions.get(opts.sessionId);
    if (existing?.alive) {
      throw makeRegistryError('SESSION_ALREADY_EXISTS', `session ${opts.sessionId} already exists`);
    }
    if (existing) {
      this.sessions.delete(opts.sessionId);
    }
    const inputQueue = createAsyncQueue<unknown>();

    let sessionRef: SessionState | null = null;
    const appendToolGuardSelectionText = (text: string | undefined): void => {
      if (!sessionRef || !text) return;
      sessionRef.toolGuardSelectionText = [sessionRef.toolGuardSelectionText, text]
        .filter(Boolean)
        .join('\n');
    };

    const canUseTool: CanUseToolCallback | undefined = this.onApprovalRequest
      ? async (toolName, input, options) => {
          const deniedGuard = findDeniedToolGuard(
            opts.toolGuards,
            toolName,
            sessionRef?.toolGuardSelectionText ?? '',
            sessionRef?.toolGuardMcpServerNames ?? EMPTY_MCP_SERVER_NAMES,
          );
          if (deniedGuard) {
            this.logger.warn('tool denied by host routing guard in canUseTool', {
              sessionId: opts.sessionId,
              toolName,
              toolNamePrefix: deniedGuard.toolNamePrefix,
              invocation: deniedGuard.invocation,
            });
            return {
              behavior: 'deny',
              message:
                deniedGuard.denialMessage ??
                'This downstream tool source was not selected.',
            };
          }
          if (!sessionRef?.attachedNotify) {
            this.logger.warn('canUseTool fired without attached client — denying', {
              sessionId: opts.sessionId,
              toolName,
            });
            return { behavior: 'deny', message: 'no client attached for approval' };
          }
          try {
            const result = await this.onApprovalRequest!(opts.sessionId, {
              sessionId: opts.sessionId,
              requestId: options.toolUseID,
              kind: toolName === 'AskUserQuestion' ? 'ask_user_question'
                : toolName === 'ExitPlanMode' ? 'plan_review'
                : 'permission',
              toolName,
              input,
              title: options.title,
              displayName: options.displayName,
              description: options.description,
              suggestions: options.suggestions,
              metadata: {
                ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
                ...(options.decisionReason ? { decisionReason: options.decisionReason } : {}),
                ...(options.agentID ? { agentID: options.agentID } : {}),
                capabilityRoutingChecked: true,
              },
            });
            if (result.kind === 'ask_user_question') {
              if (result.dismissed === true || result.behavior === 'deny') {
                return {
                  behavior: 'deny',
                  message: result.reason
                    ?? 'The question was dismissed before the user answered it. Do not assume an answer or proceed as if the user approved; ask again if needed or wait for the user.',
                };
              }
              return {
                behavior: 'allow',
                updatedInput: { ...input, answers: result.answers ?? {} },
              };
            }
            if (result.kind === 'plan_review') {
              const originalPlan = typeof (input as Record<string, unknown>).plan === 'string'
                ? (input as Record<string, unknown>).plan as string
                : '';
              if (result.behavior === 'deny') {
                if (!result.dismissed) appendToolGuardSelectionText(result.reason);
                return { behavior: 'deny', message: result.reason ?? 'plan rejected by user' };
              }
              appendToolGuardSelectionText(
                toolGuardSelectionAddedByPlanEdit(
                  opts.toolGuards,
                  originalPlan,
                  result.editedPlan,
                ),
              );
              const finalPlan = result.editedPlan ?? originalPlan;
              return { behavior: 'allow', updatedInput: { ...input, plan: finalPlan } };
            }
            if (result.behavior === 'allow') {
              return {
                behavior: 'allow',
                updatedInput: result.updatedInput ?? input,
                updatedPermissions: result.permissionUpdates,
              };
            }
            return { behavior: 'deny', message: result.reason ?? 'denied by user' };
          } catch (err) {
            this.logger.warn('onApprovalRequest threw — denying', {
              sessionId: opts.sessionId,
              toolName,
              error: (err as Error).message,
            });
            return { behavior: 'deny', message: 'approval request failed' };
          }
        }
      : undefined;

    const getOAuthToken: (() => Promise<string | null>) | undefined =
      this.onOAuthRefresh && opts.env.CLAUDE_CODE_OAUTH_TOKEN
        ? async () => {
            if (!sessionRef?.attachedNotify) {
              this.logger.warn('getOAuthToken fired without attached client — returning null', {
                sessionId: opts.sessionId,
              });
              return null;
            }
            try {
              const result = await this.onOAuthRefresh!(opts.sessionId, {
                sessionId: opts.sessionId,
              });
              return result.token ?? null;
            } catch (err) {
              this.logger.warn('onOAuthRefresh failed — returning null', {
                sessionId: opts.sessionId,
                error: (err as Error).message,
              });
              return null;
            }
          }
        : undefined;

    const resolveSubagentModelAccess = this.onSubagentModelAccessRequest
      ? async (toolName: string, toolInput: unknown): Promise<SubagentModelAccessResult & { model?: string }> => {
          const model = effectiveSubagentModel(
            opts.env.CLAUDE_CODE_SUBAGENT_MODEL,
            toolName,
            toolInput,
          );
          if (!model) return { status: 'unknown' };
          try {
            const result = await this.onSubagentModelAccessRequest!(opts.sessionId, {
              sessionId: opts.sessionId,
              model,
            });
            return { ...result, model };
          } catch (err) {
            this.logger.warn('subagent model access preflight unavailable — allowing', {
              sessionId: opts.sessionId,
              model,
              error: (err as Error).message,
            });
            return { status: 'unknown', model };
          }
        }
      : undefined;

    const hooks = createToolGuardHooks(
      opts.toolGuards,
      opts.allowedTools,
      resolveSubagentModelAccess,
      () => sessionRef?.toolGuardSelectionText ?? '',
      () => sessionRef?.toolGuardMcpServerNames ?? EMPTY_MCP_SERVER_NAMES,
      (toolName, guard) => {
        this.logger.warn('tool denied by host routing guard', {
          sessionId: opts.sessionId,
          toolName,
          toolNamePrefix: guard.toolNamePrefix,
          invocation: guard.invocation,
        });
      },
    );

    const sdkOpts: SdkQueryFactoryOptions = {
      inputStream: inputQueue,
      cwd: opts.cwd,
      model: opts.model,
      env: opts.env,
      ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
      ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : { permissionMode: 'acceptEdits' }),
      ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.additionalDirectories ? { additionalDirectories: opts.additionalDirectories } : {}),
      ...(opts.allowedTools ? { allowedTools: opts.allowedTools } : {}),
      ...(opts.disallowedTools ? { disallowedTools: opts.disallowedTools } : {}),
      ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      ...(opts.resumeSdkSessionId ? { resume: opts.resumeSdkSessionId } : {}),
      ...(opts.extraOptions ? { extraOptions: opts.extraOptions } : {}),
      hooks,
      ...(canUseTool ? { canUseTool } : {}),
      ...(getOAuthToken ? { getOAuthToken } : {}),
    };
    const query = this.factory(sdkOpts);
    const hostMcpServerNames = new Set(Object.keys(opts.mcpServers ?? {}));
    const session: SessionState = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      model: opts.model,
      inputQueue,
      query,
      nextSeq: 1,
      lastSeq: 0,
      startedAt: new Date().toISOString(),
      lastEventAt: null,
      sdkSessionId: null,
      alive: true,
      toolGuardSelectionText: '',
      toolGuardTurnActive: false,
      toolGuardMcpServerNames: hostMcpServerNames,
      toolGuardHostMcpServerNames: hostMcpServerNames,
      attachedNotify: null,
      buffer: [],
      bufferCapacity: this.bufferCapacity,
      bufferFirstSeq: 1,
    };
    sessionRef = session;
    this.sessions.set(opts.sessionId, session);
    this.startConsumeLoop(session);
    this.logger.info('session created', { sessionId: opts.sessionId, model: opts.model });
    return session;
  }

  get(sessionId: string): SessionState {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw makeRegistryError('SESSION_NOT_FOUND', `session ${sessionId} not found`);
    }
    return s;
  }

  list(): SessionListEntry[] {
    const out: SessionListEntry[] = [];
    for (const s of this.sessions.values()) {
      out.push(this.sessionToListEntry(s));
    }
    return out;
  }

  private sessionToListEntry(s: SessionState): SessionListEntry {
    return {
      sessionId: s.sessionId,
      ...(s.sdkSessionId ? { sdkSessionId: s.sdkSessionId } : {}),
      cwd: s.cwd,
      model: s.model,
      lastSeq: s.lastSeq,
      alive: s.alive,
      startedAt: s.startedAt,
      lastEventAt: s.lastEventAt,
    };
  }

  sendMessage(sessionId: string, message: unknown): void {
    const s = this.get(sessionId);
    if (!s.alive) {
      throw makeRegistryError('SESSION_NOT_FOUND', `session ${sessionId} is no longer alive`);
    }
    if (s.killing) {
      throw makeRegistryError(
        'SESSION_KILL_PENDING',
        `session ${sessionId} is being killed (input closed) — retry shortly or start a fresh query`,
      );
    }
    const accepted = s.inputQueue.push(message);
    if (!accepted) {
      throw makeRegistryError(
        'SESSION_NOT_FOUND',
        `session ${sessionId} input is closed`,
      );
    }
    const userText = extractUserMessageText(message);
    s.toolGuardSelectionText = s.toolGuardTurnActive
      ? [s.toolGuardSelectionText, userText].filter(Boolean).join('\n')
      : userText;
    s.toolGuardTurnActive = true;
  }

  async setModel(sessionId: string, model: string): Promise<void> {
    const s = this.get(sessionId);
    await s.query.setModel(model);
    s.model = model;
  }

  async setPermissionMode(sessionId: string, mode: string): Promise<void> {
    const s = this.get(sessionId);
    await s.query.setPermissionMode(mode);
  }

  async applyFlagSettings(sessionId: string, settings: Record<string, unknown>): Promise<void> {
    const s = this.get(sessionId);
    await s.query.applyFlagSettings(settings);
  }

  async getContextUsage(sessionId: string): Promise<unknown> {
    const s = this.get(sessionId);
    if (!s.query.getContextUsage) {
      throw makeRegistryError('SDK_ERROR', 'query.getContextUsage is not supported by this SDK');
    }
    return s.query.getContextUsage();
  }

  async interrupt(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    await s.query.interrupt();
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const s = this.get(sessionId);
    if (!s.query.stopTask) {
      throw makeRegistryError('SDK_ERROR', 'query.stopTask is not supported by this SDK');
    }
    await s.query.stopTask(taskId);
  }

  async close(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (!s.alive) return;
    s.alive = false;
    try {
      await s.query.interrupt();
    } catch (err) {
      this.logger.warn('query interrupt during close threw', {
        sessionId,
        error: (err as Error).message,
      });
    }
    s.inputQueue.end();
  }

  async kill(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (!s.alive) {
      this.sessions.delete(sessionId);
      return;
    }
    s.killing = true;
    try {
      await s.query.interrupt();
    } catch (err) {
      this.logger.warn('query interrupt during kill threw', {
        sessionId,
        error: (err as Error).message,
      });
    }
    s.inputQueue.end();
    if (s.consumeLoopDone) {
      const settled = await raceWithTimeout(s.consumeLoopDone, this.killSettleWatchdogMs);
      if (!settled) {
        if (typeof s.query.close === 'function') {
          this.logger.warn('consume loop ignored interrupt during kill — escalating to query.close()', {
            sessionId,
            watchdogMs: this.killSettleWatchdogMs,
          });
          try {
            s.query.close();
          } catch (err) {
            this.logger.warn('query.close during kill escalation threw', {
              sessionId,
              error: (err as Error).message,
            });
          }
          const settledAfterClose = await raceWithTimeout(s.consumeLoopDone, this.killCloseGraceMs);
          if (settledAfterClose) return;
        }
        throw makeRegistryError(
          'SESSION_KILL_TIMEOUT',
          `SESSION_KILL_TIMEOUT: session ${sessionId} consume loop did not exit after kill ` +
            `(watchdog ${this.killSettleWatchdogMs}ms` +
            `${typeof s.query.close === 'function' ? ` + close grace ${this.killCloseGraceMs}ms` : ''}) — ` +
            `restart the cc-mgr daemon to recover; refusing to report it as exited ` +
            `while the old loop may still be running`,
        );
      }
    }
  }

  attach(
    sessionId: string,
    notify: AttachedNotify,
    opts: { sinceSeq?: number } = {},
  ): { currentSeq: number; alive: boolean; replayedCount: number; replayLossy: boolean } {
    const s = this.get(sessionId);
    if (s.attachedNotify && s.attachedNotify !== notify) {
      const replacedNotify = s.attachedNotify;
      s.attachedNotify = notify;
      try {
        const replacedMsg: ClientReplacedNotification = {
          sessionId,
          reason: 'another-client-attached',
        };
        replacedNotify('replaced', replacedMsg);
      } catch (err) {
        this.logger.warn('failed to notify replaced client', {
          sessionId,
          error: (err as Error).message,
        });
      }
    } else {
      s.attachedNotify = notify;
    }
    let replayedCount = 0;
    let replayLossy = false;
    if (opts.sinceSeq !== undefined && s.buffer.length > 0) {
      if (opts.sinceSeq < s.bufferFirstSeq - 1) {
        replayLossy = true;
      }
      for (const ev of s.buffer) {
        if (ev.seq <= opts.sinceSeq) continue;
        const notification: QueryEventNotification = {
          sessionId,
          seq: ev.seq,
          ts: ev.ts,
          message: ev.message,
        };
        try {
          notify('event', notification);
          replayedCount++;
        } catch (err) {
          this.logger.warn('replay event throw', {
            sessionId,
            seq: ev.seq,
            error: (err as Error).message,
          });
        }
      }
    }
    return { currentSeq: s.lastSeq, alive: s.alive, replayedCount, replayLossy };
  }

  detachIfCurrent(sessionId: string, notify: AttachedNotify): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.attachedNotify === notify) {
      s.attachedNotify = null;
    }
  }

  detachAll(notify: AttachedNotify): void {
    for (const s of this.sessions.values()) {
      if (s.attachedNotify === notify) {
        s.attachedNotify = null;
      }
    }
  }

  shutdownAll(detail?: string): void {
    for (const s of this.sessions.values()) {
      const wasAlive = s.alive;
      s.alive = false;
      if (wasAlive) {
        this.notifyClosed(s, 'killed', detail ?? 'daemon shutting down');
      }
    }
  }

  private startConsumeLoop(session: SessionState): void {
    session.consumeLoopDone = (async (): Promise<void> => {
      try {
        for await (const message of session.query) {
          if (isSdkInitMessage(message)) {
            await this.refreshToolGuardMcpServerNames(session);
          }
          this.recordEvent(session, message);
        }
        session.alive = false;
        this.notifyClosed(session, 'completed');
      } catch (err) {
        session.alive = false;
        this.logger.warn('session consume loop threw', {
          sessionId: session.sessionId,
          error: (err as Error).message,
        });
        this.notifyClosed(session, 'error', (err as Error).message);
      }
    })();
    session.consumeLoopDone.catch(() => undefined);
  }

  private recordEvent(session: SessionState, message: unknown): void {
    const seq = session.nextSeq++;
    session.lastSeq = seq;
    const ts = new Date().toISOString();
    session.lastEventAt = ts;

    if (!session.sdkSessionId && isSdkInitMessage(message)) {
      session.sdkSessionId = message.session_id;
    }
    if (isSdkTurnResult(message)) {
      session.toolGuardTurnActive = false;
    }

    session.buffer.push({ seq, ts, message });
    if (session.buffer.length > session.bufferCapacity) {
      const dropped = session.buffer.shift();
      if (dropped) {
        session.bufferFirstSeq = dropped.seq + 1;
      }
    }

    const notification: QueryEventNotification = {
      sessionId: session.sessionId,
      seq,
      ts,
      message,
    };
    if (session.attachedNotify) {
      try {
        session.attachedNotify('event', notification);
      } catch (err) {
        this.logger.warn('attachedNotify event threw', {
          sessionId: session.sessionId,
          seq,
          error: (err as Error).message,
        });
      }
    }
  }

  private async refreshToolGuardMcpServerNames(session: SessionState): Promise<void> {
    const fallbackNames = new Set(session.toolGuardHostMcpServerNames);
    if (!session.query.mcpServerStatus) {
      session.toolGuardMcpServerNames = fallbackNames;
      return;
    }
    try {
      const statuses = await session.query.mcpServerStatus();
      const connectedNonHarnessNames = new Set<string>();
      for (const server of statuses) {
        if (
          server.status === 'connected' &&
          typeof server.name === 'string' &&
          server.name.length > 0 &&
          (
            session.toolGuardHostMcpServerNames.has(server.name) ||
            isUserSettingsMcpScope(server.scope)
          )
        ) {
          connectedNonHarnessNames.add(server.name);
        }
      }
      session.toolGuardMcpServerNames = connectedNonHarnessNames;
      return;
    } catch (error) {
      this.logger.warn('failed to read scoped MCP status for tool guards', {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    session.toolGuardMcpServerNames = fallbackNames;
  }

  private notifyClosed(session: SessionState, reason: SessionClosedNotification['reason'], detail?: string): void {
    if (session.attachedNotify) {
      try {
        const n: SessionClosedNotification = {
          sessionId: session.sessionId,
          reason,
          ...(detail ? { detail } : {}),
        };
        session.attachedNotify('closed', n);
      } catch (err) {
        this.logger.warn('attachedNotify closed threw', {
          sessionId: session.sessionId,
          error: (err as Error).message,
        });
      }
    }
    setTimeout(() => {
      const current = this.sessions.get(session.sessionId);
      if (current === session && !current.alive) {
        this.sessions.delete(session.sessionId);
        session.buffer.length = 0;
      }
    }, 60_000);
  }
}

interface RegistryError extends Error {
  code:
    | 'SESSION_NOT_FOUND'
    | 'SESSION_ALREADY_EXISTS'
    | 'SESSION_KILL_PENDING'
    | 'SESSION_KILL_TIMEOUT'
    | 'SDK_ERROR';
}

function makeRegistryError(code: RegistryError['code'], message: string): RegistryError {
  const err = new Error(message) as RegistryError;
  err.code = code;
  return err;
}

function raceWithTimeout(p: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    p.then(() => true),
    new Promise<false>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

function isSdkInitMessage(msg: unknown): msg is {
  type: 'system';
  subtype: 'init';
  session_id: string;
  mcp_servers?: Array<{ name?: unknown; status?: unknown }>;
} {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return m.type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string';
}

function isSdkTurnResult(msg: unknown): boolean {
  if (typeof msg !== 'object' || msg === null) return false;
  return (msg as Record<string, unknown>).type === 'result';
}

function extractUserMessageText(message: unknown): string {
  if (typeof message !== 'object' || message === null) return '';
  const envelope = message as Record<string, unknown>;
  if (typeof envelope.text === 'string') return envelope.text;
  if (typeof envelope.message !== 'object' || envelope.message === null) return '';
  const content = (envelope.message as Record<string, unknown>).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>).type === 'text' &&
        typeof (block as Record<string, unknown>).text === 'string'
      ) {
        return [(block as Record<string, unknown>).text as string];
      }
      return [];
    })
    .join('\n');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExplicitSelector(text: string, selector: string): boolean {
  const normalizedSelector = selector.trim();
  if (!normalizedSelector) return false;
  if (normalizedSelector.startsWith('$')) {
    return new RegExp(
      `(^|[^A-Za-z0-9_:-])${escapeRegExp(normalizedSelector)}(?![A-Za-z0-9_:-])`,
      'iu',
    ).test(text);
  }
  if (normalizedSelector.startsWith('/')) {
    return new RegExp(
      `(^|\\s)${escapeRegExp(normalizedSelector)}(?=$|\\s|[.,!?;:，。！？；：])`,
      'iu',
    ).test(text);
  }
  return false;
}

function toolGuardSelectionAddedByPlanEdit(
  toolGuards: readonly QueryToolGuard[] | undefined,
  originalPlan: string,
  editedPlan: string | undefined,
): string {
  if (editedPlan === undefined || editedPlan === originalPlan) return '';
  const added = new Set<string>();
  for (const guard of toolGuards ?? []) {
    if (guard.invocation !== 'explicit-only') continue;
    const selectors = guard.explicitSelectors ?? [];
    for (const selector of selectors) {
      if (
        !matchesExplicitSelector(originalPlan, selector) &&
        matchesExplicitSelector(editedPlan, selector)
      ) {
        added.add(selector.trim());
      }
    }
  }
  return [...added].filter(Boolean).join('\n');
}

const EMPTY_MCP_SERVER_NAMES: ReadonlySet<string> = new Set();

function isUserSettingsMcpScope(scope: unknown): boolean {
  return scope === 'user' || scope === 'project' || scope === 'local';
}

function claudeMcpToolPrefix(serverId: string): string {
  return `mcp__${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
}

function hasToolGuardMcpPrefixCollision(
  guard: QueryToolGuard,
  mcpServerNames: ReadonlySet<string>,
): boolean {
  if (guard.invocation === 'root-only') return false;
  if (!guard.sourceServerId) return false;
  for (const serverId of mcpServerNames) {
    if (claudeMcpToolPrefix(serverId) === guard.toolNamePrefix) return true;
  }
  return false;
}

function findDeniedToolGuard(
  toolGuards: readonly QueryToolGuard[] | undefined,
  toolName: string,
  selectionText: string,
  mcpServerNames: ReadonlySet<string>,
  agentId?: string,
): QueryToolGuard | undefined {
  const guard = toolGuards?.find(
    (candidate) =>
      (candidate.invocation === 'root-only'
        ? toolName === candidate.toolNamePrefix
        : toolName.startsWith(candidate.toolNamePrefix)) &&
      !hasToolGuardMcpPrefixCollision(candidate, mcpServerNames),
  );
  if (!guard || guard.invocation === 'auto') return undefined;
  if (guard.invocation === 'root-only') {
    return typeof agentId === 'string' && agentId.length > 0 ? guard : undefined;
  }
  if (
    guard.invocation === 'explicit-only' &&
    guard.explicitSelectors?.some((selector) =>
      matchesExplicitSelector(selectionText, selector),
    )
  ) {
    return undefined;
  }
  return guard;
}

function normalizeSubagentModel(model: string): string {
  const normalized = model.trim().toLowerCase();
  return normalized.endsWith('[1m]')
    ? normalized.slice(0, -'[1m]'.length)
    : normalized;
}

function effectiveSubagentModel(
  forcedModel: string | undefined,
  toolName: string,
  toolInput: unknown,
): string | undefined {
  if (toolName !== 'Agent' && toolName !== 'Task') return undefined;
  const input = typeof toolInput === 'object' && toolInput !== null
    ? toolInput as Record<string, unknown>
    : {};
  const requested = typeof input.model === 'string' ? input.model : '';
  const effectiveModel = normalizeSubagentModel(forcedModel ?? requested);
  return !effectiveModel || effectiveModel === 'inherit' ? undefined : effectiveModel;
}

function subagentModelDenialReason(model: string): string {
  return `Subagent model "${model}" is not available from the current account and provider. Choose an available model, or remove the unavailable override from the Agent call or Subagent Model setting.`;
}

function createToolGuardHooks(
  toolGuards: readonly QueryToolGuard[] | undefined,
  allowedTools: readonly string[] | undefined,
  resolveSubagentModelAccess: ((
    toolName: string,
    toolInput: unknown,
  ) => Promise<SubagentModelAccessResult & { model?: string }>) | undefined,
  getSelectionText: () => string,
  getMcpServerNames: () => ReadonlySet<string>,
  onDeny: (toolName: string, guard: QueryToolGuard) => void,
): SdkHooks {
  const guardTool: SdkHookCallback = async (rawInput) => {
    if (typeof rawInput !== 'object' || rawInput === null) return { continue: true };
    const input = rawInput as Record<string, unknown>;
    if (input.hook_event_name !== 'PreToolUse' || typeof input.tool_name !== 'string') {
      return { continue: true };
    }
    const toolName = input.tool_name;
    const modelAccess = await resolveSubagentModelAccess?.(toolName, input.tool_input);
    if (modelAccess?.status === 'denied' && modelAccess.model) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: modelAccess.reason?.trim()
            || subagentModelDenialReason(modelAccess.model),
        },
      };
    }
    const guard = findDeniedToolGuard(
      toolGuards,
      toolName,
      getSelectionText(),
      getMcpServerNames(),
      typeof input.agent_id === 'string' ? input.agent_id : undefined,
    );
    if (!guard) {
      if (input.permission_mode === 'plan' && (
        toolName === 'Bash' || toolName === 'PowerShell'
        || (toolName.startsWith('mcp__') && !allowedTools?.includes(toolName))
      )) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: 'Cindy checks this tool against the active Plan turn.',
          },
        };
      }
      return { continue: true };
    }

    onDeny(toolName, guard);
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          guard.denialMessage ?? 'This downstream tool source was not selected.',
      },
    };
  };

  return {
    PreToolUse: [{ hooks: [guardTool] }],
  };
}
