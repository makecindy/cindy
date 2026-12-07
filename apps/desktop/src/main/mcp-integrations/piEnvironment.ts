/**
 * piEnvironment —— pi agent 的 MCP 环境准备(desktop host 侧)。
 *
 * 与 codexEnvironment 同因:pi 是独立子进程(bun 单二进制),没法消费 in-process
 * JS McpServer instance;把各 provider 的 instance 经 streamable-HTTP bridge
 * (复用 codexHttpBridge —— localhost-only + bearer token)暴露出去,PiAgent 把
 * {token, servers} 经 env 交给 pi 内的 cindy-bridge extension 注册成工具。
 *
 * session 身份(orca / 会话身份类工具能绑定当前 pi 会话):
 *  - bridge 是懒启动单例(所有 pi 会话共享 HTTP server + server 工厂)。
 *  - 带 sessionId 的会话:在 bridge 上 registerSessionCtx + 给该会话的 server URL
 *    打 `?session=<id>&instance=<opaque>` 路由 —— 与远端 Claude Code 的身份通道同机制。工具 handler
 *    经 getLiziMcpSessionContext() 拿到 {agentKind:'pi', sessionId, ...},
 *    start_team/create_worker 据此绑定 Lead(否则回落 LEAD_NOT_SUPPORTED)。
 *  - 匿名会话(无 sessionId):不注册、URL 不带 query,走无 ctx 兜底(行为同改动前)。
 *  - 关键不变量:URL 带 `?session=` 但 bridge 未注册该 id → 401 fail-closed 打死
 *    该会话全部 pi 工具。故"注册"与"打 query"必须成对:register-before-return /
 *    dispose-on-close,二者其一缺失即 401 或 ctx 泄漏。
 *
 * 外部 HTTP MCP:
 *  - host 解析 provider 的 env 引用，把 header 真值重映射到 Pi 专用 env 名；
 *    CINDY_PI_MCP_BRIDGE 只携带 env 引用，extension 再直连用户显式配置的 URL。
 *  - 认证值不从 host assembly 回传 renderer，也不进入 process args 或日志。
 *
 * 生命周期:environment 懒启动单例。本地 bridge 挂了时仍保留有效 remote servers；
 * 两类 server 都不可用才返回 null，让 pi 跑纯内置工具。
 */

import { createHmac, randomBytes } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  isBotMcpServerAllowed,
  type McpProvider,
  type McpProviderContext,
  type PiExtraSpawnConfig,
  type PiExtraSpawnConfigContext,
} from '@cindy/maker-core';

import { getLiziMcpSessionContext, type LiziMcpSessionContext } from '@cindy/mcps';

import type { Logger as MakerLogger } from '@cindy/maker-core';
import type { CodexHttpBridge } from './codexHttpBridge.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
  readAllowedBuiltinPluginIds,
  readDisabledBuiltinPluginIds,
} from './codexBuiltinToolPolicy.js';
import {
  isOrcaWorkerVendorOptions,
  isSlackSessionEnabled,
  ORCA_WORKER_BRIDGE_MCP_SERVER_NAME,
  SLACK_MCP_SERVER_NAME,
} from './sessionMcpGating.js';
import {
  CINDY_MAKE_MCP_SERVER_NAME,
  isCindyMakeVendorOptions,
} from '../../shared/cindyMakeSession.js';
import { pluginIdForKnownProviderName } from '../maker-host/plugins/builtin-plugins.js';
// 直接取 plugins 模块的 registry 单例,不经 maker-host/index.ts —— 后者 import pi-host,
// 从 mcp-integrations 反向 import 会成环。
import { createPluginRegistry } from '../maker-host/plugins/index.js';
import { isAllowedRemoteMcpUrl, isDesktopLoopbackMcpUrl } from './piMcpTransport.js';
import { RUNTIME_MCP_NAMES_KEY } from '../maker-host/agentCapabilityCatalog.js';
import { hasImChannelVendorOptions } from '../../shared/botImConnection.js';
import { REMOTE_COLLAB_SERVER_NAMES } from './codexHttpBridge.js';
import { CustomMcpProvider } from './custom-mcp-provider.js';


interface StartedPiBridge {
  bridge: CodexHttpBridge | null;
  serverNames: string[];
  serverDisplayNames: Record<string, string>;
  remoteServers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'];
  mcpEnv: Record<string, string>;
  generation: number;
  refs: number;
  retired: boolean;
  shutdownPromise: Promise<void> | null;
}

