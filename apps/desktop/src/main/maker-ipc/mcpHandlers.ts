import { z } from 'zod';
import { extractIpcError } from '../../shared/ipcError.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isCloudManagementInvocation } from '../host-settings/managementCalls.js';
import { ALL_MAKER_ENGINE_KINDS, type MakerAgentKindWire } from '../../shared/agentKindConversion.js';
import { customMcpConnectionBinding, McpToolSchemaError, type CustomMcpListContext, type CustomMcpOAuthState } from '../../shared/customMcp.js';
import type { McpDuplicateChoice, McpDuplicateReport } from '../../shared/customMcp.js';
import { BOT_MODEL_CHAIN_INPUT_MAX, normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';
import type { BotProfileRuntimeDeps } from './botProfileRuntime.js';
import {
  CUSTOM_MCP_ID_RE,
  createCustomMcpServer,
  customMcpServerExists,
  deleteCustomMcpServer,
  listCustomMcpServers,
  updateCustomMcpServer,
  validateCustomMcpConfig,
  normalizeCustomMcpConfig,
  type CustomMcpConfig,
} from '../maker-host/custom-mcp-store.desktop.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface McpHandlerDeps {
  authorizeMcp?(config: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>): Promise<void>;
  forgetMcpOAuth?(id: string, next?: CustomMcpConfig): void;
  oauthState?(config: CustomMcpConfig): CustomMcpOAuthState | undefined;
  readInitializeIssue?(id: string): import('../../shared/customMcp.js').CustomMcpInitializeIssue | undefined;
  listDuplicates?(): Promise<McpDuplicateReport>;
  chooseDuplicate?(id: string, choice: McpDuplicateChoice | null): Promise<boolean>;
  listMcpServers(context: { agentKind: MakerAgentKindWire; remoteHostId?: string }): ReturnType<NonNullable<BotProfileRuntimeDeps['listMcpServers']>>;
  resolveBotContext(sessionId: string, chain?: BotModelRoute[]): Promise<{
    agentKind: CustomMcpListContext['agentKind']; agentDeviceId?: string | null; remoteHostId?: string;
  } | null>;
  refreshProviders(): Promise<void>;
  broadcastChanged(): void;
  invalidateCodex?(): Promise<void>;
  getReservedMcpIds?(): string[];
  storeMcpToken?(mcpId: string, token: string): boolean;
  captureMcpTokenMutation?(mcpId: string, binding: string): { write(token: string): { commit(): void; release(): void; rollback(): void } | null; remove(): { commit(): void; release(): void; rollback(): void } | null } | null;
  hasPendingMcpToken?(mcpId: string): boolean;
  clearMcpTokenState?(mcpId: string): void;
  captureOwnerCurrent?(): () => boolean;
}

const tokenUpdateSchema = z.object({
  token: z.string().max(8192).optional(),
  clearToken: z.boolean().optional(),
}).strict();

const listContextSchema = z.object({
  agentKind: z.enum(ALL_MAKER_ENGINE_KINDS),
  botSessionId: z.string().min(1).optional(),
  modelChain: z.array(z.object({
    harness: z.enum(['claude', 'codex', 'pi', 'acp']),
    agentDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).nullable().optional(),
    model: z.string().trim().min(1),
    providerId: z.string().nullable(),
    effort: z.string(),
    fastMode: z.union([z.boolean(), z.literal('ultrafast')]),
  }).refine((route) => route.harness !== 'acp' || normalizeBotModelRoute(route) !== null))
    .min(1).max(BOT_MODEL_CHAIN_INPUT_MAX).optional(),
}).refine((value) => value.modelChain === undefined || value.botSessionId !== undefined);

export interface SetupMcpCreateReceipt {
  configurationSaved: true;
  token: 'not-requested' | 'saved' | 'failed';
  refreshError: IpcErrorCode | null;
}
let mainProcessMcpSetupCreate: ((input: unknown, token: string | null) => Promise<SetupMcpCreateReceipt>) | null = null;

export function createCustomMcpServerForSetup(input: unknown, token: string | null): Promise<SetupMcpCreateReceipt> {
  if (!mainProcessMcpSetupCreate) throw new Error('MCP handlers are not registered');
  return mainProcessMcpSetupCreate(input, token);
}

let mainProcessMcpCreate: ((input: unknown, token: string | null) => Promise<void>) | null = null;

