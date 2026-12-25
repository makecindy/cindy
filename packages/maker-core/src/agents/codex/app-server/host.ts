import type { McpAuthLogin } from '../../shared/mcp-auth.js';
import { randomUUID } from 'node:crypto';

import type { Logger } from '../../../interfaces/logger.js';
import type { CodexNativeRequestCatalog, CodexSessionMcpConfigInput, CodexSubagentRoutingProfile } from '../../base-agent.js';
import { AppServerClient, AppServerResponseError, type OversizedNotification, type RequestProgressDeadline } from './client.js';
import { CODEX_EXTERNAL_AUTH_REFRESH, CodexExternalAuthSession, assertCodexEphemeralAuth, type CodexExternalAuth } from './external-auth.js';
import type { CodexResponseTiming } from './response-timing.js';
import type { Transport } from './transport.js';
import {
  Method,
  type ClientInfo,
  type CommandExecutionRequestApprovalParams,
  type CommandExecutionRequestApprovalResponse,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type ErrorNotification,
  type FileChangeRequestApprovalParams,
  type FileChangeRequestApprovalResponse,
  type McpServerElicitationRequestParams,
  type McpServerElicitationRequestResponse,
  type CodexMcpServerStatusListResponse,
  type PermissionsRequestApprovalParams,
  type PermissionsRequestApprovalResponse,
  type ServerRequestResolvedNotification,
  type ToolRequestUserInputParams,
  type ToolRequestUserInputResponse,
  type InitializeCapabilities,
  type InitializeResponse,
  type ItemCompletedNotification,
  type ItemStartedNotification,
  type ItemUpdatedNotification,
  type JsonRpcId,
  type ThreadStartedNotification,
  type ThreadTokenUsageUpdatedNotification,
  type ThreadUnsubscribeResponse,
  type TurnPlanUpdatedNotification,
  type TurnCompletedNotification,
  type TurnDiffUpdatedNotification,
  type TurnStartedNotification,
  type TurnStatus,
  type ReasoningSummaryTextDeltaNotification,
  type ReasoningSummaryPartAddedNotification,
  type ReasoningTextDeltaNotification,
  type ReasoningEffort,
  type AccountRateLimitsUpdatedNotification,
  type AgentMessageDeltaNotification,
  type ThreadStatusChangedNotification,
  type ThreadSettingsUpdatedNotification,
  type ItemGuardianApprovalReviewStartedNotification,
  type ItemGuardianApprovalReviewCompletedNotification,
  type GuardianWarningNotification,
  type WarningNotification,
  type McpServerStartupStatusNotification,
  type McpServerOauthLoginResponse,
  type McpServerOauthLoginCompletedNotification,
} from './protocol.js';

const MCP_STARTUP_STATUS_METHOD = 'mcpServer/startupStatus/updated';
const MCP_LOGIN_COMPLETED_METHOD = 'mcpServer/oauthLogin/completed';

const SUBSCRIBED_METHODS = [
  'thread/started',
  'turn/started',
  'turn/completed',
  'turn/diff/updated',
  'thread/tokenUsage/updated',
  'item/started',
  'item/updated',
  'item/completed',
  'item/agentMessage/delta',
  'turn/plan/updated',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'account/rateLimits/updated',
  MCP_STARTUP_STATUS_METHOD,
  'thread/status/changed',
  'thread/settings/updated',
  'serverRequest/resolved',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'guardianWarning',
  'turn/moderationMetadata',
  'warning',
  'error',
] as const;

const NOTIFICATIONS_TO_OPT_OUT = [
  'item/plan/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'remoteControl/status/changed',
  'item/commandExecution/terminalInteraction',
];

const DEFAULT_THREAD_UNSUBSCRIBE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BUFFERED_NOTIFICATIONS_PER_THREAD = 512;
const DEFAULT_MAX_BUFFERED_THREADS = 128;

const TURN_STATUSES: ReadonlySet<string> = new Set<TurnStatus>(['completed', 'interrupted', 'failed', 'inProgress']);

export const ITEM_OMITTED_METHOD = 'cindy/item/omitted';

export const RESPONSE_TIMING_METHOD = 'cindy/response/timing';

export interface ItemOmittedParams {
  threadId: string;
  turnId: string;
  phase: 'started' | 'updated' | 'completed';
  item: { id?: string; type?: string; status?: string };
}

function extractThreadId(method: string, params: unknown): string | null {
  if (!params || typeof params !== 'object') return null;
  if (method === 'thread/started') {
    const t = (params as { thread?: { id?: unknown } }).thread;
    return typeof t?.id === 'string' ? t.id : null;
  }
  const tid = (params as { threadId?: unknown }).threadId;
  return typeof tid === 'string' ? tid : null;
}

export interface ThreadEventHandlers {
  threadStarted?: (params: ThreadStartedNotification['params']) => void;
  descendantThreadStarted?: (params: ThreadStartedNotification['params']) => void;
  descendantNotification?: (childThreadId: string, method: string, params: unknown) => void;
  turnStarted?: (params: TurnStartedNotification['params']) => void;
  turnCompleted?: (params: TurnCompletedNotification['params']) => void;
  turnDiffUpdated?: (params: TurnDiffUpdatedNotification['params']) => void;
  tokenUsageUpdated?: (params: ThreadTokenUsageUpdatedNotification['params']) => void;
  itemStarted?: (params: ItemStartedNotification['params']) => void;
  mcpServerStartupStatus?: (params: McpServerStartupStatusNotification['params']) => void;
  itemUpdated?: (params: ItemUpdatedNotification['params']) => void;
  itemCompleted?: (params: ItemCompletedNotification['params']) => void;
  itemOmitted?: (params: ItemOmittedParams) => void;
  responseCompleted?: (params: { threadId: string; turnId: string }) => void;
  responseTiming?: (params: CodexResponseTiming) => void;
  agentMessageDelta?: (params: AgentMessageDeltaNotification['params']) => void;
  turnPlanUpdated?: (params: TurnPlanUpdatedNotification['params']) => void;
  reasoningSummaryTextDelta?: (params: ReasoningSummaryTextDeltaNotification['params']) => void;
  reasoningSummaryPartAdded?: (params: ReasoningSummaryPartAddedNotification['params']) => void;
  reasoningTextDelta?: (params: ReasoningTextDeltaNotification['params']) => void;
  accountRateLimitsUpdated?: (params: AccountRateLimitsUpdatedNotification['params']) => void;
  threadStatusChanged?: (params: ThreadStatusChangedNotification['params']) => void;
  threadSettingsUpdated?: (params: ThreadSettingsUpdatedNotification['params']) => void;
  serverRequestResolved?: (params: ServerRequestResolvedNotification['params']) => void;
  autoApprovalReviewStarted?: (params: ItemGuardianApprovalReviewStartedNotification) => void;
  autoApprovalReviewCompleted?: (params: ItemGuardianApprovalReviewCompletedNotification) => void;
  guardianWarning?: (params: GuardianWarningNotification) => void;
  warning?: (params: WarningNotification['params']) => void;
  error?: (params: ErrorNotification['params']) => void;
  hostForcedRetire?: (signal: { reason: string }) => void;

  commandExecutionApproval?: (
    params: CommandExecutionRequestApprovalParams,
    meta?: ServerRequestMeta,
  ) => Promise<CommandExecutionRequestApprovalResponse>;
  fileChangeApproval?: (
    params: FileChangeRequestApprovalParams,
    meta?: ServerRequestMeta,
  ) => Promise<FileChangeRequestApprovalResponse>;
  mcpServerElicitation?: (
    params: McpServerElicitationRequestParams,
    meta?: ServerRequestMeta,
  ) => Promise<McpServerElicitationRequestResponse>;
  permissionsApproval?: (
    params: PermissionsRequestApprovalParams,
    meta?: ServerRequestMeta,
  ) => Promise<PermissionsRequestApprovalResponse>;
  requestUserInput?: (
    params: ToolRequestUserInputParams,
    meta: ServerRequestMeta,
  ) => Promise<ToolRequestUserInputResponse>;
  dynamicToolCall?: (
    params: DynamicToolCallParams,
    meta: ServerRequestMeta,
  ) => Promise<DynamicToolCallResponse>;
}

export interface ServerRequestMeta {
  requestId: JsonRpcId;
}

export interface ThreadSubscription {
  release(): Promise<void>;
}