/** Shared MCP transport with launcher-owned runtime and credentials. */
export function createPiEnvironment(ports: { startCodexHttpBridge: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['startCodexHttpBridge']; withMcpRouteIdentity: ReturnType<typeof import('./codexHttpBridge.js').createCodexHttpBridgeRuntime>['withMcpRouteIdentity']; ensureMcpProvidersReady?: () => Promise<void>; }) {
const { startCodexHttpBridge, withMcpRouteIdentity } = ports;


let startPromise: Promise<StartedPiBridge | null> | null = null;
let activeGeneration: StartedPiBridge | null = null;
let environmentEpoch = 0;
let shutdownEpoch = 0;
let nextGeneration = 0;
let providerSnapshot: McpProvider[] | null = null;

function providersChanged(providers: McpProvider[]): boolean {
  return providerSnapshot !== null && (providerSnapshot.length !== providers.length
    || providerSnapshot.some((provider, index) => provider.name !== providers[index]?.name
      || (provider instanceof CustomMcpProvider && provider !== providers[index])));
}
const generations = new Set<StartedPiBridge>();
// 轮 40-w4-t10 MEDIUM:关停门闩 —— shutdownPiEnvironment 期间 ensureBridge
// 不得重启 bridge(否则「界面以为已关/旧会话收口, 实际又冒出新 bridge」)。
let environmentShuttingDown = false;
// 轮 41 CRITICAL:session token 由「每次 randomBytes」改为「进程级 key + sessionId
// 确定性派生」—— 修复"正常对话期间突然 kill"根因:旧实现每次重建 spawn env 都生成
// 新 token → CINDY_PI_MCP_BRIDGE 变 → envHash 必变 → daemon ensure(restart:true)
// 判定 envHash mismatch → kill + respawn。断链重连(SSH 抖动)一次就杀一次 pi,
// 「断链保活 / 纯 attach」语义完全失效。
// 派生 token:同一进程内同 session 重连 → 同 token → envHash 稳定 → attach 保活;
// 进程重启 → key 变 → 新 token → pi 也随重启重建, 一致。安全性保持 R5 C-2:
// HMAC 单向, 泄漏一个 session 的 token 推不出 key、伪造不了其它 session。
const PI_BRIDGE_SESSION_KEY = randomBytes(32);
const REMOTE_MCP_STARTUP_TIMEOUT_MS = 10_000;
const REMOTE_MCP_REQUEST_TIMEOUT_MS = 600_000;

function cloneRemoteServers(
  servers: StartedPiBridge['remoteServers'],
): StartedPiBridge['remoteServers'] {
  return servers.map((server) => ({
    ...server,
    ...(server.remote
      ? { remote: { ...server.remote, headerEnvVars: { ...server.remote.headerEnvVars } } }
      : {}),
  }));
}

function selectMcpEnvForServers(
  servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'],
  source: Readonly<Record<string, string>>,
): Record<string, string> {
  const referenced = new Set(
    servers.flatMap((server) => Object.values(server.remote?.headerEnvVars ?? {})),
  );
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => referenced.has(name)),
  );
}

