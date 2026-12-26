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
import type { ManagedFeishuCardHost } from './cindy_feishuManagedCards.js';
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
  managedFeishuCards?: ManagedFeishuCardHost;
  enabled?: readonly LiziMcpId[];
  android?: AndroidMcpDeps;
  browser?: BrowserMcpDeps;
  computer?: ComputerMcpDeps;
  feishuBot?: FeishuBotMcpHostDeps;
  feishuInteractiveCard?: NonNullable<FeishuBotMcpHostDeps['interactiveCard']>;
  feishuInteractiveCardEnabled?: () => boolean;
  wechatBot?: WechatBotMcpHostDeps;
  slackHook?: Omit<SlackHookMcpDeps, 'workingDir'>;
  scheduler?: SchedulerMcpDeps;
  ssh?: SshMcpDeps;
  memory?: Omit<MemoryMcpDeps, 'workdir'>;
  lsp?: Omit<LspMcpDeps, 'workdir'> & { isUserEnabled?: () => boolean };
  xdtHelper?: XdtHelperMcpDeps;
  orca?: OrcaMcpDeps;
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

function readSessionSource(ctx: LiziMcpSessionContext): string | undefined {
  const raw = ctx.vendorOptions?.source;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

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
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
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

  if (opts.feishuBot && selected(enabled, 'cindy_feishu_bot')) {
    providers.push({
      name: 'cindy_feishu_bot',
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_feishu_bot',
        instance: createFeishuBotMcpServer({
          managedCards: opts.managedFeishuCards ? {
            send: (card, requestId) => opts.managedFeishuCards!.send(card, requestId, resolveLiziMcpSessionContext(ctx)),
            update: (messageId, card) => opts.managedFeishuCards!.update(messageId, card, resolveLiziMcpSessionContext(ctx)),
          } : undefined,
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
            const current = resolveLiziMcpSessionContext(ctx);
            return opts.feishuBot!.sendMessage(
              chatId, text, readFeishuChatId(current) ? undefined : current.sessionId, current,
            );
          },
          getReplyFileScope: () => opts.feishuBot!.readReplyFileScope?.(resolveLiziMcpSessionContext(ctx)) ?? null,
          hasScheduledCardDelivery: () => opts.feishuBot!.hasScheduledCardDelivery?.(resolveLiziMcpSessionContext(ctx)) ?? false,
          getLaneScope: () => {
            const current = resolveLiziMcpSessionContext(ctx);
            const scope = opts.feishuBot!.readLaneScope?.(current);
            if (!scope) return null;
            return current.workingDir ? { ...scope, workingDir: current.workingDir } : scope;
          },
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
            return current.remoteHostId ? undefined : current.workingDir;
          },
        }),
      }),
    });
  }

  if (opts.slackHook && selected(enabled, 'cindy_slack')) {
    providers.push({
      name: 'cindy_slack',
      isEnabled: (ctx) => {
        if ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir) return true;
        if (opts.slackHook!.isSupersededByPlugin?.(ctx.workingDir)) return false;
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
    let sharedHostTools: HostToolRuntime | undefined;
    providers.push({
      name: 'cindy_scheduler',
      toHostTools: (ctx) => {
        sharedHostTools ??= createSchedulerHostTools(opts.scheduler!, HOST_TOOLS_ALS_CTX);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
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
      toClaudeSdkConfig: () => ({
        type: 'sdk',
        name: 'cindy_ssh',
        instance: createSshMcpServer(opts.ssh!),
      }),
    });
  }

  if (opts.xdtHelper && selected(enabled, 'cindy_helper')) {
    const createServer = (ctx: LiziMcpSessionContext) => createXdtHelperMcpServer(opts.xdtHelper!, {
      sessionInstanceId: ctx.sessionInstanceId,
      remoteHostId: ctx.remoteHostId,
      agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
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
      toClaudeSdkConfig: (ctx) => ({
        type: 'sdk',
        name: 'cindy_docs',
        instance: createServer(ctx),
      }),
    });
  }

  if (opts.orca && selected(enabled, 'cindy_orca')) {
    const codexDirectOrcaTools = ['update_worker', 'save_team', 'delete_saved_team'] as const;
    providers.push({
      name: 'cindy_orca',
      toClaudeSdkConfig: (ctx) => {
        const progressiveDisclosure = opts.orca!.progressiveDisclosure ?? ctx.agentKind === 'codex';
        return {
          type: 'sdk',
          name: 'cindy_orca',
          instance: createOrcaMcpServer(opts.orca!, {
            agentKind: ctx.agentKind === 'codex' ? 'codex' : ctx.agentKind === 'pi' ? 'pi' : 'claude-code',
            workingDir: ctx.workingDir,
            ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
            sessionId: ctx.sessionId,
            sessionInstanceId: ctx.sessionInstanceId,
            vendorOptions: ctx.vendorOptions,
          }, {
            progressiveDisclosure,
            ...(progressiveDisclosure && ctx.agentKind === 'codex' && opts.orca!.progressiveDisclosure === undefined
              ? { directTools: codexDirectOrcaTools }
              : {}),
          }),
        };
      },
    });
  }

  if (opts.memory && selected(enabled, 'cindy_memory')) {
    providers.push({
      name: 'cindy_memory',
      isEnabled: (ctx) =>
        ctx.memoryScopeKey?.startsWith('bot:') === true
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
          beginRead: opts.memory!.beginRead,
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