export function createCustomMcpServerFromMain(input: unknown, token: string | null): Promise<void> {
  if (!mainProcessMcpCreate) throw new Error('MCP handlers are not registered');
  return mainProcessMcpCreate(input, token);
}

const mcpUpdateLocks = new Map<string, Promise<void>>();

async function withMcpUpdateLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = mcpUpdateLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  mcpUpdateLocks.set(key, gate);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (mcpUpdateLocks.get(key) === gate) mcpUpdateLocks.delete(key);
  }
}

export function registerMcpHandlers(registry: IpcHandlerRegistry, deps: McpHandlerDeps): void {
  registry.handle(MAKER_INVOKE.MCP_DUPLICATES_LIST, async (event) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    return deps.listDuplicates?.() ?? { connections: [], complete: false };
  });
  registry.handle(MAKER_INVOKE.MCP_DUPLICATES_CHOOSE, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    const parsed = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/),
      choice: z.enum(['cindy', 'claude', 'both']).nullable() }).strict().safeParse(input);
    if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid MCP duplicate choice');
    if (!await deps.chooseDuplicate?.(parsed.data.id, parsed.data.choice)) {
      throwIpcError('NOT_FOUND', 'MCP connections changed; check the current connections');
    }
    deps.broadcastChanged();
    return { ok: true };
  });
  registry.handle(MAKER_INVOKE.MCP_CUSTOM_LIST, async (event, context: unknown) => {
    const cloudManagement = isCloudManagementInvocation(event);
    if (!cloudManagement) {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    const parsed = context === undefined ? undefined : listContextSchema.safeParse(context);
    if (parsed && !parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid MCP catalog context');
    const input = parsed?.data;
    const runtime = input?.botSessionId
      ? await deps.resolveBotContext(input.botSessionId, input.modelChain)
      : input ? { agentKind: input.agentKind } : undefined;
    if (input?.botSessionId && !runtime) throwIpcError('NOT_FOUND', 'Canonical Bot task not found');
    const stored = await listCustomMcpServers();
    const servers = cloudManagement ? stored.filter((server) => server.transport !== 'stdio') : stored;
    if (!runtime) return {
      servers: servers.map((server) => {
        const initializeIssue = deps.readInitializeIssue?.(server.id);
        return {
          ...server,
          ...(!server.headersUnreadable && deps.oauthState ? { oauthState: deps.oauthState(server) } : {}),
          ...(initializeIssue ? { initializeIssue } : {}),
        };
      }),
    };
    const engineKind = runtime.agentKind;
    const agentKind = engineKind === 'acp' ? 'pi' : engineKind;
    const catalog = await deps.listMcpServers({ agentKind, remoteHostId: runtime.remoteHostId });
    const available = new Set(catalog
      .filter((entry) => entry.source === 'custom' && entry.available !== false)
      .map((entry) => entry.name));
    return {
      agentKind,
      ...(engineKind === 'acp' && !runtime.agentDeviceId ? { engineKind } : {}),
      servers: servers.map((server) => ({ ...server, available: available.has(server.id) })),
    };
  });

  async function afterChange(): Promise<void> {
    await deps.refreshProviders();
    deps.broadcastChanged();
    try {
      await deps.invalidateCodex?.();
    } catch {
    }
  }

  async function createConfiguration(input: unknown): Promise<CustomMcpConfig> {
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    if (config.headersUnreadable) {
      throwIpcError('INVALID_PARAMS', 'headersUnreadable cannot be true on create');
    }
    if (await customMcpServerExists(config.id)) {
      throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
    }
    await createCustomMcpServer(config);
    return config;
  }

  async function createServer(input: unknown, token: string | null): Promise<void> {
    const config = await createConfiguration(input);
    if (token) deps.storeMcpToken?.(config.id, token);
    await afterChange();
  }

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_CREATE, async (event, input: unknown) => {
    if ((input as Partial<CustomMcpConfig> | null)?.transport === 'stdio') {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    await createServer(input, null);
    return { ok: true };
  });
  mainProcessMcpCreate = createServer;
  mainProcessMcpSetupCreate = async (input, token) => {
    const config = await createConfiguration(input);
    let tokenResult: SetupMcpCreateReceipt['token'] = 'not-requested';
    if (token) {
      try {
        tokenResult = deps.storeMcpToken?.(config.id, token) === true ? 'saved' : 'failed';
      } catch {
        tokenResult = 'failed';
      }
    }
    let refreshError: IpcErrorCode | null = null;
    try {
      await afterChange();
    } catch (error) {
      refreshError = extractIpcError(error)?.code ?? 'INTERNAL';
    }
    return { configurationSaved: true, token: tokenResult, refreshError };
  };

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_AUTHORIZE, async (event, input) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    const parsed = z.object({ id: z.string().min(1), url: z.string(), transport: z.enum(['http', 'sse']) }).strict().safeParse(input);
    if (!parsed.success || !deps.authorizeMcp) return false;
    try {
      const schemaError = await deps.authorizeMcp(parsed.data).catch((error: unknown) => {
        if (error instanceof McpToolSchemaError) return error;
        throw error;
      });
      await afterChange();
      if (schemaError) throw schemaError;
      return true;
    } catch (error) {
      if (error instanceof McpToolSchemaError) throwIpcError('PRECONDITION_FAILED', error.message);
      return false;
    }
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_DISCONNECT, async (event, mcpId: unknown) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    if (typeof mcpId !== 'string' || mcpId.length === 0 || mcpId.length > 40 || !CUSTOM_MCP_ID_RE.test(mcpId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid custom MCP id');
    }
    if (!deps.forgetMcpOAuth) return false;
    deps.forgetMcpOAuth(mcpId);
    await afterChange();
    return true;
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_UPDATE, async (event, input: unknown, rawTokenUpdate?: unknown) => {
    if ((input as Partial<CustomMcpConfig> | null)?.transport === 'stdio' || rawTokenUpdate !== undefined) {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    const parsedTokenUpdate = rawTokenUpdate === undefined ? undefined : tokenUpdateSchema.safeParse(rawTokenUpdate);
    if (parsedTokenUpdate && !parsedTokenUpdate.success) {
      throwIpcError('INVALID_PARAMS', 'Invalid MCP token update');
    }
    const tokenUpdate = parsedTokenUpdate?.data;
    if (config.transport === 'stdio' && tokenUpdate?.token?.trim()) {
      throwIpcError('INVALID_PARAMS', 'MCP token cannot be set for local stdio configuration');
    }
    const changesToken = Boolean(tokenUpdate?.token?.trim() || tokenUpdate?.clearToken);
    const ownerCurrent = deps.captureOwnerCurrent?.() ?? (() => true);
    return withMcpUpdateLock(config.id, async () => {
      if (!ownerCurrent()) throwIpcError('PRECONDITION_FAILED', 'MCP owner changed');
      if (!changesToken && deps.hasPendingMcpToken?.(config.id)) {
        throwIpcError('PRECONDITION_FAILED', 'MCP credential promotion is pending');
      }
      const tokenMutation = changesToken
        ? deps.captureMcpTokenMutation?.(config.id, customMcpConnectionBinding(normalizeCustomMcpConfig(config))) ?? null
        : null;
      if (changesToken && !tokenMutation) {
        throwIpcError('PRECONDITION_FAILED', 'MCP credential owner is unavailable');
      }
      const tokenState: { result: { commit(): void; release(): void; rollback(): void } | null } = { result: null };
      let updated: Awaited<ReturnType<typeof updateCustomMcpServer>>;
      try {
        updated = await updateCustomMcpServer(config.id, config, undefined, () => {
          if (!tokenMutation) return;
          const token = tokenUpdate?.token?.trim();
          if (token) {
            const result = tokenMutation.write(token);
            if (!result) throwIpcError('PRECONDITION_FAILED', 'MCP credential write failed');
            tokenState.result = result;
          } else if (tokenUpdate?.clearToken) {
            const result = tokenMutation.remove();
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
        deps.forgetMcpOAuth?.(config.id, updated);
      } catch (error) {
        forgetError = error;
      }
      await afterChange();
      if (forgetError) throw forgetError;
      return { ok: true };
    });
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_DELETE, async (_event, mcpId: unknown) => {
    if (typeof mcpId !== 'string' || mcpId.length === 0 || mcpId.length > 40 || !CUSTOM_MCP_ID_RE.test(mcpId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid custom MCP id');
    }
    deps.forgetMcpOAuth?.(mcpId);
    await deleteCustomMcpServer(mcpId);
    deps.clearMcpTokenState?.(mcpId);
    await afterChange();
    return { ok: true };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_REFRESH, async () => {
    await afterChange();
    return { ok: true };
  });
}
