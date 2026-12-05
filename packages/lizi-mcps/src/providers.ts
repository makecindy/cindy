import type {
  AndroidMcpDeps,
  BrowserMcpDeps,
  ComputerMcpDeps,
  FeishuBotMcpHostDeps,
  WechatBotMcpHostDeps,
  LiziMcpId,
  LiziMcpProvider,
  LiziMcpSessionContext,
  SchedulerMcpDeps,
  SlackHookMcpDeps,
  SshMcpDeps,
  MemoryMcpDeps,
  LspMcpDeps,
} from './types.js';
import type { HostToolRuntime } from './host-tool-runtime.js';
import { createFeishuBotMcpServer, createFeishuCardOnlyMcpServer } from './cindy_feishuBotMcpServer.js';
import { createFeishuLocalMcpServer } from './cindy_feishuLocalMcpServer.js';
import type { FeishuLocalHostPort } from './feishu-local/types.js';
import { createWechatMcpServer } from './cindy_wechatMcpServer.js';
import { createSlackMcpGatewayServer } from './cindy_slackMcpServer.js';
import { createSchedulerHostTools, createSchedulerMcpServer } from './cindy_schedulerMcpServer.js';
import { createSshHostTools, createSshMcpServer } from './cindy_sshMcpServer.js';
import { createCindyMemoryMcpServer } from './cindy_memoryMcpServer.js';
import { createXdtHelperHostTools, createXdtHelperMcpServer, type XdtHelperMcpDeps } from './lizi_xdtHelperMcpServer.js';
import { createCindyDocsHostTools, createCindyDocsMcpServer } from './cindy_docsMcpServer.js';
import type { DocsMcpDeps } from './cindy-docs/types.js';
import { createOrcaMcpServer, type OrcaMcpDeps } from './orca/index.js';
import { createCindyLspMcpServer, detectTypeScriptProject } from './lsp/index.js';
import { createBrowserHostTools, createBrowserMcpServer } from './browser/index.js';
import { createComputerMcpServer } from './computer/index.js';
import { createAndroidMcpServer } from './android/index.js';
import { getLiziMcpSessionContext, resolveLiziMcpSessionContext, runWithLiziMcpSessionContext } from './session-context.js';

export interface CreateLiziMcpProvidersOptions {
  /**
   * Optional allow-list. Omit to enable every MCP whose deps were supplied.
   */
  enabled?: readonly LiziMcpId[];
  android?: AndroidMcpDeps;
  /** Browser automation tools. Host injects the neutral runtime implementation. */
  browser?: BrowserMcpDeps;
  /** Local desktop computer-use tools backed by a host-managed external driver. */
  computer?: ComputerMcpDeps;
  feishuBot?: FeishuBotMcpHostDeps;
  feishuInteractiveCard?: NonNullable<FeishuBotMcpHostDeps['interactiveCard']>;
  feishuInteractiveCardEnabled?: () => boolean;
  /** First-party Host-owned Feishu local CLI toolset; injected by Desktop Main and Node Host. */
  feishuLocal?: FeishuLocalHostPort;
  /** Resolve a session that actually has an interactive setup surface. Omitted hosts fail closed. */
  feishuLocalSetupSessionId?: (context: LiziMcpSessionContext | undefined) => string | null;
  wechatBot?: WechatBotMcpHostDeps;
  /**
   * cindy_slack: Slack 网关工具(经 hook 通道由 slack-hook-server 以托管
   * user token 调 Slack 官方 MCP, 接替退役的 cindy-slack 意识)。
   * workingDir 由 provider 从 ctx 绑定; 共享 bridge 预先注册稳定网关，
   * 普通会话构建仍按绑定及服务端能力门控，实际调用始终复核实时连接与权限。
   * 对应可关插件 id 'slack'。
   */
  slackHook?: Omit<SlackHookMcpDeps, 'workingDir'>;
  scheduler?: SchedulerMcpDeps;
  /**
   * cindy_ssh: 在已配置 SSH 主机上直接执行命令（复用 desktop ConnectionPool 的
   * alias / ssh-agent / key，远端零安装；直连、暂不支持 ProxyJump 跳板——
   * ConnectionPool 既有限制）。deps 的 getPool /
   * ensureReady 必须是 lazy async（desktop 侧 `await import()` remote-ssh 模块
   * 防循环依赖）。对应可关插件 id 'ssh'。
   */
  ssh?: SshMcpDeps;
  /**
   * Maker Memory deps. workdir 由 toClaudeSdkConfig(ctx) 时按 session 绑定, 这里
   * 只需要 host 提供 getManager + 可选 logger。
   */
  memory?: Omit<MemoryMcpDeps, 'workdir'>;
  /**
   * TypeScript LSP MCP. workdir is bound per session. A blank workdir means the
   * host cannot provide per-session context (current Codex bridge), so the
   * provider stays disabled for that path.
   */
  lsp?: Omit<LspMcpDeps, 'workdir'> & { isUserEnabled?: () => boolean };
  /**
   * xdt-helper 无外部依赖,host 仍需显式传(即使 {}) 才会被启用,与其他 server 一致。
   * 传 undefined → 不启用;传 {} 或 { logger } → 启用。
   */
  xdtHelper?: XdtHelperMcpDeps;
  /**
   * cindy_orca MCP server: 多 worker 协同(Orca team)控制工具集。
   * 对应"协同模式"可关插件。deps 注入即激活 9 个 team 工具。
   */
  orca?: OrcaMcpDeps;
  /**
   * cindy_docs(文档工坊): PDF / Word / Excel / PPT 的格式转换原语。
   * 与 xdtHelper 同款 —— 无外部账号依赖,host 仍需显式传(即使 {})才启用。
   * writeDocsOutput 缺省时生成工具不注册；renderHtmlToPdf 缺省时 render_pdf
   * 不注册(本包不 import electron,这些边界能力由 desktop main 闭包注入)。
   * 对应宿主内置能力开关 id 'docs'(不是需要安装的外置 .cindy 插件)。
   */
  docs?: DocsMcpDeps;
}

