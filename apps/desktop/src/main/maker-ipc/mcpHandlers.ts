/**
 * mcp:custom:* IPC handlers —— 用户自定义 MCP 服务器**配置** CRUD（配置入 localDb）。
 *
 *   - MCP_CUSTOM_LIST（只读：列出当前账号的自定义 MCP）。
 *   - MCP_CUSTOM_CREATE / UPDATE / DELETE（CRUD）。
 *
 * bearer token **不经这些 handler**：renderer 用通用 safe-storage IPC 写 `mcp_token_<id>`，
 * delete 时同样由 renderer 经通用 safe-storage-remove 清 token。
 *
 * 副作用（CRUD 成功后刷新两个 agent 的 mcpProviders 数组 + 广播 MCP_CHANGED）经 deps 注入，
 * handler body 可脱 Electron 用 IpcHarness + 内存 db 直接 invoke 单测（规则 14）。
 */

import { z } from 'zod';
import { extractIpcError } from '../../shared/ipcError.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isCloudManagementInvocation } from '../host-settings/managementCalls.js';
import { ALL_MAKER_ENGINE_KINDS, type MakerAgentKindWire } from '../../shared/agentKindConversion.js';
import type { CustomMcpListContext } from '../../shared/customMcp.js';
import type { McpDuplicateChoice, McpDuplicateReport } from '../../shared/customMcp.js';
import { BOT_MODEL_CHAIN_INPUT_MAX, normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';
import type { BotProfileRuntimeDeps } from './botProfileRuntime.js';
import {
  createCustomMcpServer,
  customMcpServerExists,
  deleteCustomMcpServer,
  listCustomMcpServers,
  updateCustomMcpServer,
  validateCustomMcpConfig,
  type CustomMcpConfig,
} from '../maker-host/custom-mcp-store.desktop.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface McpHandlerDeps {
  listDuplicates?(): Promise<McpDuplicateReport>;
  chooseDuplicate?(id: string, choice: McpDuplicateChoice | null): Promise<boolean>;
  /** Same registered runtime catalog used by Bot capability tools and hydration. */
  listMcpServers(context: { agentKind: MakerAgentKindWire; remoteHostId?: string }): ReturnType<NonNullable<BotProfileRuntimeDeps['listMcpServers']>>;
  resolveBotContext(sessionId: string, chain?: BotModelRoute[]): Promise<{
    agentKind: CustomMcpListContext['agentKind']; agentDeviceId?: string | null; remoteHostId?: string;
  } | null>;
  /** CRUD 成功后刷新 agent mcpProviders 数组（生产 = refreshCustomMcpProviders）。 */
  refreshProviders(): Promise<void>;
  /** CRUD 成功后广播变更（生产 = 向所有窗口 send MCP_CHANGED）。 */
  broadcastChanged(): void;
  /**
   * 失效 Codex 本地 app-server 使新 MCP 配置对下个 codex 会话生效（可选，生产注入）。
   *
   * refreshProviders 只更新内存 mcpProviders 数组；Claude 每个会话重新 buildMcpServers 即时生效，
   * 但 Codex 的 extraArgs/extraEnv 在 codexEnvironment 的模块级 `cached` 里被冻住，后续会话复用旧
   * spawn 配置——不失效则新增 server 不出现、删除 / 换 token 仍残留，直到重启 app。生产实现清
   * codexEnvironment 缓存 + dispose app-server（与 slack 变更同款,best-effort，busy 会话软重启失败
   * 登记空闲重试而不阻塞 CRUD）。测试可省略。
   */
  invalidateCodex?(): Promise<void>;
  /**
   * 内置 MCP server 名（生产 = getBuiltinMcpServerNames）。自定义 MCP 撞上这些名字时
   * 会在装配层顶替内置 server 并继承其审批信任，因此创建 / 更新阶段直接拒收。
   * 省略时不做保留名校验（测试便利）。
   */
  getReservedMcpIds?(): string[];
  /** Main-only token write for new-computer setup (production = safeStorage, same key as Settings). */
  storeMcpToken?(mcpId: string, token: string): boolean;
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

/** Internal receipt only; never returned by the public MCP create IPC. */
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

/**
 * New-computer setup (docs/product-rules/new-device-setup-migration.md) creates a server together
 * with the access token copied from the other computer: same validation and refresh as the
 * settings page, and the token goes straight to this computer's secure storage.
 */
export function createCustomMcpServerFromMain(input: unknown, token: string | null): Promise<void> {
  if (!mainProcessMcpCreate) throw new Error('MCP handlers are not registered');
  return mainProcessMcpCreate(input, token);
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
    // This payload carries what the settings form edits: HTTP headers and a local
    // command's args/env, decrypted so the user can see their own configuration. It is
    // only for the app's own renderer — plugin frames and remote senders must not read
    // credentials that the store encrypted for Main.
    // A managed cloud instance reads the same catalog through Main's own cloud-management
    // adapter (host-settings/managementData.ts) instead of a renderer sender; that path
    // never carries the renderer payload this check protects.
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
    // The cloud-management adapter builds each entry from its endpoint (`new URL(server.url)`),
    // and a local stdio row has none: one saved stdio MCP would throw there and hide every MCP
    // entry. A stdio command is this computer's own tool and cannot move to another machine, so
    // the cloud-management view simply leaves those rows out.
    const servers = cloudManagement ? stored.filter((server) => server.transport !== 'stdio') : stored;
    if (!runtime) return { servers };
    const engineKind = runtime.agentKind;
    const agentKind = engineKind === 'acp' ? 'pi' : engineKind;
    const catalog = await deps.listMcpServers({ agentKind, remoteHostId: runtime.remoteHostId });
    const available = new Set(catalog
      .filter((entry) => entry.source === 'custom' && entry.available !== false)
      .map((entry) => entry.name));
    return {
      agentKind,
      // A peer can supply the engine while the companion's shared Skills belong to this
      // computer. Only a local ACP route can use this computer's ACP skill discovery.
      ...(engineKind === 'acp' && !runtime.agentDeviceId ? { engineKind } : {}),
      servers: servers.map((server) => ({ ...server, available: available.has(server.id) })),
    };
  });

  // CRUD 成功后统一收尾：刷新 provider 数组 + 广播 + 失效 Codex app-server。
  async function afterChange(): Promise<void> {
    await deps.refreshProviders();
    deps.broadcastChanged();
    // Codex 失效放最后：即使它慢 / 抛错(busy 会话),UI 列表与 Claude 侧已即时生效。
    // 生产实现自身 best-effort;这里再包一层,保证 CRUD 结果不被 Codex 重启失败带崩。
    try {
      await deps.invalidateCodex?.();
    } catch {
      /* best-effort:Codex 失效失败不影响 CRUD 已落库的结果 */
    }
  }

  async function createConfiguration(input: unknown): Promise<CustomMcpConfig> {
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    if (await customMcpServerExists(config.id)) {
      throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
    }
    await createCustomMcpServer(config);
    return config;
  }

  async function createServer(input: unknown, token: string | null): Promise<void> {
    const config = await createConfiguration(input);
    // Like the settings page: a token that cannot be stored leaves the server to be completed there
    // (the one-time checklist keeps it until a token is saved).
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
      // Return only a registered code, never an exception message or credential value.
      refreshError = extractIpcError(error)?.code ?? 'INTERNAL';
    }
    return { configurationSaved: true, token: tokenResult, refreshError };
  };

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_UPDATE, async (event, input: unknown) => {
    if ((input as Partial<CustomMcpConfig> | null)?.transport === 'stdio') {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds?.() ?? []);
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    const updated = await updateCustomMcpServer(config.id, config);
    if (!updated) throwIpcError('NOT_FOUND', `custom mcp '${config.id}' not found`);
    await afterChange();
    return { ok: true };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_DELETE, async (_event, mcpId: unknown) => {
    if (typeof mcpId !== 'string' || mcpId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'mcpId required');
    }
    await deleteCustomMcpServer(mcpId);
    await afterChange();
    return { ok: true };
  });

  // token-only 后置刷新：renderer 在 safeStorage write/remove 完成后调用，消除竞态窗口。
  // 无 DB 改动；仅重跑 afterChange()（refreshProviders + broadcastChanged + invalidateCodex）。
  registry.handle(MAKER_INVOKE.MCP_CUSTOM_REFRESH, async () => {
    await afterChange();
    return { ok: true };
  });
}