function shutdownGeneration(started: StartedPiBridge): Promise<void> {
  if (!started.shutdownPromise) {
    started.shutdownPromise = (started.bridge?.shutdown() ?? Promise.resolve())
      .then(() => {
        generations.delete(started);
      })
      .catch((err) => {
        // 轮 40-w4-t14 MEDIUM:shutdown 失败不得静默吞掉 —— bridge 进程/端口
        // 可能仍活着, 直接删 generation 会让调用方误以为已回收, 下次 ensureBridge
        // 又新建一份形成资源叠加。失败保留 generation(带错误标记), 由后续
        // shutdownPiEnvironment 的强制收口或诊断路径处理。
        // 轮 40-w4-t16 MEDIUM(修复的修复):失败后必须**清空 shutdownPromise** ——
        // 否则 promise 已 settled(reject), 后续 shutdownGeneration 复用同一
        // promise 永远不重试, 该 generation 残留到进程结束。
        started.shutdownPromise = null;
        console.error('[pi-env] bridge shutdown failed — generation retained for retry/diagnosis', {
          generation: started.generation,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
  return started.shutdownPromise;
}

function retireGeneration(started: StartedPiBridge): void {
  started.retired = true;
  if (started.refs === 0) void shutdownGeneration(started);
}

function releaseGeneration(started: StartedPiBridge): void {
  if (started.refs > 0) started.refs -= 1;
  if (started.retired && started.refs === 0) void shutdownGeneration(started);
}

/**
 * 为一次 pi startSession 准备 MCP 桥配置。
 *
 * bridge 单例懒启动并缓存;每次调用按传入 sessionCtx 产出 per-session 的
 * server URL(带/不带 `?session=`)并做对应的身份注册。
 */
async function getPiExtraSpawnConfig(
  providers: McpProvider[],
  logger: MakerLogger,
  sessionCtx?: PiExtraSpawnConfigContext,
): Promise<PiExtraSpawnConfig | null> {
  const observedShutdownEpoch = shutdownEpoch;
  await ports.ensureMcpProvidersReady?.();
  if (environmentShuttingDown || observedShutdownEpoch !== shutdownEpoch) return null;
  const vendorOptions = sessionCtx ? (sessionCtx.vendorOptions ??= {}) : {};
  vendorOptions[RUNTIME_MCP_NAMES_KEY] = [];
  const started = await ensureBridge(providers, logger);
  if (!started) return null;
  // JS 同步段内完成“确认未退役 + 加 lease”，invalidate 不会插进中间。
  if (started.retired) return getPiExtraSpawnConfig(providers, logger, sessionCtx);
  started.refs += 1;

  const { bridge, serverNames, serverDisplayNames, remoteServers, mcpEnv } = started;
  const sessionId = sessionCtx?.sessionId?.trim();
  let disposed = false;
  const disposeLease = (): void => {
    if (disposed) return;
    disposed = true;
    releaseGeneration(started);
  };

  const disabledPluginIds = sessionId
    ? (readDisabledBuiltinPluginIds(sessionCtx?.vendorOptions) ??
      createPluginRegistry().getDisabledRuntimePluginIds(sessionCtx?.workingDir ?? ''))
    : [];
  const allowedPluginIds = sessionId
    ? readAllowedBuiltinPluginIds(sessionCtx?.vendorOptions)
    : null;
  // collab 全局禁用时与 CC/Codex 同闸门:剥掉 orca 类协同 server(cindy_orca /
  // orca_worker_bridge),避免禁用后 pi 仍能建队/发消息(R5 配置审计 H-7)。
  // 只按名字剥协同 server —— cindy_memory / ghost / 外部 HTTP MCP 与 collab
  // 无关,照常注入(CC 的 selectRemoteInjectableServerNames 同语义)。
  // issue #4734: 全局「协同模式」开关只约束**后续新建** Team / Worker(设置页文案:
  // 关闭后仅影响后续新建的任务, 不会中止当前 Worker)。已经属于 active Team 的
  // Lead / Worker(start_team / create_worker 写入 vendorOptions.orcaRole)在每一轮
  // 重建 Pi MCP 描述时必须保留协同 server —— 否则 Worker 下一轮直接失去
  // orca_worker_bridge, send_to_lead 报 UNKNOWN_SERVER 而文本回复仍被界面桥接,
  // 失效不易察觉。只有显式结束 Team(orcaRole 被清)才移除。项目级 / 冻结伙伴的
  // 显式停用列表仍优先: 那是明确的策略, 不是"以后不再协同"的全局开关。
  const orcaRole = (sessionCtx?.vendorOptions as Record<string, unknown> | undefined)?.orcaRole;
  const activeTeamMember = orcaRole === 'lead' || orcaRole === 'worker';
  const collabEnabled =
    (createPluginRegistry().isEnabled('collab') || activeTeamMember)
    && !disabledPluginIds.includes('collab');
  const capabilityGated = (servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers']) =>
    servers.filter((server) => {
      if (server.name === 'cindy_memory' && sessionCtx?.memoryEnabled !== true) return false;
      // Cindy Make 个人版工具只给带标记的任务;匿名会话与普通任务一律不见(fail-closed)。
      if (
        server.name === CINDY_MAKE_MCP_SERVER_NAME
        && !isCindyMakeVendorOptions(sessionCtx?.vendorOptions)
      ) return false;
      // Telegram Bot API 直通只给带 Telegram 渠道标记的会话(专线 chat / 伙伴绑了 Telegram);
      // 共享 bridge 上它常注册, 可见性在这里按会话收。
      if (
        server.name === 'cindy_telegram_bot'
        && !hasImChannelVendorOptions(sessionCtx?.vendorOptions, 'telegram')
      ) return false;
      if (server.name === 'cindy_imessage' && !hasImChannelVendorOptions(sessionCtx?.vendorOptions, 'imessage')) return false;
      // orca_worker_bridge 仅供 Orca Worker / 远端 Worker 上报 Lead，普通会话和 Lead 会话过滤掉。
      if (
        server.name === ORCA_WORKER_BRIDGE_MCP_SERVER_NAME
        && !isOrcaWorkerVendorOptions(sessionCtx?.vendorOptions)
      ) return false;
      // cindy_slack 在共享 bridge 预先注册以便绑定后无需重启其他活跃会话，逐会话按实时绑定状态过滤。
      if (
        server.name === SLACK_MCP_SERVER_NAME
        && !isSlackSessionEnabled(providers, 'pi', {
          workingDir: sessionCtx?.workingDir,
          vendorOptions: sessionCtx?.vendorOptions,
        })
      ) return false;
      if (!isBotMcpServerAllowed(sessionCtx?.botMcpPolicy, server.name)) return false;
      if (!collabEnabled && REMOTE_COLLAB_SERVER_NAMES.has(server.name)) return false;
      // Custom HTTP MCPs are `s.remote` and skip the SSH URL rewriter. Desktop
      // loopback would hit the remote machine itself, not the desktop service.
      if (sessionCtx?.remoteHostId && server.remote) {
        try {
          if (isDesktopLoopbackMcpUrl(new URL(server.url))) return false;
        } catch {
          return false;
        }
      }
      const pluginId = pluginIdForKnownProviderName(server.name);
      if (pluginId) {
        return !disabledPluginIds.includes(pluginId)
          && (!allowedPluginIds || allowedPluginIds.includes(pluginId));
      }
      // cindy is the always-on plugin gateway (ghost_list / ghost_info / ghost_call).
      // It has no plugin id on purpose — empty ghost_list, not a missing server.
      // Frozen Bot allowlists therefore must not treat it as an unknown host provider.
      if (server.name === 'cindy') return true;
      // Use the exact frozen capability snapshot for every provider, including
      // shared host providers without an optional toolset id.
      if (allowedPluginIds) {
        const policy = sessionCtx?.botMcpPolicy;
        const entry = policy?.catalog.find((item) => item.name === server.name);
        if (!entry || entry.available === false) return false;
        // Inheritance was resolved at session preparation, keeping this turn stable.
        return policy?.configured.includes(server.name) === true;
      }
      return true;
    });

  // The legacy flag enables companion facades; the bridge separately checks
  // whether memory is mounted. Helper capabilities must survive memory being off.
  const buildSessionBridge = (
    servers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'],
  ): NonNullable<PiExtraSpawnConfig['mcpBridge']> => {
    // The catalog and live bridge context share this runtime's actual descriptor,
    // after toolset, MCP, session and transport filtering. Do not rederive policy.
    vendorOptions[RUNTIME_MCP_NAMES_KEY] = servers.map((server) => server.name);
    return {
      token: bridge?.token ?? '',
      servers,
      ...((sessionCtx?.botMcpPolicy || sessionCtx?.memoryScopeKey?.startsWith('bot:'))
        && servers.some((server) => server.name === 'cindy_memory' || server.name === 'cindy_helper')
        ? { botMemoryFacade: true }
        : {}),
    };
  };

  // 匿名会话:不注册身份、URL 不带 query。工具 handler 拿不到 ctx 时回落业务
  // 错误码(如 LEAD_NOT_SUPPORTED)—— 与改动前一致,不打 401。
  if (!sessionId) {
    const servers = capabilityGated([
      ...(bridge ? serverNames.map((name) => ({
        name,
        ...(serverDisplayNames[name] ? { displayName: serverDisplayNames[name] } : {}),
        url: bridge.url(name),
      })) : []),
      ...cloneRemoteServers(remoteServers),
    ]);
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: disposeLease,
    };
  }

  // 纯外部 HTTP generation 不需要 localhost bridge 的 session 路由；仍持 lease，
  // 让配置变更后的旧活动会话继续使用其启动时快照。
  if (!bridge) {
    const servers = capabilityGated(cloneRemoteServers(remoteServers));
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
        token: '',
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      disposeSessionCtx: disposeLease,
    };
  }

  // 带 sessionId:注册身份 ctx,再给该会话的 server URL 打 `?session=` 路由。
  // 项目级普通工具策略在此按会话 workdir 冻结进 vendorOptions(与 Codex 的
  // registerCodexMcpThreadContext 同键同语义):bridge 的 per-call gate 据此阻断本项目
  // 停用的内置工具,后续 Settings 变更不影响已在跑的会话(codex review)。
  // PiAgent 传入的是该 session 专属的可变副本。这里必须保留同一引用：start_team
  // 成功后 MakerSession.setVendorOptions 会原地写入 Lead 身份，既有 HTTP MCP handler
  // 要在下一次 create_worker 调用时立即看到。复制对象会把 bridge 永久冻结在启动态。
  vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY] = disabledPluginIds;
  if (allowedPluginIds) {
    vendorOptions[CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY] = allowedPluginIds;
  }
  const liziCtx: LiziMcpSessionContext = {
    agentKind: sessionCtx?.agentKind ?? 'pi',
    sessionId,
    ...(sessionCtx?.sessionInstanceId ? { sessionInstanceId: sessionCtx.sessionInstanceId } : {}),
    workingDir: sessionCtx?.workingDir ?? '',
    // SSH 任务不在本机运行；插件工具据此拒绝读取本机图片、借用本机出网。
    ...(sessionCtx?.remoteHostId ? { remoteHostId: sessionCtx.remoteHostId } : {}),
    // Maker Memory 作用域键 (Cindy Bot 会话恒为 `bot:<botId>`): cindy_memory 的
    // withStore 优先用它定位 store。不透传的话工具侧只剩 workingDir 回落 ——
    // 模型读到的是伙伴记忆索引、写进去的却是项目记忆 (两张皮)。
    ...(sessionCtx?.memoryScopeKey ? { memoryScopeKey: sessionCtx.memoryScopeKey } : {}),
    vendorOptions,
    mcpCallerKind: sessionCtx?.mcpCallerKind ?? 'unknown',
    mcpCallerAttested: sessionCtx?.mcpCallerAttested === true,
  };
  // 同 session 重建(resume/reattach)直接覆盖注册,注册表以 sessionId 为 key,
  // 天然不累积。必须在返回(即 spawn)前完成 —— cindy-bridge extension 一起进程
  // 就会带 `?session=` 发 initialize,注册晚于它即 401。
  try {
    bridge.registerSessionCtx(sessionId, liziCtx);
  } catch (error) {
    disposeLease();
    throw error;
  }
  // per-session bridge token:与主 token 同权但按会话隔离 —— 该 token 会随
  // spawn env 进入 pi 进程(远端场景落入 env-file),单个会话凭证面泄漏不殃及
  // 其它会话与本地 codex 主 token(R5 安全审计 C-2)。必须与 registerSessionCtx
  // 成对注册:token 仅当 URL query 命中本 session 时才被 bridge 接受。
  // 轮 41 CRITICAL:确定性派生(进程级 key + sessionId HMAC, 64 hex 与旧形状一致)
  // —— 同 session 断链重连/恢复复用同一 token, envHash 稳定, daemon 纯 attach
  // 保活生效;桌面重启 → key 变 → 新 token → pi 重建, 两两一致。
  const sessionToken = createHmac('sha256', PI_BRIDGE_SESSION_KEY).update(sessionId).digest('hex');
  let tokenGeneration: number | undefined;
  try {
    tokenGeneration = bridge.registerSessionToken(sessionId, sessionToken);
  } catch (error) {
    bridge.unregisterSessionCtx(sessionId, liziCtx);
    disposeLease();
    throw error;
  }
  let receiptRecorder: {
    take: NonNullable<PiExtraSpawnConfig['takeMcpToolResult']>;
    clear: () => void;
    dispose: () => void;
  } | undefined;
  try {
    if (sessionCtx?.recordMcpToolResults === true && bridge.enableMcpToolResultRecording) {
      receiptRecorder = bridge.enableMcpToolResultRecording(sessionId, sessionCtx.sessionInstanceId);
    }
    const servers = capabilityGated([
      ...serverNames.map((name) => ({
        name,
        ...(serverDisplayNames[name] ? { displayName: serverDisplayNames[name] } : {}),
        url: withMcpRouteIdentity(bridge.url(name), {
          sessionId,
          sessionInstanceId: sessionCtx?.sessionInstanceId,
        }),
      })),
      ...cloneRemoteServers(remoteServers),
    ]);
    return {
      mcpBridge: {
        ...buildSessionBridge(servers),
        token: sessionToken,
      },
      mcpEnv: selectMcpEnvForServers(servers, mcpEnv),
      // expectedCtx 代际比较由 bridge.unregisterSessionCtx 内部按引用做:同
      // session 覆盖注册后,旧 close 的迟到 dispose 不误删新 ctx。token 注销
      // 同理(expectedToken 比较),成对清理。
      // 实例级 transport 必须先按 sessionInstanceId 精准关闭:若新实例已覆盖
      // sessionCtxById,unregisterSessionCtx 会按引用保护早退、跳过按 sessionId
      // 清扫,没有这一步旧实例名下 15–20+ 个 McpServer 会长期滞留主进程堆。
      disposeSessionCtx: () => {
        try {
          receiptRecorder?.dispose();
        } finally {
          try {
            if (sessionCtx?.sessionInstanceId) {
              bridge.closeSessionInstance(sessionCtx.sessionInstanceId);
            }
          } finally {
            try {
              bridge.unregisterSessionCtx(sessionId, liziCtx);
            } finally {
              try {
                bridge.unregisterSessionToken(sessionId, sessionToken, tokenGeneration);
              } finally {
                disposeLease();
              }
            }
          }
        }
      },
      ...(sessionCtx?.sessionInstanceId
        ? {
            // Per-run cleanup (e.g. remote-agent idle reclaim/slot yield) clears stale receipts
            // and closes old transports, but keeps recording registered for reconnect on the same mcp.
            closeSessionInstance: () => {
              receiptRecorder?.clear();
              bridge.closeSessionInstance(sessionCtx.sessionInstanceId!);
            },
          }
        : {}),
      ...(receiptRecorder ? { takeMcpToolResult: receiptRecorder.take } : {}),
    };
  } catch (err) {
    // 注册后构造失败必须回滚,否则调用方拿不到 dispose,ctx 永久残留(该 id 的
    // `?session=` 路由一直有效)。
    receiptRecorder?.dispose();
    bridge.unregisterSessionCtx(sessionId, liziCtx);
    bridge.unregisterSessionToken(sessionId, sessionToken, tokenGeneration);
    disposeLease();
    throw err;
  }
}

/**
 * 配置变更只让新会话换代：旧 generation 继续服务已持 lease 的 Pi 会话，最后一个
 * 会话 close 后才关桥。这样撤销/新增工具能作用于新会话，又不会把正在执行的工具
 * 请求从脚下切断。
 */
function invalidatePiEnvironment(): void {
  environmentEpoch += 1;
  const current = activeGeneration;
  activeGeneration = null;
  startPromise = null;
  providerSnapshot = null;
  if (current) retireGeneration(current);
}

async function shutdownPiEnvironment(): Promise<void> {
  // 轮 40-w4-t10 MEDIUM:先置关停门闩再收口 —— 关停期间 ensureBridge fail-closed。
  environmentShuttingDown = true;
  environmentEpoch += 1;
  shutdownEpoch += 1;
  const pending = startPromise;
  const current = activeGeneration;
  activeGeneration = null;
  startPromise = null;
  if (current) current.retired = true;
  await pending?.catch(() => null);
  // 退出/换账号是硬边界：Maker 会话也在关闭，强制收掉所有代际，不等 lease。
  await Promise.all(
    [...generations].map((generation) => {
      generation.retired = true;
      return shutdownGeneration(generation);
    }),
  );
  environmentShuttingDown = false;
}

/**
 * @internal 测试钩子:重置模块级单例状态(ensureBridge 的 startPromise /
 * activeGeneration / generations)。仅在测试文件里调用 —— 生产代码不依赖。
 */
function resetPiEnvironmentForTest(): void {
  startPromise = null;
  activeGeneration = null;
  providerSnapshot = null;
  nextGeneration = 0;
  generations.clear();
  environmentShuttingDown = false;
}

/** bridge 单例懒启动(首个会话触发,失败下次重试)。 */
async function ensureBridge(
  providers: McpProvider[],
  logger: MakerLogger,
): Promise<StartedPiBridge | null> {
  // 轮 40-w4-t10 MEDIUM:关停期间 fail-closed —— 不重启 bridge。
  if (environmentShuttingDown) return null;
  for (;;) {
    // Registry refresh mutates the array in place. A cached bridge must keep its
    // original factories for leased sessions, but new sessions need a new generation.
    if (providersChanged(providers)) {
      invalidatePiEnvironment();
    }
    const observedEpoch = environmentEpoch;
    const observedShutdownEpoch = shutdownEpoch;
    if (!startPromise) {
      providerSnapshot = [...providers];
      const epoch = environmentEpoch;
      const pending = doStart(providerSnapshot, logger.child('pi-environment'))
        .then(async (raw) => {
          // 轮 26 HIGH-2:30s 超时或换代/关停已把 startPromise 清空,
          // 这里若仍注册 generation 会与下次 doStart 双 bridge + 端口泄漏。
          // 对称 .catch 的守卫:stale 结果 await shutdown 丢弃,确保
          // shutdownPiEnvironment() 返回前废弃桥也已关停。
          if (startPromise !== pending) {
            await raw?.bridge?.shutdown().catch(() => {});
            return null;
          }
          if (!raw) return null;
          const started: StartedPiBridge = {
            ...raw,
            generation: ++nextGeneration,
            refs: 0,
            retired: epoch !== environmentEpoch,
            shutdownPromise: null,
          };
          generations.add(started);
          if (started.retired) retireGeneration(started);
          else activeGeneration = started;
          return started;
        })
        .catch((err) => {
          logger.error('pi MCP bridge start failed; pi will run with builtin tools only', {
            message: err instanceof Error ? err.message : String(err),
          });
          if (startPromise === pending) startPromise = null;
          return null;
        });
      startPromise = pending;
    }
    const pending = startPromise;
    let timedOut = false;
    // 轮 24 LOW-6:startPromise 挂起(listen 永不回调等罕见 OS 异常)时不能死等
    // —— 30s 超时后清空 startPromise 返回 null(本次会话无 MCP, 下次会话重试)。
    // 轮 40-w4 HIGH:成功路径必须先 clearTimeout —— 否则 pending 正常 resolve
    // 后 timer 30s 迟到仍清空 startPromise, 下次会话重建 bridge, 旧 generation
    // 不退休泄漏(重复端口/MCP maps)。
    const started = await Promise.race([
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          if (startPromise === pending) startPromise = null;
          resolve(null);
        }, 30_000);
        timer.unref?.();
        // pending settle(成功/失败)即取消超时 —— 成功路径 startPromise 保留
        // 该已完成的 pending(缓存命中), 超时不再触发。
        void pending.then(
          () => clearTimeout(timer),
          () => clearTimeout(timer),
        );
      }),
      pending,
    ]);
    if (timedOut || environmentShuttingDown || observedShutdownEpoch !== shutdownEpoch) {
      return null;
    }
    if (!started) {
      // invalidatePiEnvironment() 在 doStart 在途期间触发时，旧 pending 会废弃旧桥并返回
      // null；此时不是超时也不是关停，按新 epoch 重试启动，避免在途 ACP/Pi 会话误降级为无 MCP。
      if (observedEpoch !== environmentEpoch) continue;
      return null;
    }
    if (providersChanged(providers)) {
      invalidatePiEnvironment();
      continue;
    }
    if (!started.retired) return started;
    if (startPromise === pending) startPromise = null;
  }
}