export interface AppServerHostOptions {
  prepareNativeRequestCatalog?: () => Promise<CodexNativeRequestCatalog>;
  externalAuth?: CodexExternalAuth;
  requireEphemeralAuth?: boolean;
  createTransport: (modelProvider?: string, catalogArgs?: string[]) => Transport;
  supportsModelProviderSelection?: boolean;
  defaultModelProviderId?: string;
  logger: Logger;
  clientInfo: ClientInfo;
  notificationBufferTtlMs?: number;
  maxBufferedNotificationsPerThread?: number;
  maxBufferedThreads?: number;
  threadUnsubscribeTimeoutMs?: number;
  onAuthInvalidated?: (
    reason: string,
    context?: { credentialGeneration?: string | null },
  ) => void;
  captureCredentialGeneration?: () => string | null;
  codexProxyActive?: boolean;
  codexBrowserUseAvailable?: boolean;
  codexBrowserUseVersion?: string;
  codexBrowserUseStartupTimeoutMs?: number;
  remoteCompactionProviderId?: string;
  cindyRemoteCompactionProviderId?: string;
  localCompactionProviderId?: string;
  contextProviderModels?: readonly string[];
  codexCustomProviderRoutes?: Array<{
    providerId: string;
    modelProviderId: string;
    capabilities: Readonly<Record<string, boolean | undefined>>;
    responseModels: readonly string[];
  }>;
  buildSessionMcpConfig?: (
    sessionInstanceId: string,
    session?: CodexSessionMcpConfigInput,
  ) => Record<string, unknown>;
  subagentModelFallback?: string;
  subagentRoute?: {
    providerId: string;
    catalogModel: string;
    reasoningEffort?: ReasoningEffort | null;
  };
  smartSubagentRoutes?: Array<{
    providerId: string;
    catalogModel: string;
    reasoningEffort?: ReasoningEffort | null;
  }>;
  codexSubagentRoutingSignature?: string;
  getSubagentIdentity?: (childThreadId: string) => {
    model: string;
    reasoningEffort?: string;
  } | undefined;
  codexOpenAiWebSocketsEnabled?: boolean;
  codexSubagentRoutingProfile?: CodexSubagentRoutingProfile;
  onRetired?: () => void | Promise<void>;
}

interface BufferedNotification {
  method: string;
  params: unknown;
  ts: number;
}

export class CodexNativeInitializationStoppedError extends Error {}

interface ThreadResumeClaim {
  owner: object;
  previous?: ThreadResumeClaim;
  phase: 'preparing' | 'pending' | 'ready' | 'active' | 'rejected' | 'uncertain';
  release?: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
    state: 'waiting' | 'running' | 'done' | 'failed';
    deadlineAt: number;
  };
}

type ThreadResumeOwnership = (() => boolean) & { owner?: object };

export class AppServerHost {
  private readonly mcpLoginWaiters = new Map<string, (success: boolean) => void>();
  private readonly completedMcpLogins = new Map<string, boolean>();
  private readonly externalAuth: CodexExternalAuthSession | undefined;
  private readonly connectionId = randomUUID();
  private readonly logger: Logger;
  private readonly bufferTtlMs: number;
  private readonly maxBufferedNotificationsPerThread: number;
  private readonly maxBufferedThreads: number;
  private readonly threadUnsubscribeTimeoutMs: number;

  private client: AppServerClient | null = null;
  private readonly writerCandidates = new WeakSet<AppServerClient>();
  private startPromise: Promise<InitializeResponse> | null = null;
  private modelProvider: string | undefined;
  private nativeRequestCatalog?: { client: AppServerClient; catalog: CodexNativeRequestCatalog };
  private nativeInitializationEpoch = 0;

  private readonly subscribers = new Map<string, ThreadEventHandlers>();
  private readonly threadResumeOwners = new Map<string, ThreadResumeClaim>();
  private readonly threadOwnerCleanupProofs = new Map<object, { promise: Promise<void>; resolve: () => void }>();
  private readonly releasedThreadOwners = new WeakSet<object>();
  private readonly lineageRoots = new Map<string, string>();
  private readonly pendingLineage = new Map<
    string,
    { parentThreadId: string; rootThreadId: string }
  >();
  private readonly threadHandlerWaiters = new Map<string, Set<() => void>>();
  private readonly mcpToolAvailability = new Map<string, Promise<boolean>>();
  private readonly buffered = new Map<string, BufferedNotification[]>();
  private readonly bufferedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private replayingDescendantLineage = false;
  private readonly lastAccountRateLimits = new Map<string, AccountRateLimitsUpdatedNotification['params']>();
  private lastIdlessAccountRateLimits: AccountRateLimitsUpdatedNotification['params'] | null = null;
  private lastFannedOutRateLimitsKey: string | null = null;

  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private retired = false;
  private retirementPromise: Promise<void> | null = null;
  private inFlightRequests = 0;

  constructor(private readonly opts: AppServerHostOptions) {
    this.externalAuth = opts.externalAuth ? new CodexExternalAuthSession(opts.externalAuth) : undefined;
    if (typeof opts.createTransport !== 'function') {
      throw new Error('AppServerHost: createTransport factory is required');
    }
    this.logger = opts.logger.child('codex-app-server-host');
    this.bufferTtlMs = opts.notificationBufferTtlMs ?? 5_000;
    this.maxBufferedNotificationsPerThread = Math.max(
      1,
      opts.maxBufferedNotificationsPerThread ?? DEFAULT_MAX_BUFFERED_NOTIFICATIONS_PER_THREAD,
    );
    this.maxBufferedThreads = Math.max(
      1,
      opts.maxBufferedThreads ?? DEFAULT_MAX_BUFFERED_THREADS,
    );
    this.threadUnsubscribeTimeoutMs =
      opts.threadUnsubscribeTimeoutMs ?? DEFAULT_THREAD_UNSUBSCRIBE_TIMEOUT_MS;
  }

  isCodexProxyActive(): boolean {
    return this.opts.codexProxyActive === true;
  }

  getNativeRequestCatalog(): CodexNativeRequestCatalog {
    const binding = this.nativeRequestCatalog;
    return binding && binding.client === this.client && !this.shuttingDown
      ? binding.catalog : { kind: 'unconfirmed' };
  }

  getDefaultModelProviderId(): string | undefined {
    return this.opts.defaultModelProviderId;
  }

  isCodexBrowserUseAvailable(): boolean {
    return this.opts.codexBrowserUseAvailable === true;
  }

  getCodexBrowserUseVersion(): string | null {
    return this.opts.codexBrowserUseVersion ?? null;
  }

