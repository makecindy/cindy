import { z } from 'zod';
import { extractIpcError } from '../../shared/ipcError.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { cloudManagementExecution, isCloudManagementInvocation } from '../host-settings/managementCalls.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { ALL_MAKER_ENGINE_KINDS, type MakerAgentKindWire } from '../../shared/agentKindConversion.js';
import type { CustomMcpListContext, CustomMcpListEntry, CustomMcpInput, CustomMcpTokenChange } from '../../shared/customMcp.js';
import type { McpDuplicateChoice, McpDuplicateReport } from '../../shared/customMcp.js';
import { BOT_MODEL_CHAIN_INPUT_MAX, normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';
import type { BotProfileRuntimeDeps } from './botProfileRuntime.js';
import {
  createCustomMcpServer,
  deleteCustomMcpServer,
  readCustomMcpServers,
  listCustomMcpRuntimeGenerations,
  updateCustomMcpServer,
  validateCustomMcpInput,
  type CustomMcpConfig,
} from '../maker-host/custom-mcp-store.desktop.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp-settings');

export interface McpHandlerDeps {
  listDuplicates?(): Promise<McpDuplicateReport>;
  chooseDuplicate?(id: string, choice: McpDuplicateChoice | null): Promise<boolean>;
  listMcpServers(context: { agentKind: MakerAgentKindWire; remoteHostId?: string }): ReturnType<NonNullable<BotProfileRuntimeDeps['listMcpServers']>>;
  resolveBotContext(sessionId: string, chain?: BotModelRoute[]): Promise<{
    agentKind: CustomMcpListContext['agentKind']; agentDeviceId?: string | null; remoteHostId?: string;
  } | null>;
  refreshProviders(): Promise<void>;
  invalidatePiEnvironment(): void;
  syncLiveSessionsMcp(): Promise<void>;
  broadcastChanged(): void;
  getReservedMcpIds?(): string[];
  storeMcpToken?(mcpId: string, token: string): boolean;
  removeMcpToken(mcpId: string): boolean;
}

const tokenChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep') }).strict(),
  z.object({ action: z.literal('clear') }).strict(),
  z.object({ action: z.literal('set'), value: z.string().trim().min(1) }).strict(),
]);

function parseTokenChange(input: unknown): CustomMcpTokenChange {
  if (input === undefined) return { action: 'keep' };
  const parsed = tokenChangeSchema.safeParse(input);
  if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid MCP token change');
  return parsed.data;
}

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

function isCloudSettingsCaller(event: unknown): boolean {
  if (isCloudManagementInvocation(event)) return true;
  assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
  return false;
}

function assertCloudTransportAllowed(transport: unknown): void {
  if (transport !== 'http' && transport !== 'sse') {
    throwIpcError('PERMISSION_DENIED', 'Only remote MCP connections can be managed here');
  }
}