async function doStart(
  providers: McpProvider[],
  logger: MakerLogger,
): Promise<Pick<StartedPiBridge, 'bridge' | 'serverNames' | 'serverDisplayNames' | 'remoteServers' | 'mcpEnv'> | null> {
  // factory 阶段没有 per-session 信息,控制类工具通过 getSessionContext 在
  // tool-call 时读当前 session ctx —— 该 ctx 由 bridge 的 `?session=` 路由在
  // runWithLiziMcpSessionContext 里注入(见本文件顶部说明)。
  const ctx: McpProviderContext = {
    agentKind: 'pi',
    workingDir: '',
    vendorOptions: {},
    getSessionContext: () => {
      const active = getLiziMcpSessionContext();
      if (
        active?.agentKind !== 'pi' &&
        active?.agentKind !== 'codex' &&
        active?.agentKind !== 'claude-code'
      ) {
        return undefined;
      }
      return {
        agentKind: active.agentKind,
        workingDir: active.workingDir,
        ...(active.memoryScopeKey ? { memoryScopeKey: active.memoryScopeKey } : {}),
        ...(active.remoteHostId ? { remoteHostId: active.remoteHostId } : {}),
        vendorOptions: active.vendorOptions,
        sessionId: active.sessionId,
        mcpCallerKind: active.mcpCallerKind,
        mcpCallerAttested: active.mcpCallerAttested,
        ...(active.sessionInstanceId ? { sessionInstanceId: active.sessionInstanceId } : {}),
        getSessionContext: ctx.getSessionContext,
      };
    },
  };

  const serverFactories: Parameters<typeof startCodexHttpBridge>[0]['serverFactories'] = Object.create(null);
  const serverDisplayNames: Record<string, string> = Object.create(null);
  const pluginIdByServerName: Record<string, string> = Object.create(null);
  const remoteServers: NonNullable<PiExtraSpawnConfig['mcpBridge']>['servers'] = [];
  const mcpEnv: Record<string, string> = Object.create(null);
  let nextRemoteSecret = 0;
  for (const provider of providers) {
    // 空 workdir 快照下,普通工具的项目级 gate 已在 mcp-providers 的 isEnabled 里对
    // pi 延迟(deferOrdinaryGate),此处 isEnabled 只剔掉结构性不可用(如未登录/无 source)
    // 的 provider;项目级启停改由 bridge 按会话 workdir 冻结策略在每次 tools/call 复核。
    if (provider.isEnabled && !provider.isEnabled(ctx)) continue;

    let codexConfig: ReturnType<NonNullable<McpProvider['toCodexMcpConfig']>> | undefined;
    try {
      codexConfig = provider.toCodexMcpConfig?.(ctx);
    } catch {
      logger.warn('pi bridge: skipping provider whose MCP config could not be built', {
        providerName: provider.name,
      });
      continue;
    }
    if (codexConfig?.type === 'http') {
      let providerEnv: Record<string, string> | null | undefined;
      try {
        providerEnv = await provider.getExtraEnv?.(ctx);
      } catch {
        logger.warn(
          'pi bridge: skipping remote HTTP MCP provider whose environment could not be built',
          {
            providerName: provider.name,
          },
        );
        continue;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(codexConfig.url);
      } catch {
        logger.warn('pi bridge: skipping remote HTTP MCP provider with invalid URL', {
          providerName: provider.name,
        });
        continue;
      }
      // 自定义 MCP 的 host allowlist 是用户显式保存的 endpoint；不复用 SSH 入站 bridge
      // 的 server-name allowlist。公网/局域网必须 HTTPS，HTTP 仅放行明确 loopback，避免
      // bearer / API-key 与 MCP 内容在链路上明文。明文 allowlist 与 Pi spawn 的
      // mergeLoopbackNoProxy 完全一致，避免 127/8 中其它地址经 HTTP_PROXY 泄密；同时
      // 拒绝 URL 内嵌凭证和非 web 协议。
      if (!isAllowedRemoteMcpUrl(parsedUrl)) {
        logger.warn(
          'pi bridge: skipping remote HTTP MCP provider outside the URL security boundary',
          {
            providerName: provider.name,
          },
        );
        continue;
      }

      const resolvedHeaders = new Headers();
      let invalidReason: 'missing-bearer' | 'missing-header' | 'invalid-header' | null = null;
      if (codexConfig.bearerTokenEnvVar) {
        const token = providerEnv?.[codexConfig.bearerTokenEnvVar];
        if (!token) invalidReason = 'missing-bearer';
        else resolvedHeaders.set('authorization', `Bearer ${token}`);
      }
      if (!invalidReason) {
        for (const [headerName, envName] of Object.entries(codexConfig.envHttpHeaders ?? {})) {
          if (!providerEnv || !Object.prototype.hasOwnProperty.call(providerEnv, envName)) {
            invalidReason = 'missing-header';
            break;
          }
          try {
            // Headers validates both the field name and CR/LF in its secret value. Explicit
            // Authorization headers intentionally override bearer, matching CustomMcpProvider.
            resolvedHeaders.set(headerName, providerEnv[envName]!);
          } catch {
            invalidReason = 'invalid-header';
            break;
          }
        }
      }
      if (invalidReason) {
        logger.warn('pi bridge: skipping remote HTTP MCP provider with incomplete authentication', {
          providerName: provider.name,
          reason: invalidReason,
        });
        continue;
      }

      const headerEnvVars: Record<string, string> = Object.create(null);
      for (const [headerName, value] of resolvedHeaders.entries()) {
        const envName = `CINDY_PI_REMOTE_MCP_SECRET_${nextRemoteSecret++}`;
        headerEnvVars[headerName] = envName;
        mcpEnv[envName] = value;
      }
      remoteServers.push({
        name: provider.name,
        ...(provider.displayName ? { displayName: provider.displayName } : {}),
        url: parsedUrl.href,
        remote: {
          headerEnvVars,
          // Pi RPC 的 ready 请求预算是 30s；extension 会并行探测全部 server，故任一
          // 黑洞 provider 最多占 10s。探测成功后工具调用仍保留长请求预算。
          startupTimeoutMs: REMOTE_MCP_STARTUP_TIMEOUT_MS,
          requestTimeoutMs: REMOTE_MCP_REQUEST_TIMEOUT_MS,
        },
      });
      continue;
    }

    const toClaudeSdkConfig = provider.toClaudeSdkConfig;
    if (!toClaudeSdkConfig) continue;

    const createServer = (startup?: LiziMcpSessionContext): McpServer => {
      const cfg = toClaudeSdkConfig.call(provider, startup
        ? { ...ctx, ...startup, agentKind: ctx.agentKind, getSessionContext: ctx.getSessionContext }
        : ctx) as { type?: string; instance?: unknown } | null;
      if (cfg?.type !== 'sdk' || !cfg.instance) {
        throw new Error(`provider ${provider.name} did not return an SDK McpServer instance`);
      }
      return cfg.instance as McpServer;
    };

    let firstInstance: McpServer | null;
    try {
      firstInstance = createServer();
    } catch (err) {
      logger.warn('pi bridge: skipping provider (no SDK instance)', {
        providerName: provider.name,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    serverFactories[provider.name] = (startup) => {
      if (startup) return createServer(startup);
      if (firstInstance) {
        const instance = firstInstance;
        firstInstance = null;
        return instance;
      }
      return createServer();
    };
    if (provider.displayName?.trim()) serverDisplayNames[provider.name] = provider.displayName.trim();
    // 首方内置 provider 才带 plugin 策略;自定义 MCP 不继承(pluginIdForKnownProviderName 返 null)。
    const pluginId = pluginIdForKnownProviderName(provider.name);
    if (pluginId) pluginIdByServerName[provider.name] = pluginId;
  }

  const names = Object.keys(serverFactories);
  if (names.length === 0 && remoteServers.length === 0) {
    logger.warn('pi bridge: no MCP providers available; pi runs with builtin tools only');
    return null;
  }

  // pluginIdByServerName 让 bridge 对策略工具启用 per-call gate:按会话 ctx 里冻结的
  // disabled 列表(getPiExtraSpawnConfig 注入)阻断项目停用的工具(codex review)。
  let bridge: CodexHttpBridge | null = null;
  if (names.length > 0) {
    try {
      bridge = await startCodexHttpBridge({ serverFactories, pluginIdByServerName, logger });
    } catch (err) {
      // 轮 40-w4-t16 MEDIUM(日志盲区):不带 err 会让端口冲突/factory 异常/
      // 初始化 bug 折叠成同一种「start failed」, 诊断拿不到根因。
      logger.error('pi bridge: local MCP bridge start failed', {
        providers: names.length,
        error: err instanceof Error ? err.message : String(err),
      });
      if (remoteServers.length === 0) return null;
    }
  }
  const serverNames = bridge ? names : [];
  logger.info('pi MCP environment ready', {
    localServers: serverNames.length,
    remoteServers: remoteServers.length,
    ...(bridge ? { port: bridge.port } : {}),
  });
  return { bridge, serverNames, serverDisplayNames, remoteServers, mcpEnv };
}
return { getPiExtraSpawnConfig, invalidatePiEnvironment, shutdownPiEnvironment, resetPiEnvironmentForTest };
}