  waitForMcpTool(
    serverName: string,
    toolName: string,
    opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<boolean> {
    const key = `${serverName}\0${toolName}`;
    const cached = this.mcpToolAvailability.get(key);
    if (cached) return cached;
    const probe = this.probeMcpTool(
      serverName,
      toolName,
      opts.timeoutMs ?? this.opts.codexBrowserUseStartupTimeoutMs ?? 10_000,
      opts.pollIntervalMs ?? 100,
    );
    this.mcpToolAvailability.set(key, probe);
    void probe.then((available) => {
      if (!available && this.mcpToolAvailability.get(key) === probe) {
        this.mcpToolAvailability.delete(key);
      }
    });
    return probe;
  }

  private async probeMcpTool(
    serverName: string,
    toolName: string,
    timeoutMs: number,
    pollIntervalMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    try {
      while (!this.shuttingDown && Date.now() < deadline) {
        let cursor: string | null = null;
        do {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return false;
          const response: CodexMcpServerStatusListResponse =
            await this.request<CodexMcpServerStatusListResponse>(
              Method.McpServerStatusList,
              { cursor, limit: 100, detail: 'toolsAndAuthOnly', threadId: null },
              { timeoutMs: remaining },
            );
          const server = response.data.find((entry) => entry.name === serverName);
          if (server && Object.hasOwn(server.tools, toolName)) return true;
          cursor = response.nextCursor;
        } while (cursor !== null);
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(pollIntervalMs, remaining));
        });
      }
    } catch (error) {
      this.logger.warn('MCP tool readiness probe failed', {
        serverName,
        toolName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }

  getRemoteCompactionProviderId(): string | null {
    return this.opts.remoteCompactionProviderId ?? null;
  }

  getLocalCompactionProviderId(): string | null {
    return this.opts.localCompactionProviderId ?? null;
  }

  getCindyRemoteCompactionProviderId(): string | null {
    return this.opts.cindyRemoteCompactionProviderId ?? null;
  }

  getContextProviderModels(): readonly string[] | undefined {
    return this.opts.contextProviderModels;
  }

  getCustomProviderModelProviderId(
    providerId: string | null | undefined,
    model: string | null | undefined,
  ): string | null {
    if (!providerId || !model) return null;
    const route = this.opts.codexCustomProviderRoutes?.find(
      (candidate) => candidate.providerId === providerId,
    );
    return route?.responseModels.includes(model) ? route.modelProviderId : null;
  }

  getCustomProviderThreadPolicy(
    providerId: string | null | undefined,
    model: string | null | undefined,
  ): {
    dynamicIdentity: boolean;
    disableSubagents: boolean;
    disableModelOverrides: boolean;
  } {
    const route = providerId && model
      ? this.opts.codexCustomProviderRoutes?.find(
          (candidate) =>
            candidate.providerId === providerId && candidate.responseModels.includes(model),
        )
      : undefined;
    if (!route) {
      return { dynamicIdentity: false, disableSubagents: false, disableModelOverrides: false };
    }
    const child = this.opts.subagentRoute;
    const childCompatible = !child || (
      child.providerId === route.providerId && route.responseModels.includes(child.catalogModel)
    );
    return {
      dynamicIdentity: true,
      disableSubagents: !childCompatible,
      disableModelOverrides: true,
    };
  }

  getSessionMcpConfig(
    sessionInstanceId?: string,
    session?: CodexSessionMcpConfigInput,
  ): Record<string, unknown> {
    if (!sessionInstanceId || !this.opts.buildSessionMcpConfig) return {};
    return this.opts.buildSessionMcpConfig(sessionInstanceId, session);
  }

  getSubagentModelFallback(): string | undefined {
    return this.opts.subagentModelFallback;
  }

  getSubagentRoute(): {
    providerId: string;
    catalogModel: string;
    reasoningEffort?: ReasoningEffort | null;
  } | undefined {
    return this.opts.subagentRoute;
  }

  getSmartSubagentRoutes(): AppServerHostOptions['smartSubagentRoutes'] {
    return this.opts.smartSubagentRoutes;
  }

  getSubagentRoutingSignature(): string | undefined {
    return this.opts.codexSubagentRoutingSignature;
  }

  getObservedSubagentIdentity(childThreadId: string): {
    model: string;
    reasoningEffort?: string;
  } | undefined {
    return this.opts.getSubagentIdentity?.(childThreadId);
  }

  getOpenAiWebSocketsEnabled(): boolean {
    return this.opts.codexOpenAiWebSocketsEnabled !== false;
  }

  getSubagentRoutingProfile(): CodexSubagentRoutingProfile {
    return this.opts.codexSubagentRoutingProfile ?? 'default';
  }

  getConnectionId(): string {
    return this.connectionId;
  }

  ensureStarted(capabilities?: InitializeCapabilities): Promise<InitializeResponse> {
    if (this.retired) {
      return Promise.reject(new Error('AppServerHost: cannot ensureStarted() after retirement'));
    }
    if (this.shuttingDown) {
      if (!this.shutdownPromise) {
        return this.shutdown('recheck failed shutdown before restart', { throwOnTransportError: true })
          .then(() => this.ensureStarted(capabilities));
      }
      return Promise.reject(new Error('AppServerHost: cannot ensureStarted() during shutdown'));
    }
    if (this.startPromise) return this.startPromise;
    const startPromise = this.bootstrap(capabilities).catch(async (err) => {
      if (this.startPromise === startPromise) {
        try {
          await this.shutdown('AppServerHost bootstrap failed', { throwOnTransportError: true });
        } catch (closeError) {
          this.logger.warn('failed to close app-server client after bootstrap failure', {
            error: closeError instanceof Error ? closeError.message : String(closeError),
          });
        }
      }
      throw err;
    });
    this.startPromise = startPromise;
    return startPromise;
  }

  async ensureStartedWithTimeout(timeoutMs: number, label: string): Promise<InitializeResponse> {
    const started = this.ensureStarted();
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        started,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.nativeInitializationEpoch++;
            reject(new Error(`app-server startup (for ${label}) timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      started.catch(() => { });
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async bootstrap(
    capabilities?: InitializeCapabilities,
    nativeAttempt = 0,
    nativeEpoch = this.nativeInitializationEpoch,
  ): Promise<InitializeResponse> {
    let catalog: CodexNativeRequestCatalog = { kind: 'unconfirmed' };
    const client = new AppServerClient({
      createTransport: () => catalog.kind === 'pinned'
        ? this.opts.createTransport(this.modelProvider, catalog.extraArgs)
        : this.opts.createTransport(this.modelProvider),
      logger: this.opts.logger,
      onTransportError: (err) => {
        if (!client.nativeSqliteInitializationFailed()) this.handleTransportError(err);
      },
      onResponseTiming: (timing) => {
        if (this.client === client) this.routeNotification(RESPONSE_TIMING_METHOD, timing);
      },
      onOversizedNotification: (notification) => {
        const handled = this.handleOversizedNotification(notification);
        if (handled) this.writerCandidates.add(client);
        return handled;
      },
      onAuthInvalidated: this.opts.onAuthInvalidated,
      captureCredentialGeneration: this.opts.captureCredentialGeneration,
    });
    this.client = client;
    this.nativeRequestCatalog = undefined;

    if (this.externalAuth) {
      client.setRequestHandler(CODEX_EXTERNAL_AUTH_REFRESH, async (params) => {
        if (this.client !== client || this.shuttingDown || this.retired) {
          throw new Error('Codex account authentication host has retired');
        }
        const request = params as { reason?: unknown; previousAccountId?: unknown } | null;
        if (request?.reason !== 'unauthorized') throw new Error('Unsupported Codex authentication refresh');
        const tokens = await this.externalAuth!.tokens(true, request.previousAccountId);
        if (this.client !== client || this.shuttingDown || this.retired) {
          throw new Error('Codex account authentication host has retired');
        }
        return tokens;
      });
    }

    for (const method of SUBSCRIBED_METHODS) {
      client.onNotification(method, (params) => {
        if (extractThreadId(method, params)) this.writerCandidates.add(client);
        this.routeNotification(method, params);
      });
    }

    client.onNotification(MCP_LOGIN_COMPLETED_METHOD, (params) => {
      if (this.client === client) this.settleMcpLogin(params as McpServerOauthLoginCompletedNotification['params']);
    });

    client.setRequestHandler(Method.CommandExecutionRequestApproval, async (rawParams, meta) => {
      const params = rawParams as CommandExecutionRequestApprovalParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.commandExecutionApproval) {
        this.logger.warn('commandExecution approval without subscriber → decline', {
          threadId: params.threadId,
          itemId: params.itemId,
        });
        return { decision: 'decline' };
      }
      try {
        return await handlers.commandExecutionApproval(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('commandExecutionApproval handler threw → decline', {
          threadId: params.threadId,
          message: (e as Error).message,
        });
        return { decision: 'decline' };
      }
    });

    client.setRequestHandler(Method.FileChangeRequestApproval, async (rawParams, meta) => {
      const params = rawParams as FileChangeRequestApprovalParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.fileChangeApproval) {
        this.logger.warn('fileChange approval without subscriber → decline', {
          threadId: params.threadId,
          itemId: params.itemId,
        });
        return { decision: 'decline' };
      }
      try {
        return await handlers.fileChangeApproval(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('fileChangeApproval handler threw → decline', {
          threadId: params.threadId,
          message: (e as Error).message,
        });
        return { decision: 'decline' };
      }
    });

    client.setRequestHandler(Method.McpServerElicitationRequest, async (rawParams, meta) => {
      const params = rawParams as McpServerElicitationRequestParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.mcpServerElicitation) {
        this.logger.warn('MCP server elicitation without subscriber -> decline', {
          threadId: params.threadId,
          serverName: params.serverName,
        });
        return { action: 'decline', content: null, _meta: null } satisfies McpServerElicitationRequestResponse;
      }
      try {
        return await handlers.mcpServerElicitation(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('mcpServerElicitation handler threw -> decline', {
          threadId: params.threadId,
          serverName: params.serverName,
          message: (e as Error).message,
        });
        return { action: 'decline', content: null, _meta: null } satisfies McpServerElicitationRequestResponse;
      }
    });

    client.setRequestHandler(Method.PermissionsRequestApproval, async (rawParams, meta) => {
      const params = rawParams as PermissionsRequestApprovalParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.permissionsApproval) {
        this.logger.warn('permissions approval without subscriber → decline', {
          threadId: params.threadId,
        });
        return { permissions: {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse;
      }
      try {
        return await handlers.permissionsApproval(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('permissionsApproval handler threw → decline', {
          threadId: params.threadId,
          message: (e as Error).message,
        });
        return { permissions: {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse;
      }
    });

    client.setRequestHandler(Method.ToolRequestUserInput, async (rawParams, meta) => {
      const params = rawParams as ToolRequestUserInputParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.requestUserInput) {
        this.logger.warn('requestUserInput without subscriber -> empty response', {
          threadId: params.threadId,
          itemId: params.itemId,
        });
        return { answers: {} } satisfies ToolRequestUserInputResponse;
      }
      try {
        return await handlers.requestUserInput(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('requestUserInput handler threw -> empty response', {
          threadId: params.threadId,
          itemId: params.itemId,
          message: (e as Error).message,
        });
        return { answers: {} } satisfies ToolRequestUserInputResponse;
      }
    });

    client.setRequestHandler(Method.DynamicToolCall, async (rawParams, meta) => {
      const params = rawParams as DynamicToolCallParams;
      const resolvedHandlers = this.resolveRequestHandlers(params.threadId);
      const handlers = resolvedHandlers instanceof Promise
        ? await resolvedHandlers
        : resolvedHandlers;
      if (!handlers?.dynamicToolCall) {
        this.logger.warn('dynamicToolCall without subscriber -> failed result', {
          threadId: params.threadId,
          callId: params.callId,
          tool: params.tool,
        });
        return {
          contentItems: [{ type: 'inputText', text: 'Dynamic tool is unavailable.' }],
          success: false,
        } satisfies DynamicToolCallResponse;
      }
      try {
        return await handlers.dynamicToolCall(params, { requestId: meta.id });
      } catch (e) {
        this.logger.error('dynamicToolCall handler threw -> failed result', {
          threadId: params.threadId,
          callId: params.callId,
          tool: params.tool,
          message: (e as Error).message,
        });
        return {
          contentItems: [{ type: 'inputText', text: (e as Error).message || 'Dynamic tool failed.' }],
          success: false,
        } satisfies DynamicToolCallResponse;
      }
    });

    if (this.opts.prepareNativeRequestCatalog) {
      try {
        catalog = await this.opts.prepareNativeRequestCatalog() ?? { kind: 'unconfirmed' };
      } catch {
      }
      if (this.client !== client || this.retired || this.shuttingDown) {
        throw new Error('Codex catalog preparation finished after app-server shutdown');
      }
    }

    client.start();

    const mergedCapabilities: InitializeCapabilities = {
      experimentalApi: true,
      optOutNotificationMethods: NOTIFICATIONS_TO_OPT_OUT,
      ...capabilities,
    };
    let resp: InitializeResponse;
    try {
      resp = await client.initialize(this.opts.clientInfo, mergedCapabilities);
    } catch (error) {
      if (!client.nativeSqliteInitializationFailed()) throw error;
      await client.close({ reason: 'native SQLite initialization failed', throwOnTransportError: true });
      if (nativeAttempt >= 2 || nativeEpoch !== this.nativeInitializationEpoch
        || this.retired || this.shuttingDown || this.client !== client) {
        throw new CodexNativeInitializationStoppedError('Codex native SQLite initialization stopped', { cause: error });
      }
      this.logger.warn('retrying exited native SQLite initialization', { attempt: nativeAttempt + 2, maxAttempts: 3 });
      return this.bootstrap(capabilities, nativeAttempt + 1, nativeEpoch);
    }
    if (this.opts.requireEphemeralAuth || this.externalAuth) {
      await assertCodexEphemeralAuth((method, params) => client.request(method, params, { timeoutMs: 10_000 }));
    }
    if (this.externalAuth) {
      await this.externalAuth.authenticate((method, params) => client.request(method, params, { timeoutMs: 10_000 }));
      if (this.client !== client || this.shuttingDown || this.retired) {
        throw new Error('Codex account authentication host has retired');
      }
    }
    if (catalog.kind !== 'unconfirmed') {
      try {
        const { config } = await client.request<{ config?: Record<string, unknown> }>(
          Method.ConfigRead, { includeLayers: false }, { timeoutMs: 5_000 },
        );
        const expectedPath = catalog.kind === 'pinned' ? catalog.catalogPath : null;
        if (config?.model_catalog_json === expectedPath
          && this.client === client && !this.shuttingDown && !this.retired) {
          this.nativeRequestCatalog = { client, catalog };
        }
      } catch {
      }
    }
    this.logger.info('shared app-server up', {
      userAgent: resp.userAgent,
      codexHome: resp.codexHome,
      platformOs: resp.platformOs,
    });
    return resp;
  }

  async request<R = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; beforeDispatch?: (process: object) => void; existingProcess?: object; extendWhileProgress?: RequestProgressDeadline; threadOwner?: object },
  ): Promise<R> {
    this.inFlightRequests += 1;
    try {
      return await this.executeRequest<R>(method, params, opts);
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  private async executeRequest<R = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; beforeDispatch?: (process: object) => void; existingProcess?: object; extendWhileProgress?: RequestProgressDeadline; threadOwner?: object },
  ): Promise<R> {
    const threadId = method === Method.ThreadResume ? (params as { threadId?: unknown } | undefined)?.threadId : undefined;
    if (typeof threadId !== 'string') {
      const owner = opts?.threadOwner && (method === Method.ThreadStart || method === Method.ThreadFork) ? opts.threadOwner : undefined;
      if (!owner) return this.dispatchRequest<R>(method, params, opts);
      this.beginThreadOwnerAcquisition(owner);
      let dispatched = false;
      try {
        const result = await this.dispatchRequest<R>(method, params, { ...opts, beforeDispatch: process => {
          opts?.beforeDispatch?.(process);
          this.beginThreadOwnerAcquisition(owner);
          dispatched = true;
        } });
        const createdId = (result as { thread?: { id?: unknown } })?.thread?.id;
        if (typeof createdId === 'string') this.threadResumeOwners.set(createdId, { owner, phase: 'ready' });
        return result;
      } catch (error) {
        if (!dispatched || error instanceof AppServerResponseError) this.confirmUnownedThreadOwner(owner);
        throw error;
      }
    }
    const previous = this.threadResumeOwners.get(threadId);
    const claim: ThreadResumeClaim = {
      owner: opts?.threadOwner ?? (this.subscribers.has(threadId) ? previous?.owner : undefined) ?? {}, previous, phase: 'preparing',
    };
    this.beginThreadOwnerAcquisition(claim.owner);
    this.threadResumeOwners.set(threadId, claim);
    let dispatched = false;
    const beganAt = Date.now();
    try {
      if (previous?.phase === 'uncertain') throw new Error('Codex thread runtime is quarantined after an unconfirmed resume');
      if (previous?.release?.state === 'running') await previous.release.promise;
      if (previous?.release?.state === 'failed') {
        await this.requestThreadRelease(threadId, previous);
      }
      if (previous?.release?.state === 'done') claim.previous = undefined;
      if (this.threadResumeOwners.get(threadId) !== claim) throw new Error('Codex thread resume was superseded before dispatch');
      const remaining = opts?.timeoutMs == null ? undefined : opts.timeoutMs - (Date.now() - beganAt);
      if (remaining !== undefined && remaining <= 0) throw new Error('Codex thread cleanup consumed the resume timeout budget');
      claim.phase = 'pending';
      const result = await this.dispatchRequest<R>(method, params, { ...opts, ...(remaining === undefined ? {} : { timeoutMs: remaining }), beforeDispatch: process => {
        opts?.beforeDispatch?.(process);
        if (this.threadResumeOwners.get(threadId) !== claim) throw new Error('Codex thread resume was superseded before dispatch');
        this.beginThreadOwnerAcquisition(claim.owner);
        dispatched = true;
      } });
      claim.phase = 'ready';
      if (previous?.owner === claim.owner && previous.phase === 'active' && this.subscribers.has(threadId)) {
        claim.phase = 'active';
        claim.previous = undefined;
      }
      this.settleThreadRelease(threadId);
      return result;
    } catch (error) {
      if (!dispatched || error instanceof AppServerResponseError) {
        claim.phase = 'rejected';
        this.settleThreadRelease(threadId);
        this.confirmUnownedThreadOwner(claim.owner);
      } else {
        claim.phase = 'uncertain';
        for (let prior = claim.previous; prior; prior = prior.previous) {
          if (prior.release?.state === 'waiting') {
            prior.release.state = 'failed';
            prior.release.reject(new Error('Codex thread cleanup is unconfirmed while a replacement resume is uncertain'));
          }
        }
        claim.previous = undefined;
      }
      throw error;
    }
  }

  private async dispatchRequest<R>(
    method: string, params?: unknown,
    opts?: { timeoutMs?: number; beforeDispatch?: (process: object) => void; existingProcess?: object; extendWhileProgress?: RequestProgressDeadline },
  ): Promise<R> {
    if (opts?.existingProcess) {
      const client = this.client;
      if (!client || client !== opts.existingProcess || this.retired || this.shuttingDown)
        throw new Error('Codex app-server connection changed');
      opts.beforeDispatch?.(client);
      this.writerCandidates.add(client);
      return client.request<R>(method, params, opts);
    }
    const started = this.ensureStarted();
    if (opts?.timeoutMs != null) {
      const deadline = Date.now() + opts.timeoutMs;
      let timer: NodeJS.Timeout | null = null;
      try {
        await Promise.race([
          started,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              this.nativeInitializationEpoch++;
              reject(new Error(`app-server startup (for ${method}) timed out after ${opts.timeoutMs}ms`));
            }, opts.timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (err) {
        started.catch(() => { });
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`app-server startup (for ${method}) consumed the entire ${opts.timeoutMs}ms timeout budget`);
      }
      const client = this.client;
      if (!client) throw new Error('AppServerHost: client missing after ensureStarted (unreachable)');
      opts?.beforeDispatch?.(client);
      if (method !== 'thread/loaded/list') this.writerCandidates.add(client);
      return client.request<R>(method, params, { ...opts, timeoutMs: remaining });
    }
    await started;
    const client = this.client;
    if (!client) throw new Error('AppServerHost: client missing after ensureStarted (unreachable)');
    opts?.beforeDispatch?.(client);
    if (method !== 'thread/loaded/list') this.writerCandidates.add(client);
    return client.request<R>(method, params, opts);
  }

  async unsubscribeThread(threadId: string, isCurrent?: ThreadResumeOwnership): Promise<void> {
    if (!this.client) return;
    if (isCurrent?.() === false) {
      if (isCurrent.owner && !this.subscribers.has(threadId)) {
        for (let claim = this.threadResumeOwners.get(threadId); claim; claim = claim.previous) {
          if (claim.owner === isCurrent.owner && claim.phase !== 'rejected') return this.requestThreadRelease(threadId, claim);
        }
      }
      return;
    }
    const claim = this.threadResumeOwners.get(threadId);
    if (claim) return this.requestThreadRelease(threadId, claim);
    await this.client.request<ThreadUnsubscribeResponse>(Method.ThreadUnsubscribe, { threadId }, { timeoutMs: this.threadUnsubscribeTimeoutMs });
  }

  async releaseUncommittedThreadOwner(owner: object): Promise<boolean> {
    const releases: Promise<void>[] = [];
    let found = false;
    for (const [threadId, current] of this.threadResumeOwners) {
      for (let claim: ThreadResumeClaim | undefined = current; claim; claim = claim.previous) {
        if (claim.owner !== owner || claim.phase === 'active' || claim.phase === 'rejected') continue;
        found = true;
        if (claim.phase === 'pending' || claim.phase === 'uncertain') throw new Error('Codex startup thread cleanup is unconfirmed');
        if (claim.previous) {
          claim.phase = 'rejected';
          this.settleThreadRelease(threadId);
          this.confirmThreadOwnerCleanup(owner);
        } else releases.push(this.requestThreadRelease(threadId, claim));
      }
    }
    await Promise.all(releases);
    if (!found && this.threadOwnerCleanupProofs.has(owner)) throw new Error('Codex startup task cleanup is awaiting host exit');
    return found || this.releasedThreadOwners.has(owner);
  }

  whenThreadOwnerReleased(owner: object): Promise<void> {
    if (this.releasedThreadOwners.has(owner)) return Promise.resolve();
    const existing = this.threadOwnerCleanupProofs.get(owner);
    if (existing) return existing.promise;
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    this.threadOwnerCleanupProofs.set(owner, { promise, resolve });
    return promise;
  }

  private beginThreadOwnerAcquisition(owner: object): void {
    this.releasedThreadOwners.delete(owner);
    this.whenThreadOwnerReleased(owner);
  }

  private confirmThreadOwnerCleanup(owner: object): void {
    this.releasedThreadOwners.add(owner);
    this.threadOwnerCleanupProofs.get(owner)?.resolve();
    this.threadOwnerCleanupProofs.delete(owner);
  }

  private confirmUnownedThreadOwner(owner: object): void {
    for (const current of this.threadResumeOwners.values()) {
      for (let claim: ThreadResumeClaim | undefined = current; claim; claim = claim.previous) {
        if (claim.owner === owner && claim.phase !== 'rejected') return;
      }
    }
    this.confirmThreadOwnerCleanup(owner);
  }

  private requestThreadRelease(threadId: string, claim: ThreadResumeClaim): Promise<void> {
    if (!claim.release || claim.release.state === 'failed') {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      void promise.catch(() => {});
      const deadlineAt = Date.now() + this.threadUnsubscribeTimeoutMs;
      const release: NonNullable<ThreadResumeClaim['release']> = {
        promise, state: 'waiting', deadlineAt,
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        if (release.state !== 'waiting') return;
        release.state = 'failed';
        release.reject(new Error('Codex thread cleanup timed out waiting for replacement ownership'));
      }, this.threadUnsubscribeTimeoutMs);
      timer.unref?.();
      claim.release = release;
    }
    this.settleThreadRelease(threadId);
    return claim.release.promise;
  }

  private settleThreadRelease(threadId: string): void {
    let current = this.threadResumeOwners.get(threadId);
    while (current?.phase === 'rejected') current = current.previous;
    if (!current) { this.threadResumeOwners.delete(threadId); return; }
    this.threadResumeOwners.set(threadId, current);
    if (current.phase === 'preparing' && current.previous?.release?.state === 'waiting') {
      this.performThreadRelease(threadId, current.previous);
    }
    const release = current.release;
    if (!release || release.state !== 'waiting' || this.subscribers.has(threadId)) return;
    if (current.phase === 'preparing' || current.phase === 'pending' || current.phase === 'uncertain') {
      if (current.phase === 'uncertain') {
        release.state = 'failed';
        release.reject(new Error('Codex thread cleanup is unconfirmed after an uncertain resume'));
      }
      return;
    }
    this.performThreadRelease(threadId, current);
  }

  private performThreadRelease(threadId: string, current: ThreadResumeClaim): void {
    const release = current.release;
    if (!release || release.state !== 'waiting' || this.subscribers.has(threadId)) return;
    const client = this.client;
    if (!client) { release.state = 'failed'; release.reject(new Error('Codex cleanup transport is unavailable')); return; }
    const remaining = release.deadlineAt - Date.now();
    if (remaining <= 0) { release.state = 'failed'; release.reject(new Error('Codex thread cleanup exhausted its deadline')); return; }
    release.state = 'running';
    void client.request<ThreadUnsubscribeResponse>(Method.ThreadUnsubscribe, { threadId }, { timeoutMs: remaining }).then(() => {
      release.state = 'done';
      if (this.threadResumeOwners.get(threadId) === current && !this.subscribers.has(threadId)) this.threadResumeOwners.delete(threadId);
      for (let claim: ThreadResumeClaim | undefined = current; claim; claim = claim.previous) this.confirmThreadOwnerCleanup(claim.owner);
      release.resolve();
    }, error => { release.state = 'failed'; release.reject(error); });
  }

  captureThreadResumeOwnership(threadId: string): ThreadResumeOwnership {
    const owner = this.threadResumeOwners.get(threadId)?.owner;
    return Object.assign(() => owner !== undefined && this.threadResumeOwners.get(threadId)?.owner === owner
      && !this.hasThreadSubscription(threadId), { owner });
  }

  async selectModelProvider(modelProvider: string | undefined): Promise<void> {
    if (!this.opts.supportsModelProviderSelection || this.modelProvider === modelProvider) return;
    if (this.subscribers.size > 0) throw new Error('Cannot change Codex provider while threads are subscribed');
    if (this.client || this.startPromise) {
      await this.shutdown('Codex task model provider changed', { throwOnTransportError: true });
    }
    this.modelProvider = modelProvider;
  }

  async shutdown(
    reason = 'AppServerHost.shutdown()',
    opts?: { throwOnTransportError?: boolean },
  ): Promise<void> {
    this.nativeInitializationEpoch++;
    if (!this.shutdownPromise) {
      this.shuttingDown = true;
      const client = this.client;
      const shutdownPromise = Promise.resolve().then(async () => {
        await client?.close({ reason, throwOnTransportError: true });
        for (const owner of this.threadOwnerCleanupProofs.keys()) this.confirmThreadOwnerCleanup(owner);
        if (this.client === client) this.client = null;
        this.startPromise = null;
        this.shutdownPromise = null;
        this.shuttingDown = false;
      }).catch((error) => {
        if (this.shutdownPromise === shutdownPromise) this.shutdownPromise = null;
        throw error;
      });
      this.shutdownPromise = shutdownPromise;
      this.startPromise = null;
      this.mcpToolAvailability.clear();
      this.cancelMcpLogins();
      this.subscribers.clear();
      for (const current of this.threadResumeOwners.values()) {
        for (let claim: ThreadResumeClaim | undefined = current; claim; claim = claim.previous) {
          this.whenThreadOwnerReleased(claim.owner);
          if (claim.release?.state === 'waiting') {
            const release = claim.release;
            void shutdownPromise.then(() => { release.state = 'done'; release.resolve(); }, error => { release.state = 'failed'; release.reject(error); });
          }
        }
      }
      this.threadResumeOwners.clear();
      this.lineageRoots.clear();
      this.pendingLineage.clear();
      this.clearAllBufferedNotifications();
      for (const threadId of this.threadHandlerWaiters.keys()) {
        this.notifyThreadHandlerWaiters(threadId);
      }
    }
    try {
      await this.shutdownPromise;
    } catch (error) {
      if (opts?.throwOnTransportError) throw error;
    }
  }

  async retire(
    reason = 'AppServerHost.retire()',
    opts?: { throwOnTransportError?: boolean },
  ): Promise<void> {
    this.retired = true;
    if (!this.retirementPromise) {
      const retirementPromise = Promise.resolve().then(async () => {
        await this.shutdown(reason, { throwOnTransportError: true });
        await Promise.resolve()
          .then(() => this.opts.onRetired?.())
          .catch((error) => {
            this.logger.warn('app-server Host retirement cleanup failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }).catch((error) => {
        if (this.retirementPromise === retirementPromise) this.retirementPromise = null;
        throw error;
      });
      this.retirementPromise = retirementPromise;
    }
    try {
      await this.retirementPromise;
    } catch (error) {
      if (opts?.throwOnTransportError) throw error;
    }
  }

  notifySubscribersOfForcedRetire(reason: string): void {
    if (this.subscribers.size === 0) return;
    let notified = 0;
    let fellBack = 0;
    for (const [threadId, handlers] of this.subscribers) {
      if (handlers.hostForcedRetire) {
        notified += 1;
        try {
          handlers.hostForcedRetire({ reason });
          continue;
        } catch (e) {
          this.logger.warn('forced retire handler threw — falling back to transport error', {
            threadId,
            message: (e as Error).message,
          });
        }
      }
      fellBack += 1;
      try {
        handlers.error?.({
          threadId,
          turnId: '',
          willRetry: false,
          scope: 'transport',
          error: { message: `app-server force-retired: ${reason}` },
        });
      } catch (e) {
        this.logger.warn('forced retire broadcast handler threw', {
          threadId,
          message: (e as Error).message,
        });
      }
    }
    this.logger.warn('forced retire with live subscribers — notifying session lifecycles', {
      subscribers: this.subscribers.size,
      notified,
      fellBack,
      reason,
    });
  }

  subscribeThread(threadId: string, handlers: ThreadEventHandlers, threadOwner?: object): ThreadSubscription {
    if (this.retired) {
      throw new Error(`AppServerHost.subscribeThread(${threadId}) after retirement`);
    }
    if (this.shuttingDown) {
      throw new Error(`AppServerHost.subscribeThread(${threadId}) during shutdown`);
    }
    if (this.subscribers.has(threadId)) {
      this.logger.warn('overwriting thread subscription', { threadId });
    }
    if (this.client) this.writerCandidates.add(this.client);
    const previous = this.threadResumeOwners.get(threadId);
    if (threadOwner && previous && previous.owner !== threadOwner) throw new Error('Codex thread subscription was superseded');
    const owner = threadOwner ?? previous?.owner ?? handlers;
    this.releasedThreadOwners.delete(owner);
    this.threadResumeOwners.set(threadId, { owner, phase: 'active' });
    for (let claim = previous; claim; claim = claim.previous) {
      if (claim.release?.state === 'waiting') { claim.release.state = 'done'; claim.release.resolve(); }
      if (claim.owner !== owner) this.confirmThreadOwnerCleanup(claim.owner);
    }
    const ownsResume = this.captureThreadResumeOwnership(threadId);
    this.subscribers.set(threadId, handlers);
    this.lineageRoots.set(threadId, threadId);
    this.notifyThreadHandlerWaiters(threadId);

    const buf = this.clearBufferedThread(threadId);
    if (buf) {
      for (const item of buf) {
        this.dispatchToHandlers(handlers, item.method, item.params);
      }
    }
    this.replayBufferedDescendantThreadStarts(threadId);

    if ((this.lastAccountRateLimits.size > 0 || this.lastIdlessAccountRateLimits) && handlers.accountRateLimitsUpdated) {
      try {
        for (const snapshot of this.lastAccountRateLimits.values()) {
          handlers.accountRateLimitsUpdated(snapshot);
        }
        if (this.lastIdlessAccountRateLimits) handlers.accountRateLimitsUpdated(this.lastIdlessAccountRateLimits);
      } catch (e) {
        this.logger.error('accountRateLimitsUpdated replay threw', { message: (e as Error).message });
      }
    }

    let localReleased = false;
    let serverReleased = false;
    let releasePromise: Promise<void> | null = null;
    return {
      release: () => {
        if (serverReleased) return Promise.resolve();
        if (releasePromise) return releasePromise;

        if (!localReleased) {
          const cur = this.subscribers.get(threadId);
          if (cur !== handlers) {
            serverReleased = true;
            return Promise.resolve();
          }
          this.subscribers.delete(threadId);
          this.deleteLineageForRoot(threadId);
          this.clearBufferedThread(threadId);
          localReleased = true;
        } else if (this.subscribers.has(threadId)) {
          serverReleased = true;
          return Promise.resolve();
        }

        releasePromise = this.unsubscribeThread(threadId, ownsResume)
          .then(() => {
            serverReleased = true;
          })
          .finally(() => {
            releasePromise = null;
          });
        return releasePromise;
      },
    };
  }

  async startMcpLogin(threadId: string, name: string, timeoutMs: number, signal: AbortSignal): Promise<McpAuthLogin> {
    signal.throwIfAborted();
    const client = this.client;
    const response = await this.request<McpServerOauthLoginResponse>(Method.McpServerOauthLogin, {
      name, threadId, timeoutSecs: Math.ceil(timeoutMs / 1000),
    });
    signal.throwIfAborted();
    if (this.client !== client || !response.loginId) throw new Error('Codex MCP login is no longer current');
    const early = this.completedMcpLogins.get(response.loginId);
    this.completedMcpLogins.delete(response.loginId);
    const completed = early !== undefined ? Promise.resolve(early) : new Promise<boolean>(resolve => {
      const finish = (success: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.mcpLoginWaiters.delete(response.loginId);
        resolve(success);
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, timeoutMs + 5_000);
      timer.unref?.();
      signal.addEventListener('abort', cancel, { once: true });
      this.mcpLoginWaiters.set(response.loginId, finish);
    });
    return { authorizationUrl: response.authorizationUrl, completed };
  }

  private settleMcpLogin(params: McpServerOauthLoginCompletedNotification['params']): void {
    if (typeof params?.loginId !== 'string') return;
    const finish = this.mcpLoginWaiters.get(params.loginId);
    if (finish) finish(params.success === true);
    else {
      this.completedMcpLogins.set(params.loginId, params.success === true);
      const oldest = this.completedMcpLogins.keys().next().value;
      if (this.completedMcpLogins.size > 8 && oldest !== undefined) this.completedMcpLogins.delete(oldest);
    }
  }

  private cancelMcpLogins(): void {
    for (const finish of [...this.mcpLoginWaiters.values()]) finish(false);
    this.completedMcpLogins.clear();
  }

  private routeNotification(method: string, params: unknown): void {
    if (method === MCP_STARTUP_STATUS_METHOD) {
      const { threadId, status, failureReason } = params as McpServerStartupStatusNotification['params'];
      const relevant = status === 'starting' || status === 'ready' || (status === 'failed' && failureReason === 'reauthenticationRequired');
      if (!threadId || !relevant || (this.lineageRoots.get(threadId) ?? threadId) !== threadId) return;
    }
    if (method === 'account/rateLimits/updated') {
      const p = params as AccountRateLimitsUpdatedNotification['params'];
      const limitKey = p.rateLimits?.limitId;
      const rawJson = JSON.stringify(p.rateLimits ?? null);
      if (limitKey) {
        this.lastAccountRateLimits.delete(limitKey);
        this.lastAccountRateLimits.set(limitKey, p);
        this.lastIdlessAccountRateLimits = null;
      } else {
        this.lastIdlessAccountRateLimits = p;
      }
      const fanOutKey = `${limitKey ?? ''}\u0000${rawJson}`;
      if (this.lastFannedOutRateLimitsKey === fanOutKey) return;
      this.lastFannedOutRateLimitsKey = fanOutKey;
      this.logger.debug('accountRateLimits fan-out', {
        subscribers: this.subscribers.size,
        rawJson,
      });
      for (const handlers of this.subscribers.values()) {
        try {
          handlers.accountRateLimitsUpdated?.(p);
        } catch (e) {
          this.logger.error('accountRateLimitsUpdated handler threw', { message: (e as Error).message });
        }
      }
      return;
    }

    const threadId = extractThreadId(method, params);
    if (!threadId) {
      if (method === 'turn/plan/updated') {
        this.logger.debug('plan update without threadId; fan-out to subscribers', {
          subscribers: this.subscribers.size,
        });
        for (const handlers of this.subscribers.values()) {
          this.dispatchToHandlers(handlers, method, params);
        }
        return;
      }
      if (method === 'warning') return;
      this.logger.warn('notification missing threadId', { method });
      return;
    }
    if (method === 'thread/started') {
      this.routeDescendantThreadStarted(params as ThreadStartedNotification['params']);
    }
    const handlers = this.subscribers.get(threadId);
    if (handlers) {
      this.dispatchToHandlers(handlers, method, params);
      return;
    }
    const rootThreadId = method === 'thread/started' ? undefined : this.lineageRoots.get(threadId);
    if (rootThreadId && rootThreadId !== threadId) {
      const rootHandlers = this.subscribers.get(rootThreadId);
      if (rootHandlers?.descendantNotification) {
        try {
          rootHandlers.descendantNotification(threadId, method, params);
        } catch (e) {
          this.logger.error('descendant notification handler threw', {
            rootThreadId,
            childThreadId: threadId,
            method,
            message: (e as Error).message,
          });
        }
      }
      return;
    }
    this.bufferNotification(threadId, method, params);
  }

  private handlersForThread(threadId: string): ThreadEventHandlers | undefined {
    const rootThreadId = this.lineageRoots.get(threadId)
      ?? (this.subscribers.has(threadId) ? threadId : null);
    return rootThreadId ? this.subscribers.get(rootThreadId) : undefined;
  }

  private resolveRequestHandlers(
    threadId: string,
  ): ThreadEventHandlers | Promise<ThreadEventHandlers | undefined> | undefined {
    const current = this.handlersForThread(threadId);
    if (current || this.subscribers.size === 0) return current;
    return this.waitForThreadHandlers(threadId);
  }

  private establishDescendantLineage(
    childThreadId: string,
    parentThreadId: string,
  ): {
    rootThreadId: string;
    handlers: ThreadEventHandlers;
    establishedNewEdge: boolean;
    releasedRequestWaiters: boolean;
  } | null {
    if (!childThreadId || !parentThreadId || parentThreadId === childThreadId) return null;
    const rootThreadId = this.lineageRoots.get(parentThreadId)
      ?? (this.subscribers.has(parentThreadId) ? parentThreadId : null);
    if (!rootThreadId || childThreadId === rootThreadId) return null;

    const handlers = this.subscribers.get(rootThreadId);
    if (!handlers) return null;

    if (this.lineageRoots.get(childThreadId) === rootThreadId) {
      return {
        rootThreadId,
        handlers,
        establishedNewEdge: false,
        releasedRequestWaiters: false,
      };
    }

    this.lineageRoots.set(childThreadId, rootThreadId);
    const releasedRequestWaiters = this.notifyThreadHandlerWaiters(childThreadId);
    return { rootThreadId, handlers, establishedNewEdge: true, releasedRequestWaiters };
  }

  reserveDescendantLineage(childThreadId: string, parentThreadId: string): void {
    if (!childThreadId || !parentThreadId || childThreadId === parentThreadId) return;
    if (this.lineageRoots.has(childThreadId)) return;
    const rootThreadId = this.lineageRoots.get(parentThreadId)
      ?? (this.subscribers.has(parentThreadId) ? parentThreadId : null);
    if (!rootThreadId || !this.subscribers.has(rootThreadId)) return;
    const existing = this.pendingLineage.get(childThreadId);
    if (existing) {
      if (existing.parentThreadId !== parentThreadId || existing.rootThreadId !== rootThreadId) {
        this.logger.warn('ignoring conflicting pending descendant lineage', {
          childThreadId,
          parentThreadId,
          existing,
        });
      }
      return;
    }
    this.pendingLineage.set(childThreadId, { parentThreadId, rootThreadId });
  }

  discardPendingDescendantLineage(childThreadId: string, parentThreadId?: string): void {
    const pending = this.pendingLineage.get(childThreadId);
    if (!pending || (parentThreadId && pending.parentThreadId !== parentThreadId)) return;
    this.pendingLineage.delete(childThreadId);
    this.clearBufferedThread(childThreadId);
    this.notifyThreadHandlerWaiters(childThreadId);
  }

  registerDescendantLineage(childThreadId: string, parentThreadId: string): void {
    const pending = this.pendingLineage.get(childThreadId);
    if (pending && pending.parentThreadId !== parentThreadId) {
      this.logger.warn('ignoring descendant lineage commit for a conflicting pending claim', {
        childThreadId,
        parentThreadId,
        pending,
      });
      return;
    }
    if (pending && pending.parentThreadId === parentThreadId) {
      this.pendingLineage.delete(childThreadId);
    }
    const established = this.establishDescendantLineage(childThreadId, parentThreadId);
    if (!established) {
      if (pending?.parentThreadId === parentThreadId) {
        this.clearBufferedThread(childThreadId);
        this.notifyThreadHandlerWaiters(childThreadId);
      }
      return;
    }
    if (!established.establishedNewEdge) return;
    const replayBufferedNotifications = (): void => {
      this.replayBufferedThreadStarts(childThreadId);
      this.drainBufferedDescendantNotifications(childThreadId, established.rootThreadId, established.handlers);
      this.replayBufferedDescendantThreadStarts(established.rootThreadId);
    };
    if (established.releasedRequestWaiters) queueMicrotask(replayBufferedNotifications);
    else replayBufferedNotifications();
  }

  private waitForThreadHandlers(threadId: string): Promise<ThreadEventHandlers | undefined> {
    const current = this.handlersForThread(threadId);
    if (current) return Promise.resolve(current);
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        const handlers = this.handlersForThread(threadId);
        if (!handlers && this.pendingLineage.has(threadId) && !this.shuttingDown) {
          timer = setTimeout(finish, this.bufferTtlMs);
          timer.unref?.();
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        const waiters = this.threadHandlerWaiters.get(threadId);
        waiters?.delete(finish);
        if (waiters?.size === 0) this.threadHandlerWaiters.delete(threadId);
        resolve(handlers);
      };
      timer = setTimeout(finish, this.bufferTtlMs);
      timer.unref?.();
      const waiters = this.threadHandlerWaiters.get(threadId) ?? new Set<() => void>();
      waiters.add(finish);
      this.threadHandlerWaiters.set(threadId, waiters);
    });
  }

  private notifyThreadHandlerWaiters(threadId: string): boolean {
    const waiters = [...(this.threadHandlerWaiters.get(threadId) ?? [])];
    for (const finish of waiters) finish();
    return waiters.length > 0;
  }

  private routeDescendantThreadStarted(params: ThreadStartedNotification['params']): void {
    const childThreadId = params.thread.id;
    const parentThreadId = params.thread.parentThreadId;
    if (!parentThreadId) return;
    if (this.pendingLineage.has(childThreadId)) return;
    const established = this.establishDescendantLineage(childThreadId, parentThreadId);
    if (!established) return;
    const { rootThreadId, handlers, establishedNewEdge, releasedRequestWaiters } = established;
    if (handlers.descendantThreadStarted) {
      try {
        handlers.descendantThreadStarted(params);
      } catch (e) {
        this.logger.error('descendant thread handler threw', {
          rootThreadId,
          parentThreadId,
          childThreadId,
          message: (e as Error).message,
        });
      }
    }
    if (!establishedNewEdge) return;
    const replayBufferedNotifications = (): void => {
      this.drainBufferedDescendantNotifications(childThreadId, rootThreadId, handlers);
      this.replayBufferedDescendantThreadStarts(rootThreadId);
    };
    if (releasedRequestWaiters) queueMicrotask(replayBufferedNotifications);
    else replayBufferedNotifications();
  }

  private drainBufferedDescendantNotifications(
    childThreadId: string,
    rootThreadId: string,
    handlers: ThreadEventHandlers,
  ): void {
    const buffered = this.clearBufferedThread(childThreadId);
    if (!buffered) return;
    if (!handlers.descendantNotification) return;
    for (const item of buffered) {
      if (item.method === 'thread/started') continue;
      try {
        handlers.descendantNotification(childThreadId, item.method, item.params);
      } catch (e) {
        this.logger.error('buffered descendant notification handler threw', {
          rootThreadId,
          childThreadId,
          method: item.method,
          message: (e as Error).message,
        });
      }
    }
  }

  private replayBufferedThreadStarts(threadId: string): void {
    const buffered = this.buffered.get(threadId);
    if (!buffered) return;
    for (const item of buffered) {
      if (item.method !== 'thread/started') continue;
      this.routeDescendantThreadStarted(item.params as ThreadStartedNotification['params']);
    }
  }

  private replayBufferedDescendantThreadStarts(rootThreadId: string): void {
    if (this.replayingDescendantLineage) return;
    this.replayingDescendantLineage = true;
    try {
      this.replayBufferedDescendantThreadStartsInner(rootThreadId);
    } finally {
      this.replayingDescendantLineage = false;
    }
  }

  private replayBufferedDescendantThreadStartsInner(rootThreadId: string): void {
    for (;;) {
      const candidates: ThreadStartedNotification['params'][] = [];
      for (const notifications of this.buffered.values()) {
        for (const item of notifications) {
          if (item.method !== 'thread/started') continue;
          candidates.push(item.params as ThreadStartedNotification['params']);
        }
      }
      let discovered = 0;
      for (const params of candidates) {
        const childThreadId = params.thread?.id;
        const parentThreadId = params.thread?.parentThreadId;
        if (
          !childThreadId
          || !parentThreadId
          || this.lineageRoots.has(childThreadId)
          || this.lineageRoots.get(parentThreadId) !== rootThreadId
        ) continue;
        this.routeDescendantThreadStarted(params);
        if (this.lineageRoots.get(childThreadId) === rootThreadId) discovered += 1;
      }
      if (discovered === 0) return;
    }
  }

  private deleteLineageForRoot(rootThreadId: string): void {
    for (const [threadId, ownerRootThreadId] of this.lineageRoots) {
      if (ownerRootThreadId === rootThreadId) {
        this.lineageRoots.delete(threadId);
      }
    }
    for (const [threadId, pending] of this.pendingLineage) {
      if (pending.rootThreadId === rootThreadId) {
        this.pendingLineage.delete(threadId);
        this.clearBufferedThread(threadId);
        this.notifyThreadHandlerWaiters(threadId);
      }
    }
  }

  private dispatchToHandlers(handlers: ThreadEventHandlers, method: string, params: unknown): void {
    let fn: ((p: never) => void) | undefined;
    switch (method) {
      case 'thread/started': fn = handlers.threadStarted as (p: never) => void; break;
      case MCP_STARTUP_STATUS_METHOD: fn = handlers.mcpServerStartupStatus as (p: never) => void; break;
      case 'turn/started': fn = handlers.turnStarted as (p: never) => void; break;
      case 'turn/completed': fn = handlers.turnCompleted as (p: never) => void; break;
      case 'turn/diff/updated': fn = handlers.turnDiffUpdated as (p: never) => void; break;
      case 'thread/tokenUsage/updated': fn = handlers.tokenUsageUpdated as (p: never) => void; break;
      case 'item/started': fn = handlers.itemStarted as (p: never) => void; break;
      case 'item/updated': fn = handlers.itemUpdated as (p: never) => void; break;
      case 'item/completed': fn = handlers.itemCompleted as (p: never) => void; break;
      case ITEM_OMITTED_METHOD: fn = handlers.itemOmitted as (p: never) => void; break;
      case 'turn/moderationMetadata': fn = handlers.responseCompleted as (p: never) => void; break;
      case RESPONSE_TIMING_METHOD: fn = handlers.responseTiming as (p: never) => void; break;
      case 'item/agentMessage/delta': fn = handlers.agentMessageDelta as (p: never) => void; break;
      case 'turn/plan/updated': fn = handlers.turnPlanUpdated as (p: never) => void; break;
      case 'item/reasoning/summaryTextDelta': fn = handlers.reasoningSummaryTextDelta as (p: never) => void; break;
      case 'item/reasoning/summaryPartAdded': fn = handlers.reasoningSummaryPartAdded as (p: never) => void; break;
      case 'item/reasoning/textDelta': fn = handlers.reasoningTextDelta as (p: never) => void; break;
      case 'account/rateLimits/updated': fn = handlers.accountRateLimitsUpdated as (p: never) => void; break;
      case 'thread/status/changed': fn = handlers.threadStatusChanged as (p: never) => void; break;
      case 'thread/settings/updated': fn = handlers.threadSettingsUpdated as (p: never) => void; break;
      case 'serverRequest/resolved': fn = handlers.serverRequestResolved as (p: never) => void; break;
      case 'item/autoApprovalReview/started': fn = handlers.autoApprovalReviewStarted as (p: never) => void; break;
      case 'item/autoApprovalReview/completed': fn = handlers.autoApprovalReviewCompleted as (p: never) => void; break;
      case 'guardianWarning': fn = handlers.guardianWarning as (p: never) => void; break;
      case 'warning': fn = handlers.warning as (p: never) => void; break;
      case 'error': fn = handlers.error as (p: never) => void; break;
    }
    if (!fn) {
      this.logger.debug('subscriber has no handler for method', { method });
      return;
    }
    try {
      fn(params as never);
    } catch (e) {
      this.logger.error('thread handler threw', { method, message: (e as Error).message });
    }
  }

  private clearBufferedThread(threadId: string): BufferedNotification[] | undefined {
    const timer = this.bufferedTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.bufferedTimers.delete(threadId);
    }
    const existing = this.buffered.get(threadId);
    this.buffered.delete(threadId);
    return existing;
  }

  private clearAllBufferedNotifications(): void {
    for (const timer of this.bufferedTimers.values()) clearTimeout(timer);
    this.bufferedTimers.clear();
    this.buffered.clear();
  }

  private evictOldestBufferedThreadIfNeeded(incomingThreadId: string): void {
    if (this.buffered.has(incomingThreadId) || this.buffered.size < this.maxBufferedThreads) return;
    let victim: string | undefined;
    for (const candidate of this.buffered.keys()) {
      if (!this.pendingLineage.has(candidate)) {
        victim = candidate;
        break;
      }
      if (victim === undefined) victim = candidate;
    }
    if (victim !== undefined) this.clearBufferedThread(victim);
  }

  private scheduleBufferedExpiry(threadId: string, minDelayMs = 0): void {
    if (this.bufferedTimers.has(threadId)) return;
    const items = this.buffered.get(threadId);
    if (!items || items.length === 0) return;
    const delay = Math.max(minDelayMs, items[0].ts + this.bufferTtlMs - Date.now());
    const timer = setTimeout(() => {
      this.bufferedTimers.delete(threadId);
      const cur = this.buffered.get(threadId);
      if (!cur || cur.length === 0) {
        this.buffered.delete(threadId);
        return;
      }
      if (this.pendingLineage.has(threadId)) {
        this.scheduleBufferedExpiry(threadId, Math.max(1, this.bufferTtlMs));
        return;
      }
      const cutoff = Date.now() - this.bufferTtlMs;
      let firstFresh = 0;
      while (firstFresh < cur.length && cur[firstFresh].ts <= cutoff) firstFresh++;
      if (firstFresh >= cur.length) {
        this.buffered.delete(threadId);
        return;
      }
      if (firstFresh > 0) {
        this.buffered.set(threadId, cur.slice(firstFresh));
      }
      this.scheduleBufferedExpiry(threadId, 1);
    }, delay);
    timer.unref?.();
    this.bufferedTimers.set(threadId, timer);
  }

  private bufferNotification(threadId: string, method: string, params: unknown): void {
    this.evictOldestBufferedThreadIfNeeded(threadId);
    const arr = this.buffered.get(threadId) ?? [];
    if (arr.length >= this.maxBufferedNotificationsPerThread) {
      const dropIndex = arr.findIndex((item) => item.method !== 'thread/started');
      arr.splice(dropIndex >= 0 ? dropIndex : 0, 1);
    }
    arr.push({ method, params, ts: Date.now() });
    this.buffered.delete(threadId);
    this.buffered.set(threadId, arr);
    this.scheduleBufferedExpiry(threadId);
  }

  private handleOversizedNotification(notification: OversizedNotification): boolean {
    const { method, threadId, turnId, itemId, itemType, itemStatus, turn } = notification;
    switch (method) {
      case 'turn/completed': {
        const status = turn?.status;
        if (!threadId || !turnId || typeof status !== 'string' || !TURN_STATUSES.has(status)) return false;
        const params: TurnCompletedNotification['params'] = {
          threadId,
          turn: { ...turn, id: turnId, status: status as TurnStatus, items: [], itemsView: 'notLoaded' },
        };
        this.routeNotification(method, params);
        return true;
      }
      case 'turn/diff/updated': {
        if (!threadId || !turnId) return false;
        const params: TurnDiffUpdatedNotification['params'] = {
          threadId,
          turnId,
          diff: '',
          cindyOmitted: 'oversized',
        };
        this.routeNotification(method, params);
        return true;
      }
      case 'item/started':
      case 'item/updated':
      case 'item/completed': {
        if (!threadId || !turnId) return false;
        const params: ItemOmittedParams = {
          threadId,
          turnId,
          phase: method === 'item/started' ? 'started' : method === 'item/updated' ? 'updated' : 'completed',
          item: { id: itemId, type: itemType, ...(itemStatus ? { status: itemStatus } : {}) },
        };
        this.routeNotification(ITEM_OMITTED_METHOD, params);
        return true;
      }
      default:
        return false;
    }
  }

  private handleTransportError(err: Error): void {
    this.logger.error('transport error, retiring subscribers + shutting down', { message: err.message });
    this.notifySubscribersOfForcedRetire(`transport error: ${err.message}`);
    void this.shutdown(`transport error: ${err.message}`);
  }

  async sampleResumeStack(): Promise<string[]> {
    return await this.client?.sampleResumeStack() ?? [];
  }

  get activeSubscriptions(): number {
    return this.subscribers.size;
  }

  get activeRequests(): number {
    return this.inFlightRequests;
  }

  hasThreadSubscription(threadId: string): boolean {
    return this.subscribers.has(threadId);
  }

  get writerCandidate(): object | null {
    return this.client && this.writerCandidates.has(this.client) ? this.client : null;
  }

  get hasStarted(): boolean {
    return this.client !== null;
  }
}