function selected(
  enabled: ReadonlySet<LiziMcpId> | null,
  id: LiziMcpId,
): boolean {
  return enabled === null || enabled.has(id);
}

function readFeishuChatId(ctx: LiziMcpSessionContext): string | null {
  const raw = ctx.vendorOptions?.feishuChatId;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function readWechatPeerId(ctx: LiziMcpSessionContext): string | null {
  const raw = ctx.vendorOptions?.wechatPeerId;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** 会话来源(如 'slack-hook'),feishu bot 用它在构建期注入渠道路由提示。 */
function readSessionSource(ctx: LiziMcpSessionContext): string | undefined {
  const raw = ctx.vendorOptions?.source;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

/**
 * Authoritative per-call ALS context for cached stateless HostToolRuntimes.
 * `bindHostToolRuntime` installs each invocation's caller context via
 * `runWithLiziMcpSessionContext`; outside an active call this returns
 * `undefined` so `resolveLiziMcpSessionContext` fails closed.
 */
const HOST_TOOLS_ALS_CTX = {
  agentKind: 'claude-code' as const,
  workingDir: '',
  getSessionContext: (): LiziMcpSessionContext | undefined => {
    const active = getLiziMcpSessionContext();
    return active?.getSessionContext ? active.getSessionContext() : active;
  },
};

function bindHostToolRuntime(
  shared: HostToolRuntime,
  ctx: LiziMcpSessionContext,
): HostToolRuntime {
  return {
    ...(shared.list ? { list: shared.list } : {}),
    describe: shared.describe,
    call: (name, args, signal) => {
      const scopedCtx = ctx.getSessionContext ? ctx : resolveLiziMcpSessionContext(ctx);
      return runWithLiziMcpSessionContext(scopedCtx, () => shared.call(name, args, signal));
    },
    close: async () => {},
  };
}

export function createLiziMcpProviders(
  opts: CreateLiziMcpProvidersOptions,
): LiziMcpProvider[] {
  const enabled = opts.enabled ? new Set(opts.enabled) : null;
  const providers: LiziMcpProvider[] = [];

  if (opts.browser && selected(enabled, 'browser')) {
    const buildDeps = (ctx: LiziMcpSessionContext): BrowserMcpDeps => {
      const baseDeps = opts.browser!;
      return {
        ...baseDeps,
        recipeFiles: baseDeps.recipeFiles
          ? () => baseDeps.recipeFiles!(resolveLiziMcpSessionContext(ctx).sessionId)
          : undefined,
        getRuntime: () => {
          const inner = baseDeps.getRuntime();
          return { call: req => {
            const context = resolveLiziMcpSessionContext(ctx);
            if (context.hostCaller?.kind === 'plugin' && baseDeps.getBackendKind?.() === 'rsb-webview') {
              return Promise.resolve({ ok: false, action: req.action, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' as const,
                message: 'Plugins do not support the sidebar browser because they have no task-owned tabs. Use the dedicated browser or your browser.' });
            }
            const sessionId = context.sessionId;
            return inner.call(sessionId ? { ...req, __mcpSessionId: sessionId } as typeof req : req);
          } };
        },
      };
    };
    providers.push({
      name: 'cindy_browser',
      toHostTools: ctx => createBrowserHostTools(buildDeps(ctx)),
      // ctx 注入:agent 实际跑在哪个 chat session 里,backend 必须以那个 session
      // 为操作主体,不能依赖 host 端的 UI-焦点推断(用户提交 prompt 后立刻切到
      // 别的 session,会让 backend 把 tab 落到错误 session)。
      //
      // 用 wrap runtime 模式把 ctx.sessionId 透传到 host backend 路径:每次
      // `runtime.call(req)` 内部把 `__mcpSessionId` 挂到 req 上。vendored runtime
      // 不识别这个字段会忽略;host 端 RsbWebviewBackend 优先读它,fallback 才走
      // `getActiveSessionId`(给非 MCP 路径,如设置页直接调 status 用)。
      //
      // sessionId 必须在 **tool-call 时** 解析,不能只在 factory 期读闭包:Codex
      // HTTP bridge 的 server factory 阶段 ctx 是全局空值(sessionId undefined),
      // 真实 session 由 bridge 按 params._meta.threadId 在 tool-call 时写进
      // AsyncLocalStorage。factory 期绑死闭包会让 Codex agent 的所有浏览器请求
      // 退回 UI-焦点推断 → tab 落进用户正在看的无关 session。
      toClaudeSdkConfig: ctx => ({ type: 'sdk', name: 'cindy_browser', instance: createBrowserMcpServer(buildDeps(ctx)) }),
    });
  }

  if (opts.android && selected(enabled, 'android')) {
    providers.push({
      name: 'cindy_android',
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_android',
        instance: createAndroidMcpServer(opts.android!, {
          sessionId: ctx.sessionId,
          getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        }),
      }),
    });
  }

  if (opts.computer && selected(enabled, 'computer')) {
    const createServer = (ctx: LiziMcpSessionContext) => createComputerMcpServer(opts.computer!, {
      sessionId: ctx.sessionId, getSessionContext: () => resolveLiziMcpSessionContext(ctx),
    });
    providers.push({
      name: 'cindy_computer',
      toHostTools: ctx => createServer(ctx).hostTools,
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_computer',
        instance: createServer(ctx),
      }),
    });
  }

  // lizi_feishu 已于 2026-07-16 摘壳:飞书全部能力(44 精品 + 123 只读直通)
  // 迁入插件 xd-feishu。2026-07-17 起授权也切到插件 OAuth broker
  // (source:'oauth' + tokenBroker:'feishu'),主机 token 刷新链与 scheduler
  // registry 直调均已退役。2026-07-22 起 feishu/ 死代码模块整体删除,其直通面
  // 生成器 + vendored OpenAPI 数据源(原 mcp/generated)迁入独立插件包 ——
  // @cindy/mcps 不再持有任何飞书 OpenAPI 生成物。

  // lizi_mivo 已于 2026-07-13 退役:mivo 全部 13 工具(图/视频/音乐/音效/3D
  // 生成、格式转换、按钮动作、下载)整体迁入插件 xd-mivo(network 槽
  // exchange 二段式凭证 + as:'media'/as:'file' 双路落地),MCP 壳与 mivo
  // 后端一并删除(与 web-search 同模式,MivoClient 无其它消费方,不留后端);
  // 凭证经官方别名表映射老 mivo_api_key 存储键,老用户零迁移。

  // lizi_web_search 已于 2026-07-12 退役:搜索能力整体迁入内置意识
  // cindy-web-search(network 槽自带 brave/tavily 通道),MCP 壳与
  // web-search 后端一并删除(与 lizi_art 不同,无其它消费方,不留后端)。

  // lizi_google 已于 2026-07-13 退役:Google 能力整体迁入内置意识
  // filo-google(oauth 凭证 + 内置 Filo 应用身份),MCP 壳与 google 后端
  // 一并删除;老账号(filoCurrent)由主机启动时一次性搬账进意识保险库。

  // slack(Slack 官方托管 MCP)已于 2026-07-15 退役:能力整体迁入内置意识
  // cindy-slack(电子脑自带最小 MCP 客户端直连 mcp.slack.com,oauth 凭证
  // tokenBroker 模式 + broker 弹跳回调),MCP 壳与 slack-official 后端一并
  // 删除;老账号(safe-storage 单账号)由主机启动时一次性搬账进意识保险库
  // (slackAccountsMigration)。

  // lizi_jira / lizi_confluence 已于 2026-07-14 退役:Jira + Confluence 全部
  // 29 个操作合并迁入内置意识 xd-atlassian(oauth 凭证 tokenBroker 模式,
  // client secret 留在 XDT server broker、不随包分发;回调钉死 53682 端口),
  // MCP 壳与 jira/confluence 后端一并删除;老账号(safe-storage 单账号)由
  // 主机启动时一次性搬账进意识保险库(atlassianAccountsMigration)。

  // lizi_github 已于 2026-07-14 退役:GitHub 全部操作迁入内置意识 cindy-github
  // (PAT 凭证存意识保险库,经 ghost_call 调用),MCP 壳与 github 后端一并删除;
  // 老 PAT(safe-storage 单账号)由主机启动时一次性搬账进意识保险库
  // (githubAccountsMigration)。

  // lizi_gitlab(gitlab_lizi)已于 2026-07-14 退役:GitLab 全部操作迁入内置意识
  // cindy-gitlab(多连接声明 gitlab_conn,实例地址 + PAT 成对存主机保险库,经
  // ghost_call 调用),MCP 壳与 gitlab 后端一并删除;老账号(safe-storage 单账号)
  // 由主机启动时一次性搬账进意识多连接清单(gitlabAccountsMigration)。

  if (opts.feishuBot && selected(enabled, 'cindy_feishu_bot')) {
    providers.push({
      name: 'cindy_feishu_bot',
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_feishu_bot',
        instance: createFeishuBotMcpServer({
          ...(opts.feishuBot!.interactiveCard ? { interactiveCard: input => opts.feishuBot!.interactiveCard!(input, resolveLiziMcpSessionContext(ctx)) } : {}),
          // 每个 host dep 都带上当前 tool-call 的 session:宿主据此选出这一轮真正要
          // 出站的 bot(个人设置页那份,或触发本轮的伙伴自有连接)。
          getChatId: async () => {
            const current = resolveLiziMcpSessionContext(ctx);
            return readFeishuChatId(current) ?? await opts.feishuBot!.getOwnerOpenId(current) ?? null;
          },
          sendFile: (chatId, absPath, displayName) =>
            opts.feishuBot!.sendFile(chatId, absPath, displayName, resolveLiziMcpSessionContext(ctx)),
          sendMessage: (chatId, text) => {
            // Codex's shared bridge only has the calling session at tool-call time.
            const current = resolveLiziMcpSessionContext(ctx);
            return opts.feishuBot!.sendMessage(
              chatId, text, readFeishuChatId(current) ? undefined : current.sessionId, current,
            );
          },
          // 轮次内直通工具的作用域:逐轮租约,不来自模型参数;非飞书轮次为 null。
          // 工作目录取本次 tool-call 的 session ctx(与 cindy_telegram_bot 同源)。
          getLaneScope: () => {
            const current = resolveLiziMcpSessionContext(ctx);
            const scope = opts.feishuBot!.readLaneScope?.(current);
            if (!scope) return null;
            return current.workingDir ? { ...scope, workingDir: current.workingDir } : scope;
          },
          // slack-hook 会话里按来源在构建期注入渠道路由提示,
          // 把「发给我」的默认通道钉死在会话自身渠道(规则 9)。
          sessionSource: readSessionSource(ctx),
        }),
      }),
    });
  }

  if (!opts.feishuBot && opts.feishuInteractiveCard && selected(enabled, 'cindy_feishu_bot')) {
    const run = opts.feishuInteractiveCard;
    providers.push({ name: 'cindy_feishu_bot', isEnabled: opts.feishuInteractiveCardEnabled, toClaudeSdkConfig: ctx => ({
      type: 'sdk', name: 'cindy_feishu_bot', instance: createFeishuCardOnlyMcpServer(
        input => run(input, resolveLiziMcpSessionContext(ctx))),
    }) });
  }

  if (opts.feishuLocal && selected(enabled, 'cindy_feishu_local')) {
    providers.push({
      name: 'cindy_feishu_local',
      capability: {
        title: 'Feishu Local CLI',
        description: 'First-party local Feishu CLI status, cell reads, embedded cell images, true cell clears and native setup, with fixed command schemas and per-device availability.',
        source: 'builtin',
      },
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_feishu_local',
        instance: createFeishuLocalMcpServer({
          port: opts.feishuLocal!,
          getSessionId: () => opts.feishuLocalSetupSessionId?.(resolveLiziMcpSessionContext(ctx)) ?? undefined,
        }),
      }),
    });
  }

  if (opts.wechatBot && selected(enabled, 'cindy_wechat')) {
    providers.push({
      name: 'cindy_wechat',
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_wechat',
        instance: createWechatMcpServer({
          ...opts.wechatBot!,
          getPeerId: async () => {
            const current = resolveLiziMcpSessionContext(ctx);
            return (
              readWechatPeerId(current) ??
              (await opts.wechatBot!.getActivePeerIdForSession(current.sessionId)) ??
              (await opts.wechatBot!.getMostRecentPeerId())
            );
          },
          getWorkingDir: () => {
            const current = resolveLiziMcpSessionContext(ctx);
            // SSH paths belong to the remote host, never to this local filesystem.
            return current.remoteHostId ? undefined : current.workingDir;
          },
        }),
      }),
    });
  }

  if (opts.slackHook && selected(enabled, 'cindy_slack')) {
    providers.push({
      name: 'cindy_slack',
      // Shared Codex/Pi bridges outlive Slack binding changes. Register the stable
      // gateway before binding so an existing runtime can recover without closing
      // unrelated sessions. Every call still reads the live bridge and its binding,
      // connection, server capabilities and account authorization.
      isEnabled: (ctx) => {
        if ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir) return true;
        const bridge = opts.slackHook!.getBridge();
        if (bridge === null) return false;
        const a = bridge.availability();
        return a.bound && a.serverSupportsTools;
      },
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_slack',
        instance: createSlackMcpGatewayServer({
          remoteFile: opts.slackHook!.remoteFile,
          outboundFetch: opts.slackHook!.outboundFetch,
          captureFileAction: opts.slackHook!.captureFileAction,
          compressInlineImage: opts.slackHook!.compressInlineImage,
          getBridge: opts.slackHook!.getBridge,
          withAccountDataAccess: opts.slackHook!.withAccountDataAccess,
          getSessionContext: () => resolveLiziMcpSessionContext(ctx),
          // 大结果落盘的钳制根: 绑定当前会话工作目录(空 = 只截断不落盘)
          ...(ctx.workingDir ? { workingDir: ctx.workingDir } : {}),
          ...(opts.slackHook!.logger !== undefined ? { logger: opts.slackHook!.logger } : {}),
        }),
      }),
    });
  }

  if (opts.scheduler && selected(enabled, 'cindy_scheduler')) {
    const createServer = (ctx: LiziMcpSessionContext) => createSchedulerMcpServer(opts.scheduler!, {
      agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
    // Per-provider lazy cache: invalidated automatically when setHostToolProviders /
    // clearHostToolProviders / Host runtime teardown drops this provider instance.
    let sharedHostTools: HostToolRuntime | undefined;
    providers.push({
      name: 'cindy_scheduler',
      toHostTools: (ctx) => {
        sharedHostTools ??= createSchedulerHostTools(opts.scheduler!, HOST_TOOLS_ALS_CTX);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
      // Host 可按实时任务来源限制账号调度数据；独立 Renderer IPC 保持原路径。
      // 绑定 ctx 仅为 schedule_silence_current_run / schedule_notify_current_run 服务：
      // 它们据 sessionId 反查本会话当前 in-flight run,免去 agent 传 runId
      // (杜绝传参漂移 + caller-ownership)。
      // 与 cindy_helper 同范式;codex 路径由 HTTP bridge 的 AsyncLocalStorage 补回 ctx。
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_scheduler',
        instance: createServer(ctx),
      }),
    });
  }

  if (opts.ssh && selected(enabled, 'cindy_ssh')) {
    let sharedHostTools: HostToolRuntime | undefined;
    providers.push({
      name: 'cindy_ssh',
      toHostTools: (ctx) => {
        sharedHostTools ??= createSshHostTools(opts.ssh!, HOST_TOOLS_ALS_CTX.getSessionContext);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
      // 无 isEnabled 门控:plugin 系统已在 host 层(mcp-providers.ts wrap)按
      // plugin id 'ssh' 包了 isEnabled 检查,这里再加就是双重门(同 cindy_orca)。
      // 启用策略由 host 在 Agent runtime / Codex thread 创建时冻结；SSH server
      // 本身不读取 workingDir 或实时设置。
      toClaudeSdkConfig: () => ({
        type: 'sdk',
        name: 'cindy_ssh',
        instance: createSshMcpServer(opts.ssh!),
      }),
    });
  }

  if (opts.xdtHelper && selected(enabled, 'cindy_helper')) {
    const createServer = (ctx: LiziMcpSessionContext) => createXdtHelperMcpServer(opts.xdtHelper!, {
      agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
    // Per-provider lazy cache scoped to this provider's owner/deps lifetime.
    // Split local vs remote only because appModels/botCapabilities registration checks
    // !sessionCtx.remoteHostId; per-call caller/workingDir/sessionId bind via ALS.
    let localHostTools: HostToolRuntime | undefined;
    let remoteHostTools: HostToolRuntime | undefined;
    providers.push({
      name: 'cindy_helper',
      toHostTools: (ctx) => {
        const shared = ctx.remoteHostId
          ? (remoteHostTools ??= createXdtHelperHostTools(opts.xdtHelper!, { ...HOST_TOOLS_ALS_CTX, remoteHostId: '__remote__' }))
          : (localHostTools ??= createXdtHelperHostTools(opts.xdtHelper!, HOST_TOOLS_ALS_CTX));
        return bindHostToolRuntime(shared, ctx);
      },
      // 无门控:任何 cc / codex session 都能让模型查 Cindy 自身能力。
      // 自省类工具 (get_capabilities / get_current_session_id) 全静态数据/读 ctx, 无 auth、无 IPC。
      // send_to_session 走 host 注入的 deps.sendToSession, ctx 闭包绑定 sessionId 让工具知道 dispatcher 是谁。
      // Codex HTTP bridge 会在工具调用时用 AsyncLocalStorage 恢复当前 thread
      // 对应的 session ctx;未绑定 session 的调用仍会按工具语义返 NO_SESSION_CONTEXT
      // 或 LEAD_NOT_SUPPORTED。
      // send_to_session 是 skill 的 session handoff 原语, 放 essential 常开;
      // 协同 team 工具在独立的 cindy_orca server(可关插件)。
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_helper',
        instance: createServer(ctx),
      }),
    });
  }

  if (opts.docs && selected(enabled, 'cindy_docs')) {
    const createServer = (ctx: LiziMcpSessionContext) => createCindyDocsMcpServer(opts.docs!, {
      agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId, vendorOptions: ctx.vendorOptions, hostCaller: ctx.hostCaller,
    });
    let sharedHostTools: HostToolRuntime | undefined;
    providers.push({
      name: 'cindy_docs',
      toHostTools: (ctx) => {
        sharedHostTools ??= createCindyDocsHostTools(opts.docs!, HOST_TOOLS_ALS_CTX);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
      // 无 isEnabled 门控:plugin 系统已在 host 层(mcp-providers.ts wrap)按
      // 宿主内置能力开关 id 'docs' 已包了 isEnabled 检查,这里再加就是双重门(同 cindy_ssh / cindy_orca)。
      // ctx 闭包绑定 workingDir/sessionId —— 所有文件路径都以它为根做边界钳制;
      // Codex / Pi 的 HTTP bridge 在 tool-call 阶段由 AsyncLocalStorage 恢复真实 ctx,
      // 恢复不出来时 _paths.resolveSessionRoot 会 fail closed 返 NO_SESSION_CONTEXT。
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_docs',
        instance: createServer(ctx),
      }),
    });
  }

  if (opts.orca && selected(enabled, 'cindy_orca')) {
    providers.push({
      name: 'cindy_orca',
      // 无 isEnabled 门控:plugin 系统已经在 host 那层 (mcp-providers.ts wrap)
      // 包了一层 isEnabled 检查 builtinTools.collab.enabled(plugin id 'collab'
      // 重指向 provider 'cindy_orca'), 这里再加就是双重门。
      // ctx 闭包绑定 sessionId/vendorOptions 让工具知道是哪个 session 在调。
      // Codex HTTP bridge 的 server factory 初始 ctx 是空的,但 tool handler 会
      // 通过 AsyncLocalStorage 在调用时解析真实 session ctx。
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_orca',
        instance: createOrcaMcpServer(opts.orca!, {
          agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
          workingDir: ctx.workingDir,
          ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
          sessionId: ctx.sessionId,
          vendorOptions: ctx.vendorOptions,
        }),
      }),
    });
  }

  if (opts.memory && selected(enabled, 'cindy_memory')) {
    providers.push({
      name: 'cindy_memory',
      // 跟 manager.isEnabled() 同步: Maker memory 关闭时 server 整个不注册,
      // LLM 完全看不到 list_tools / call_tool, 不会主动探索 → 不浪费 token,
      // 不让用户看到"明明关了为啥还有 mcp_cindy_memory_* 调用记录"的困惑。
      //
      // Claude 端: 每次 startSession 时 buildMcpServers 调本函数, manager 状态即时反映。
      // Codex 端: 第一次 host spawn 时 prepareCodexExtraSpawnConfig 调本函数, host
      //   长生命周期下后续 disable 不影响已 spawn 的 host (老 thread 仍看到 server,
      //   但 withStore 会用 MAKER_MEMORY_NOT_READY 兜底)。
      isEnabled: (ctx) =>
        ctx.memoryScopeKey?.startsWith('bot:') === true
        // Shared Codex/Pi bridges are assembled before a concrete Session
        // exists. Keep the factory structurally present there; each Session
        // descriptor still removes it when neither global nor Bot Memory applies.
        || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir)
        || opts.memory!.getManager().isEnabled(),
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_memory',
        instance: createCindyMemoryMcpServer({
          getManager: opts.memory!.getManager,
          withAccountDataAccess: opts.memory!.withAccountDataAccess,
          workdir: ctx.workingDir,
          getSessionContext: () => resolveLiziMcpSessionContext(ctx),
          beginWrite: opts.memory!.beginWrite,
          ...(opts.memory!.searchProviders ? { searchProviders: opts.memory!.searchProviders } : {}),
          ...(opts.memory!.searchSessions ? { searchSessions: opts.memory!.searchSessions } : {}),
          ...(opts.memory!.logger ? { logger: opts.memory!.logger } : {}),
        }),
      }),
    });
  }

  if (opts.lsp && selected(enabled, 'cindy_lsp')) {
    providers.push({
      name: 'cindy_lsp',
      // LIZI_LSP_DISABLED=1 lets us run A/B benchmarks against grep+Read
      // baselines without changing prompt wording — flip the env, restart
      // xdt-maker, and lsp_* tools vanish from the agent's tool list entirely.
      isEnabled: (ctx) =>
        (opts.lsp!.isUserEnabled?.() ?? false)
        && !process.env.LIZI_LSP_DISABLED
        && Boolean(ctx.workingDir)
        && detectTypeScriptProject(ctx.workingDir),
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_lsp',
        instance: createCindyLspMcpServer({
          workdir: ctx.workingDir,
          pool: opts.lsp!.pool,
          ...(opts.lsp!.logger ? { logger: opts.lsp!.logger } : {}),
        }),
      }),
    });
  }

  return providers;
}