export function registerMcpHandlers(registry: IpcHandlerRegistry, deps: McpHandlerDeps): void {
  let mutations: Promise<unknown> = Promise.resolve();
  function mutate<T>(operation: (assertOwner: () => void) => Promise<T>): Promise<T> {
    const owner = getCurrentDbClientSnapshot();
    const execution = cloudManagementExecution();
    const assertOwner = () => {
      execution?.assertCurrent();
      if (!owner || getCurrentDbClientSnapshot() !== owner) throwIpcError('PERMISSION_DENIED', 'MCP settings owner changed');
    };
    const result = mutations.then(() => { assertOwner(); return operation(assertOwner); });
    mutations = result.catch(() => {});
    return result;
  }
  function clearBearer(id: string): void {
    let removed = false;
    try { removed = deps.removeMcpToken(id); } catch { }
    if (!removed) throwIpcError('INTERNAL', 'Could not clear the previous MCP credential');
  }
  function saveBearer(id: string, token: string): boolean {
    let saved = false;
    try { saved = deps.storeMcpToken?.(id, token) === true; } catch { }
    if (!saved) log.warn('MCP configuration saved but its optional bearer credential could not be saved');
    return saved;
  }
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
    const cloud = isCloudSettingsCaller(event);
    if (cloud) {
      const result = await readCustomMcpServers();
      return { servers: result.servers.filter(server => server.transport !== 'stdio') };
    }
    const parsed = context === undefined ? undefined : listContextSchema.safeParse(context);
    if (parsed && !parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid MCP catalog context');
    const input = parsed?.data;
    const runtime = input?.botSessionId
      ? await deps.resolveBotContext(input.botSessionId, input.modelChain)
      : input ? { agentKind: input.agentKind } : undefined;
    if (input?.botSessionId && !runtime) throwIpcError('NOT_FOUND', 'Canonical Bot task not found');
    const result = await readCustomMcpServers();
    const unreadable = result.unreadableServers.length > 0 ? { unreadableServers: result.unreadableServers } : {};
    const servers: CustomMcpListEntry[] = result.servers.map(config => {
      if (config.transport !== 'stdio') return config;
      const { env, ...publicConfig } = config;
      return { ...publicConfig, envKeys: Object.keys(env).sort() };
    });
    if (!runtime) return { servers, ...unreadable };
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
      ...unreadable,
    };
  });

  async function afterChange(change: 'create' | 'update' | 'delete' | 'refresh'): Promise<void> {
    await deps.refreshProviders();
    deps.invalidatePiEnvironment();
    if (change === 'create' || change === 'delete') await deps.syncLiveSessionsMcp();
    deps.broadcastChanged();
  }

  async function createConfiguration(input: unknown, assertOwner: () => void): Promise<CustomMcpConfig> {
    const v = validateCustomMcpInput(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpInput;
    if ((await listCustomMcpRuntimeGenerations()).some(row => row.id === config.id)) {
      throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
    }
    assertOwner();
    if (config.transport !== 'stdio') clearBearer(config.id);
    const created = await createCustomMcpServer(config);
    assertOwner();
    if (config.transport === 'stdio') {
      try { deps.removeMcpToken(config.id); } catch { }
    }
    return created;
  }

  async function createServer(input: unknown, token: string | null, assertOwner: () => void): Promise<void> {
    const config = await createConfiguration(input, assertOwner);
    assertOwner();
    if (token && config.transport !== 'stdio') saveBearer(config.id, token);
    await afterChange('create');
  }

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_CREATE, async (event, input: unknown, tokenInput: unknown) => {
    const cloud = isCloudSettingsCaller(event);
    if (cloud) assertCloudTransportAllowed((input as Partial<CustomMcpInput> | null)?.transport);
    const change = parseTokenChange(tokenInput);
    await mutate(assertOwner => createServer(input, change.action === 'set' ? change.value : null, assertOwner));
    return { ok: true };
  });
  mainProcessMcpCreate = (input, token) => mutate(assertOwner => createServer(input, token, assertOwner));
  mainProcessMcpSetupCreate = (input, token) => mutate(async assertOwner => {
    const config = await createConfiguration(input, assertOwner);
    assertOwner();
    let tokenResult: SetupMcpCreateReceipt['token'] = 'not-requested';
    if (token && config.transport !== 'stdio') tokenResult = saveBearer(config.id, token) ? 'saved' : 'failed';
    let refreshError: IpcErrorCode | null = null;
    try {
      await afterChange('create');
    } catch (error) {
      refreshError = extractIpcError(error)?.code ?? 'INTERNAL';
    }
    return { configurationSaved: true, token: tokenResult, refreshError };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_UPDATE, async (event, input: unknown, tokenInput: unknown) => {
    const cloud = isCloudSettingsCaller(event);
    const v = validateCustomMcpInput(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpInput;
    if (cloud) assertCloudTransportAllowed(config.transport);
    const change = parseTokenChange(tokenInput);
    await mutate(async assertOwner => {
      const previous = (await listCustomMcpRuntimeGenerations()).find(row => row.id === config.id);
      if (cloud) assertCloudTransportAllowed(previous?.transport);
      if (!previous) throwIpcError('NOT_FOUND', `custom mcp '${config.id}' not found`);
      assertOwner();
      if (previous.transport === 'stdio' && config.transport !== 'stdio') clearBearer(config.id);
      const updated = await updateCustomMcpServer(config.id, config);
      if (!updated) throwIpcError('NOT_FOUND', `custom mcp '${config.id}' not found`);
      assertOwner();
      if (config.transport === 'stdio' && previous.transport !== 'stdio') {
        try { deps.removeMcpToken(config.id); } catch { }
      } else if (config.transport !== 'stdio') {
        if (change.action === 'clear') clearBearer(config.id);
        else if (change.action === 'set') saveBearer(config.id, change.value);
      }
      await afterChange('update');
    });
    return { ok: true };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_DELETE, async (event, mcpId: unknown) => {
    const cloud = isCloudSettingsCaller(event);
    if (typeof mcpId !== 'string' || mcpId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'mcpId required');
    }
    await mutate(async assertOwner => {
      if (cloud) {
        const previous = (await listCustomMcpRuntimeGenerations()).find(row => row.id === mcpId);
        assertCloudTransportAllowed(previous?.transport);
        assertOwner();
      }
      await deleteCustomMcpServer(mcpId);
      assertOwner();
      try { deps.removeMcpToken(mcpId); } catch { }
      await afterChange('delete');
    });
    return { ok: true };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_REFRESH, async (event) => {
    isCloudSettingsCaller(event);
    await mutate(() => afterChange('refresh'));
    return { ok: true };
  });
}
