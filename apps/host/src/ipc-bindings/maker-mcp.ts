import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentKind, EngineKind, McpProvider } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { McpToolSchemaError } from '../../../desktop/src/shared/customMcp.js';
import {
  BOT_MODEL_CHAIN_INPUT_MAX,
  readExplicitBotModelChain,
  normalizeBotModelRoute,
  type BotModelRoute,
} from '../../../desktop/src/shared/botModelChain.js';
import {
  customMcpConnectionBinding,
  type CustomMcpConfig,
  type CustomMcpInitializeIssue,
  type CustomMcpListContext,
  type CustomMcpListEntry,
  type CustomMcpListResult,
  type CustomMcpOAuthState,
  type McpDuplicateChoice,
  type McpDuplicateConnection,
  type McpDuplicateReport,
  type McpTransport,
} from '../../../desktop/src/shared/customMcp.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../desktop/src/shared/pluginEngines.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { buildBotMcpCatalog } from '../../../desktop/src/main/maker-host/botMcpCatalog.js';
import { CUSTOM_MCP_ID_RE, normalizeCustomMcpConfig, validateCustomMcpConfig } from '../../../desktop/src/main/maker-host/custom-mcp-store.js';
import { getSessionEffort, getSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { getSessionProvider, hasSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { createBotModelRouteReconciler } from '../../../desktop/src/main/maker-ipc/botModelRouteReconciler.js';
import { createBotRouteAppliedStore } from '../../../desktop/src/main/maker-ipc/botRouteAppliedStore.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  getSessionRuntimeControlSnapshot,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { readCompanionImChatModel } from '../../../desktop/src/main/im/shared/chatOverrides.js';
import { botModelGroupsSignature, resolveBotLaneSelection } from '../../../desktop/src/main/model-groups/botRoutes.js';
import { readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

const AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DUPLICATE_ID_RE = /^[a-f0-9]{64}$/;

export interface HostCustomMcpIpcPort {
  getBuiltinMcpServerNames(): string[];
  listRuntimeGenerations(): Promise<Array<{ id: string; transport: McpTransport; updatedAt: number }>>;
  listCustomMcpServers(): Promise<CustomMcpConfig[]>;
  customMcpServerExists(id: string): Promise<boolean>;
  createCustomMcpServer(config: CustomMcpConfig): Promise<CustomMcpConfig>;
  updateCustomMcpServer(
    id: string,
    config: CustomMcpConfig,
    beforeCommit?: () => void | Promise<void>,
  ): Promise<CustomMcpConfig | null>;
  deleteCustomMcpServer(id: string): Promise<void>;
  refreshCustomMcpProviders(): Promise<void>;
  hasPendingCustomMcpToken?(id: string): boolean;
  clearCustomMcpTokenState?(id: string): void;
  writeCustomMcpToken?(id: string, token: string, binding?: string): { commit(): void; release(): void; rollback(): void } | null;
  removeCustomMcpToken?(id: string, binding?: string): { commit(): void; release(): void; rollback(): void } | null;
  authorizeMcp?(request: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>, signal?: AbortSignal): Promise<void>;
  forgetMcpOAuth?(id: string, next?: CustomMcpConfig): void;
  oauthState?(config: CustomMcpConfig): CustomMcpOAuthState | undefined;
  readInitializeIssue?(id: string): CustomMcpInitializeIssue | undefined;
}

export interface HostMcpDuplicatesIpcPort {
  listMcpDuplicates(): Promise<McpDuplicateReport>;
  saveMcpDuplicateChoice(id: string, choice: McpDuplicateChoice | null): Promise<boolean>;
}

export interface HostPendingSwitchIntentView {
  targetAgentKind: EngineKind;
  targetAgentDeviceId?: string | null;
  model: string;
  providerId?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast';
}

export interface HostBotModelGroupPick {
  route: {
    agentKind: 'cc' | 'codex' | 'pi' | 'acp';
    model: string;
    providerId: string | null;
    effort?: string | null;
    agentDeviceId?: string | null;
  };
  commit(): void;
}

export interface MakerMcpDeps {
  getCustomMcp(): HostCustomMcpIpcPort | null;
  getMcpDuplicates(): HostMcpDuplicatesIpcPort | null;
  getMcpProviders(): readonly McpProvider[];
  readEffectiveBotModelSelection?(
    config: Record<string, unknown>,
  ): Promise<{ chain: BotModelRoute[]; followsCindyDefault: boolean }>;
  pickModelGroupRoute?: (
    groupId: string,
    options: { dryRun: boolean; context?: { effort: string } },
  ) => Promise<HostBotModelGroupPick | null>;
  getPendingSwitchIntent?: (sessionId: string) => HostPendingSwitchIntentView | undefined;
  getBotLiveSession?: (sessionId: string) => { agentKind: EngineKind; model?: string | null } | undefined;
  readAppliedGroup?: (
    sessionId: string,
  ) => Promise<{ providerId: string; groupDeviceId: string | null } | null>;
  appliedRouteStore?: {
    get(sessionId: string): Promise<string | undefined>;
    set(sessionId: string, key: string): Promise<void>;
  };
  broadcastMcpChanged(ownerStamp: HostIpcOwnerStamp): void;
  refreshMcpHarnesses(ingressOwner: HostIpcOwnerStamp): Promise<void>;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
  assertWritable(): void;
}

export function createHostMcpHarnessRefresher(deps: {
  getCodexRefresher(): ((reason: string) => Promise<unknown>) | null;
  getMcpRuntime(): { invalidatePiEnvironment(): void } | null;
  syncLiveSessionsMcp?: (reason: string) => Promise<unknown>;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
}): (ingressOwner: HostIpcOwnerStamp) => Promise<void> {
  return async (ingressOwner: HostIpcOwnerStamp): Promise<void> => {
    if (!deps.isOwnerCurrent(ingressOwner)) return;
    const refreshCodex = deps.getCodexRefresher();
    const targetMcpRuntime = deps.getMcpRuntime();
    try {
      await refreshCodex?.('Custom MCP configuration changed');
    } finally {
      if (
        targetMcpRuntime
        && deps.getMcpRuntime() === targetMcpRuntime
        && deps.isOwnerCurrent(ingressOwner)
      ) {
        targetMcpRuntime.invalidatePiEnvironment();
      }
      if (deps.isOwnerCurrent(ingressOwner)) {
        await deps.syncLiveSessionsMcp?.('custom-mcp').catch(() => {});
      }
    }
  };
}

const OK_TRUE_FIELDS = {
  ok: 'required',
} as const satisfies ResultFields<{ ok: true }>;

const CUSTOM_MCP_INITIALIZE_ISSUE_FIELDS = {
  category: 'required',
  httpStatus: 'optional',
} as const satisfies ResultFields<CustomMcpInitializeIssue>;

interface CustomMcpListEntryV2 extends Omit<CustomMcpListEntry, 'stdio' | 'readError'> {
  oauthState?: CustomMcpOAuthState;
}

interface CustomMcpListEntryV3 extends CustomMcpListEntry {
  oauthState?: CustomMcpOAuthState;
}

interface CustomMcpListResultV2 {
  servers: CustomMcpListEntryV2[];
  agentKind?: AgentKind;
  engineKind?: EngineKind;
}

interface CustomMcpListResultV3 {
  servers: CustomMcpListEntryV3[];
  agentKind?: AgentKind;
  engineKind?: EngineKind;
}

const CUSTOM_MCP_LIST_ENTRY_FIELDS = {
  id: 'required',
  name: 'required',
  transport: 'required',
  url: 'required',
  headers: 'required',
  headersUnreadable: 'optional',
  available: 'optional',
  initializeIssue: 'optional',
} as const;

const CUSTOM_MCP_LIST_ENTRY_FIELDS_WITH_STDIO = {
  ...CUSTOM_MCP_LIST_ENTRY_FIELDS,
  stdio: 'optional',
  readError: 'optional',
} as const satisfies ResultFields<CustomMcpListEntry>;

const CUSTOM_MCP_STDIO_FIELDS = {
  command: 'required',
  args: 'required',
  env: 'required',
} as const satisfies ResultFields<CustomMcpListEntry['stdio'] & object>;

const CUSTOM_MCP_LIST_ENTRY_V2_FIELDS = {
  ...CUSTOM_MCP_LIST_ENTRY_FIELDS,
  oauthState: 'optional',
} as const satisfies ResultFields<CustomMcpListEntryV2>;

const CUSTOM_MCP_LIST_ENTRY_V3_FIELDS = {
  ...CUSTOM_MCP_LIST_ENTRY_V2_FIELDS,
  stdio: 'optional',
  readError: 'optional',
} as const satisfies ResultFields<CustomMcpListEntryV3>;

const CUSTOM_MCP_LIST_RESULT_FIELDS = {
  servers: 'required',
  agentKind: 'optional',
  engineKind: 'optional',
} as const satisfies ResultFields<CustomMcpListResult>;

const CUSTOM_MCP_LIST_RESULT_V2_FIELDS = {
  servers: 'required',
  agentKind: 'optional',
  engineKind: 'optional',
} as const satisfies ResultFields<CustomMcpListResultV2>;

const MCP_DUPLICATE_CONNECTION_FIELDS = {
  id: 'required',
  cindyId: 'required',
  cindyName: 'required',
  claudeName: 'required',
  origin: 'required',
  reason: 'required',
  choice: 'optional',
} as const satisfies ResultFields<McpDuplicateConnection>;

const MCP_DUPLICATE_REPORT_FIELDS = {
  connections: 'required',
  complete: 'required',
} as const satisfies ResultFields<McpDuplicateReport>;

export const MAKER_MCP_RESULT_FIELDS: HostIpcResultFields = {
  'maker:mcp:custom:create': { result: OK_TRUE_FIELDS },
  'maker:mcp:custom:create:v2': { result: OK_TRUE_FIELDS },
  'maker:mcp:custom:delete': { result: OK_TRUE_FIELDS },
  'maker:mcp:custom:list': {
    result: CUSTOM_MCP_LIST_RESULT_FIELDS,
    'result.servers[]': CUSTOM_MCP_LIST_ENTRY_FIELDS,
    'result.servers[].initializeIssue': CUSTOM_MCP_INITIALIZE_ISSUE_FIELDS,
  },
  'maker:mcp:custom:list:v2': {
    result: CUSTOM_MCP_LIST_RESULT_V2_FIELDS,
    'result.servers[]': CUSTOM_MCP_LIST_ENTRY_V2_FIELDS,
    'result.servers[].initializeIssue': CUSTOM_MCP_INITIALIZE_ISSUE_FIELDS,
  },
  'maker:mcp:custom:list:v3': {
    result: CUSTOM_MCP_LIST_RESULT_V2_FIELDS,
    'result.servers[]': CUSTOM_MCP_LIST_ENTRY_V3_FIELDS,
    'result.servers[].initializeIssue': CUSTOM_MCP_INITIALIZE_ISSUE_FIELDS,
    'result.servers[].stdio': CUSTOM_MCP_STDIO_FIELDS,
  },
  'maker:mcp:custom:refresh': { result: OK_TRUE_FIELDS },
  'maker:mcp:custom:update': { result: OK_TRUE_FIELDS },
  'maker:mcp:custom:update:v2': { result: OK_TRUE_FIELDS },
  'maker:mcp:duplicates:choose': { result: OK_TRUE_FIELDS },
  'maker:mcp:duplicates:list': {
    result: MCP_DUPLICATE_REPORT_FIELDS,
    'result.connections[]': MCP_DUPLICATE_CONNECTION_FIELDS,
  },
};

function parseListContext(raw: unknown): CustomMcpListContext | undefined {
  if (raw === undefined) return undefined;
  const ctx = raw as CustomMcpListContext;
  if (ctx.modelChain !== undefined) {
    if (ctx.botSessionId === undefined || ctx.modelChain.length === 0 || ctx.modelChain.length > BOT_MODEL_CHAIN_INPUT_MAX) {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP catalog context');
    }
    for (const route of ctx.modelChain) {
      if (route.agentDeviceId !== undefined && route.agentDeviceId !== null && !AGENT_DEVICE_ID_RE.test(route.agentDeviceId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid MCP catalog context');
      }
      if (route.harness === 'acp' && normalizeBotModelRoute(route) === null) {
        throwIpcError('INVALID_PARAMS', 'Invalid MCP catalog context');
      }
    }
  }
  return ctx;
}

function createHostBotMcpContextResolver(deps: MakerMcpDeps) {
  const reconciler = createBotModelRouteReconciler({
    ownerEpoch: captureSessionRuntimeControlOwnerEpoch,
    applied: deps.appliedRouteStore ?? createBotRouteAppliedStore(() => ownerScopedUserDataPath(), {
      ownerEpoch: captureSessionRuntimeControlOwnerEpoch,
    }),
    pickModelGroup: deps.pickModelGroupRoute
      ? async (groupId, _saved, options) => {
          const pick = await deps.pickModelGroupRoute!(groupId, options);
          return pick && {
            route: {
              agentKind: dbToMakerEngineKind(pick.route.agentKind),
              model: pick.route.model,
              providerId: pick.route.providerId,
              effort: pick.route.effort ?? null,
              fastMode: false as const,
              ...(pick.route.agentDeviceId ? { agentDeviceId: pick.route.agentDeviceId } : {}),
            },
            commit: pick.commit,
          };
        }
      : undefined,
    readAppliedGroup: deps.readAppliedGroup,
    apply: async () => undefined,
    read: async (sessionId, purpose) => {
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot) return null;
      const [row] = await snapshot.client.drizzle
        .select({
          capabilitiesJson: botProfileVersions.capabilitiesJson,
          botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey,
          agentKind: sessions.agentKind,
          agentDeviceId: sessions.agentDeviceId,
          model: sessions.model,
          providerId: sessions.providerId,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
          scheduledModelBaseline: sessions.scheduledModelBaseline,
        })
        .from(botSessionLinks)
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .innerJoin(
          botProfileVersions,
          and(
            eq(botProfileVersions.botId, botProfiles.id),
            eq(botProfileVersions.version, botProfiles.currentVersion),
          ),
        )
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .where(
          and(
            eq(botSessionLinks.sessionId, sessionId),
            inArray(botSessionLinks.role, ['canonical', 'group', 'channel', 'thread', 'routine']),
            isNull(botSessionLinks.archivedAt),
            purpose === 'preview'
              ? inArray(botProfiles.status, ['active', 'paused'])
              : eq(botProfiles.status, 'active'),
            eq(sessions.source, 'bot'),
            eq(sessions.status, 'active'),
          ),
        )
        .limit(1);
      if (!row) return null;
      let parsedConfig: Record<string, unknown> = {};
      try {
        const value: unknown = JSON.parse(row.capabilitiesJson);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          parsedConfig = value as Record<string, unknown>;
        }
      } catch {
        parsedConfig = {};
      }
      const im = readCompanionImChatModel(row.botId, row.role, row.routeKey);
      const selection = await resolveBotLaneSelection(im.route, im.inheritedEffort, readModelGroupsConfigForSelected, async () =>
        deps.readEffectiveBotModelSelection
          ? deps.readEffectiveBotModelSelection(parsedConfig)
          : { chain: readExplicitBotModelChain(parsedConfig) ?? [], followsCindyDefault: false });
      const control = getSessionRuntimeControlSnapshot(sessionId);
      const intent = deps.getPendingSwitchIntent?.(sessionId);
      const live = deps.getBotLiveSession?.(sessionId);
      const modelGroupsSignature = botModelGroupsSignature(selection.chain, readModelGroupsConfigForSelected());
      const currentAgentKind = live?.agentKind ?? dbToMakerEngineKind(row.agentKind);
      const isPluginEngine = currentAgentKind === 'acp';
      return {
        chain: selection.chain,
        inheritedEffort: selection.inheritedEffort,
        ...(modelGroupsSignature !== undefined ? { modelGroupsSignature } : {}),
        scheduledModelBaseline: row.scheduledModelBaseline,
        followsCindyDefault: selection.followsCindyDefault,
        current: {
          agentDeviceId: row.agentDeviceId,
          agentKind: currentAgentKind,
          model: isPluginEngine && row.model === PLUGIN_ENGINE_DEFAULT_MODEL
            ? row.model
            : live?.model ?? row.model ?? '',
          providerId: !isPluginEngine && live && hasSessionProvider(sessionId)
            ? getSessionProvider(sessionId) ?? null
            : row.providerId,
          effort: (!isPluginEngine && live ? getSessionEffort(sessionId) : row.effort) ?? null,
          fastMode: !isPluginEngine && live
            ? getSessionFastMode(sessionId)
            : (row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true),
        },
        hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null || !!intent,
        next: intent
          ? {
              agentDeviceId: intent.targetAgentDeviceId === undefined ? row.agentDeviceId : intent.targetAgentDeviceId,
              agentKind: intent.targetAgentKind,
              model: intent.model,
              providerId: intent.providerId ?? null,
              effort: intent.effort ?? null,
              fastMode: intent.fastMode ?? false,
            }
          : control.pending?.profile ?? control.effectiveOverride ?? undefined,
      };
    },
  });

  return async (
    sessionId: string,
    draftChain: BotModelRoute[] | undefined,
  ): Promise<{ agentKind: EngineKind; agentDeviceId?: string | null; remoteHostId?: string } | null> => {
    let route;
    try {
      route = await reconciler.preview(sessionId, draftChain, 'mcp-catalog');
    } catch (error) {
      if (error instanceof Error && error.message.includes('owner changed')) {
        throwIpcError('OWNER_CHANGED', error.message);
      }
      throw error;
    }
    if (!route) return null;
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return null;
    const [meta] = await snapshot.client.drizzle
      .select({ remoteHostId: sessions.remoteHostId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!meta) return null;
    return {
      agentKind: route.agentKind,
      agentDeviceId: route.agentDeviceId,
      ...(meta.remoteHostId ? { remoteHostId: meta.remoteHostId } : {}),
    };
  };
}

export function legacyCustomMcpList(result: CustomMcpListResult): CustomMcpListResult {
  return {
    ...result,
    servers: result.servers
      .filter((server) => server.transport !== 'stdio')
      .map((server) => ({
        id: server.id,
        name: server.name,
        transport: server.transport,
        url: server.url,
        headers: server.headers,
        ...(server.headersUnreadable === undefined ? {} : { headersUnreadable: server.headersUnreadable }),
        ...(server.available === undefined ? {} : { available: server.available }),
        ...(server.initializeIssue === undefined ? {} : { initializeIssue: server.initializeIssue }),
      })),
  };
}

export function makerMcpIpcBindings(
  deps: MakerMcpDeps,
): Record<string, HostIpcBinding> {
  const resolveHostBotMcpContext = createHostBotMcpContextResolver(deps);
  const requireCustomMcp = (): HostCustomMcpIpcPort => {
    const customMcp = deps.getCustomMcp();
    if (!customMcp) {
      throwIpcError('PRECONDITION_FAILED', 'Host MCP runtime is not ready');
    }
    return customMcp;
  };

  const afterChange = async (ingressOwner: HostIpcOwnerStamp): Promise<void> => {
    if (!deps.isOwnerCurrent(ingressOwner)) return;
    const customMcp = requireCustomMcp();
    await customMcp.refreshCustomMcpProviders();
    if (!deps.isOwnerCurrent(ingressOwner)) return;
    deps.broadcastMcpChanged(ingressOwner);
    try {
      await deps.refreshMcpHarnesses(ingressOwner);
    } catch {
    }
  };

  const forgetOAuth = (customMcp: HostCustomMcpIpcPort, id: string, next?: CustomMcpConfig): void => {
    try {
      customMcp.forgetMcpOAuth?.(id, next);
    } catch (error) {
      deps.assertWritable();
      if (error instanceof Error && error.message.startsWith('MCP_OAUTH_')) {
        throwIpcError('PRECONDITION_FAILED', 'MCP connections changed; check the current connections');
      }
      throw error;
    }
  };

  const parseTokenUpdate = (raw: unknown): { token?: string; clearToken?: boolean } | undefined => {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP token update');
    }
    const record = raw as Record<string, unknown>;
    if (Object.keys(record).some(key => key !== 'token' && key !== 'clearToken')) {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP token update');
    }
    if (record.token !== undefined && (typeof record.token !== 'string' || record.token.length > 8192)) {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP token update');
    }
    if (record.clearToken !== undefined && typeof record.clearToken !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP token update');
    }
    return {
      ...(typeof record.token === 'string' ? { token: record.token } : {}),
      ...(typeof record.clearToken === 'boolean' ? { clearToken: record.clearToken } : {}),
    };
  };

  const listServers = async (rawContext: unknown, includeOAuthState: boolean): Promise<CustomMcpListResultV3> => {
    const customMcp = requireCustomMcp();
    const context = parseListContext(rawContext);
    const runtime = context?.botSessionId
      ? await resolveHostBotMcpContext(
          context.botSessionId,
          context.modelChain,
        )
      : context
        ? { agentKind: context.agentKind }
        : undefined;
    if (context?.botSessionId && !runtime) {
      throwIpcError('NOT_FOUND', 'Canonical Bot task not found');
    }
    const servers = await customMcp.listCustomMcpServers();
    if (!runtime) {
      return {
        servers: servers.map((server) => {
          const initializeIssue = customMcp.readInitializeIssue?.(server.id);
          const oauthState = includeOAuthState && !server.headersUnreadable ? customMcp.oauthState?.(server) : undefined;
          return {
            ...server,
            ...(oauthState ? { oauthState } : {}),
            ...(initializeIssue ? { initializeIssue } : {}),
          };
        }),
      };
    }
    const engineKind = runtime.agentKind;
    const agentKind: AgentKind = engineKind === 'acp' ? 'pi' : engineKind;
    const catalog = buildBotMcpCatalog({
      agentKind,
      remoteHostId: runtime.remoteHostId,
      providers: deps.getMcpProviders(),
      builtinNames: customMcp.getBuiltinMcpServerNames(),
      customServers: await customMcp.listRuntimeGenerations(),
    });
    const available = new Set(
      catalog
        .filter((entry) => entry.source === 'custom' && entry.available !== false)
        .map((entry) => entry.name),
    );
    return {
      agentKind,
      ...(engineKind === 'acp' && !runtime.agentDeviceId ? { engineKind } : {}),
      servers: servers.map((server) => ({ ...server, available: available.has(server.id) })),
    };
  };

  const updateLocks = new Map<string, Promise<void>>();
  const withUpdateLock = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = updateLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    updateLocks.set(key, gate);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (updateLocks.get(key) === gate) updateLocks.delete(key);
    }
  };

  const updateServer = async (input: unknown, rawTokenUpdate: unknown, ctx: Parameters<HostIpcBinding>[1]) => {
    deps.assertWritable();
    const customMcp = requireCustomMcp();
    const validation = validateCustomMcpConfig(input, customMcp.getBuiltinMcpServerNames());
    if (!validation.ok) throwIpcError(validation.code, validation.message);
    const tokenUpdate = parseTokenUpdate(rawTokenUpdate);
    const config = input as CustomMcpConfig;
    if (config.transport === 'stdio' && tokenUpdate?.token?.trim()) {
      throwIpcError('INVALID_PARAMS', 'MCP token cannot be set for local stdio configuration');
    }
    const changesToken = Boolean(tokenUpdate?.token?.trim() || tokenUpdate?.clearToken);
    const binding = customMcpConnectionBinding(normalizeCustomMcpConfig(config));
    return withUpdateLock(config.id, async () => {
      if (!deps.isOwnerCurrent(ctx.owner)) throwIpcError('PRECONDITION_FAILED', 'MCP credential owner is unavailable');
      if (!changesToken && customMcp.hasPendingCustomMcpToken?.(config.id)) {
        throwIpcError('PRECONDITION_FAILED', 'MCP credential promotion is pending');
      }
      const tokenState: { result: { commit(): void; release(): void; rollback(): void } | null } = { result: null };
      let updated: Awaited<ReturnType<typeof customMcp.updateCustomMcpServer>>;
      try {
        updated = await customMcp.updateCustomMcpServer(config.id, config, () => {
          if (!changesToken) return;
          if (!deps.isOwnerCurrent(ctx.owner)) throwIpcError('PRECONDITION_FAILED', 'MCP credential owner is unavailable');
          const token = tokenUpdate?.token?.trim();
          if (token) {
            const result = customMcp.writeCustomMcpToken?.(config.id, token, binding) ?? null;
            if (!result) throwIpcError('PRECONDITION_FAILED', 'MCP credential write failed');
            tokenState.result = result;
          } else if (tokenUpdate?.clearToken) {
            const result = customMcp.removeCustomMcpToken?.(config.id, binding) ?? null;
            if (!result) throwIpcError('PRECONDITION_FAILED', 'MCP credential remove failed');
            tokenState.result = result;
          }
        });
      } catch (error) {
        tokenState.result?.rollback();
        throw error;
      }
      if (!updated) {
        tokenState.result?.rollback();
        throwIpcError('NOT_FOUND', `custom mcp '${config.id}' not found`);
      }
      tokenState.result?.commit();
      let forgetError: unknown;
      try {
        forgetOAuth(customMcp, config.id, updated);
      } catch (error) {
        forgetError = error;
      }
      await afterChange(ctx.owner);
      if (forgetError) throw forgetError;
      return { ok: true as const };
    });
  };

  const bindings: Record<string, HostIpcBinding> = {
    'desktop:mcp:authorize': async ([raw], ctx) => {
      deps.assertWritable();
      const customMcp = requireCustomMcp();
      if (!customMcp.authorizeMcp) return false;
      const input = raw as Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>;
      try {
        const schemaError = await customMcp.authorizeMcp(input, ctx.signal).catch((error: unknown) => {
          if (!ctx.signal?.aborted && error instanceof McpToolSchemaError) return error;
          throw error;
        });
        if (!deps.isOwnerCurrent(ctx.owner)) return false;
        await afterChange(ctx.owner);
        if (schemaError) throw schemaError;
        return true;
      } catch (error) {
        if (error instanceof McpToolSchemaError && !ctx.signal?.aborted && deps.isOwnerCurrent(ctx.owner)) {
          throwIpcError('PRECONDITION_FAILED', error.message);
        }
        return false;
      }
    },

    'desktop:mcp:disconnect': async ([mcpId], ctx) => {
      deps.assertWritable();
      const customMcp = requireCustomMcp();
      if (typeof mcpId !== 'string' || mcpId.length === 0 || mcpId.length > 40 || !CUSTOM_MCP_ID_RE.test(mcpId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid custom MCP id');
      }
      if (!customMcp.forgetMcpOAuth) return false;
      forgetOAuth(customMcp, mcpId);
      await afterChange(ctx.owner);
      return true;
    },

    'maker:mcp:custom:create': async ([input], ctx) => {
      deps.assertWritable();
      const customMcp = requireCustomMcp();
      const validation = validateCustomMcpConfig(input, customMcp.getBuiltinMcpServerNames());
      if (!validation.ok) throwIpcError(validation.code, validation.message);
      const config = input as CustomMcpConfig;
      if (config.headersUnreadable) {
        throwIpcError('INVALID_PARAMS', 'headersUnreadable cannot be true on create');
      }
      if (await customMcp.customMcpServerExists(config.id)) {
        throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
      }
      await customMcp.createCustomMcpServer(config);
      await afterChange(ctx.owner);
      return { ok: true as const };
    },

    'maker:mcp:custom:delete': async ([mcpId], ctx) => {
      deps.assertWritable();
      const customMcp = requireCustomMcp();
      if (typeof mcpId !== 'string' || mcpId.length === 0 || mcpId.length > 40 || !CUSTOM_MCP_ID_RE.test(mcpId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid custom MCP id');
      }
      forgetOAuth(customMcp, mcpId);
      await customMcp.deleteCustomMcpServer(mcpId);
      customMcp.clearCustomMcpTokenState?.(mcpId);
      await afterChange(ctx.owner);
      return { ok: true as const };
    },

    'maker:mcp:custom:list': async ([rawContext]): Promise<CustomMcpListResult> => legacyCustomMcpList(await listServers(rawContext, false)),

    'maker:mcp:custom:list:v2': async ([rawContext]): Promise<CustomMcpListResultV2> => {
      const result = await listServers(rawContext, true);
      return {
        ...result,
        servers: result.servers
          .filter((server) => server.transport !== 'stdio')
          .map(({ stdio: _stdio, readError: _readError, ...server }) => server),
      };
    },

    'maker:mcp:custom:list:v3': async ([rawContext]): Promise<CustomMcpListResultV3> => listServers(rawContext, true),

    'maker:mcp:custom:refresh': async (_args, ctx) => {
      deps.assertWritable();
      await afterChange(ctx.owner);
      return { ok: true as const };
    },

    'maker:mcp:custom:update': async ([input], ctx) => updateServer(input, undefined, ctx),

    'maker:mcp:duplicates:choose': async ([raw], ctx) => {
      deps.assertWritable();
      const input = raw as { id: string; choice: McpDuplicateChoice | null };
      if (!DUPLICATE_ID_RE.test(input.id)) {
        throwIpcError('INVALID_PARAMS', 'Invalid MCP duplicate choice');
      }
      const duplicates = deps.getMcpDuplicates();
      if (!duplicates || !(await duplicates.saveMcpDuplicateChoice(input.id, input.choice))) {
        throwIpcError('NOT_FOUND', 'MCP connections changed; check the current connections');
      }
      if (deps.isOwnerCurrent(ctx.owner)) {
        deps.broadcastMcpChanged(ctx.owner);
      }
      return { ok: true as const };
    },

    'maker:mcp:duplicates:list': async (): Promise<McpDuplicateReport> => {
      const duplicates = deps.getMcpDuplicates();
      return duplicates ? duplicates.listMcpDuplicates() : { connections: [], complete: false };
    },
  };
  bindings['maker:mcp:custom:update:v2'] = async ([input, rawTokenUpdate], ctx) => updateServer(input, rawTokenUpdate, ctx);
  return {
    ...bindings,
    'maker:mcp:custom:create:v2': bindings['maker:mcp:custom:create'],
  };
}
