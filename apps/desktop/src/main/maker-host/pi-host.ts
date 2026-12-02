import { createPiAuthAdapter } from './pi-auth.js';
import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { piNativeKeyEnvVar, wireProtocolToPiApi, resolvePiBundledModelById, urlOrigin, officialPiRouteMatches, piModelCatalog, anthropicRootForV1Endpoint, type PiCatalogModel } from './pi-native-catalog.js';
export { buildPiNativeProvidersFromConfigs, type PiBundledModelCatalog, type PiBundledModelInfo, piNativeKeyEnvVar, resolvePiBundledModelById } from './pi-native-catalog.js';
import { listCindyManagedSkills } from './managed-skills.js';
import { scanLocalCustomizations } from '../skillhub/customizationScanHost';
import { resolveCompanionRuntimeEnvironment } from '../bot-import/runtime.js';
import { readCachedGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { providerPresetModelRecord, providerModelAdapterId, providerBaseUrlForApi } from '@cindy/model-providers';
import { readDisabledSkillPaths } from '../skillhub/activationPreferences';
import { subscriptionAccountKind, subscriptionAccountState } from './subscription-account-auth.js';
/**
 * pi agent 的 desktop host 装配 —— auth / runtimeConfig / 二进制解析 / 构造,
 * 集中在本模块,maker-host/index.ts 只做一次 buildPiAgent() 调用。
 *
 * P0 范围(实验性,dev-first):
 *  - 凭证:按会话来源复用 Cindy AI / Claude.ai / ChatGPT / SuperGrok 既有连接态。
 *    pi 子进程只拿网关 key或无权限占位 key；订阅 OAuth 由本地 compat proxy
 *    从安全存储注入，models.json 不落任何真实订阅凭证。
 *  - endpoint:统一走 authenticated loopback proxy。PI 按供应商使用原生协议：
 *    Claude=Messages、ChatGPT=Codex Responses、SuperGrok=PI bundled API；host
 *    只注入凭证并原样转发。Cindy Gateway 的成员与显式 API 来自 Model Access；
 *    版本匹配的 Pi 本地模型表只补足缺失 API 及协议一致的 compat。
 *  - 二进制:与 cc/codex 同链 —— splash prepare 经 agent-binaries 按 CDN manifest
 *    的 pi 字段下载整目录 tar.gz 到 userData/pi/<version>/(SHA256 校验,清单一变
 *    下次启动即换新)。dev 期使用 apps/pi-bin 中 pnpm install:pi 的产物；正式版
 *    不内置 Pi，清单缺失或下载失败时 buildPiAgent 返回 null，本次不注册 pi，
 *    对 Cindy 启动零影响。
 */

import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

import { createPiModelResolvers } from './engineModelResolvers.js';

import {
  PiAgent,
  type AgentDeps,
  type AuthAdapter,
  type AuthState,
} from '@cindy/maker-core';
import type {
  AgentRuntimeConfig,
  AuthAdapterOptions,
  PiMcpServerRef,
} from '@cindy/maker-core';
import {
  resolvePiModelRoute,
  runtimeCustomProviderId,
  storedCustomProviderId,
} from '@cindy/model-providers';
import { providerCatalogForPi, providerModelRecord, providerModelGenerationRecord } from '@cindy/model-providers';
import type {
  ModelCost,
  ProviderWireProtocol,
} from '@cindy/model-providers';

import { getReadyBinaryPath } from '../agent-binaries/index.js';
import { t } from '../i18n.desktop.js';
import { spawnPiSubagentRunner } from '../cindy-brain/piSubagentRunnerHost.js';
import { getPiExtraSpawnConfig } from '../mcp-integrations/piEnvironment.desktop.js';
import { listCustomProvidersWithSecureHeaders } from './custom-provider-header-secrets.js';
import {
  matchesManagedOllamaFingerprint,
} from '../../shared/localModelRuntime.js';
import { ensureManagedOllamaReadyForSession } from '../local-model-runtime/preflight.js';
import {
  applyQwen38NativeOverlay,
  shouldApplyQwen38Overlay,
} from '../local-model-runtime/qwenProfile.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import {
  desktopClaudeAuthAdapter,
  desktopCodexAuthAdapter,
  readClaudeApiKey,
} from './auth-adapters.js';
import {
  getClaudeEndpoint,
  isAnthropicCompatProxyHandleReady,
  ensureAnthropicCompatProxyReady,
} from './anthropic-compat-proxy-host.js';
import { hostCredentialEndpointAllowed } from './pi-provider-transport.js';
import { hasGrokOAuthLogin } from './grok-oauth-login.desktop.js';
import { codexAccountState, isOpenAiSubscriptionProviderId } from './codex-account-auth.desktop.js';
import { hasConnectedSubscriptionPool } from '../subscription-accounts/runtime.js';
import { getDesktopProviderModelAccessCatalog } from './subscriptionPoolCatalog.desktop.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';
import { createLogger } from '../logger.js';
import { registerPiProxySession } from './pi-proxy-session-auth.js';
import { derivePiProxySessionToken } from './pi-proxy-session-token.js';
import {
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
} from './mcp-tool-approval-policy.js';
import { getRipgrepBinaryPath, claudeUpstreamEndpoint } from './runtime-configs.js';
import { buildPiRuntimeConfig } from './runtimeConfigsCore.js';
import { withCloudPluginOauthPrompt } from '../plugin-oauth/prompt.js';
import {
  getActiveCatalog,
} from './active-catalog.js';
import { resolveModelContextProviderId } from './catalog-to-descriptors.js';
import { readPiNativeCompatOverride } from './pi-native-compat-overrides-store.js';
import {
  resolveManagedPiNativePackagePaths,
  resolveManagedPiPackageResources,
} from './pi-package-store.js';
import { mutateAuthorizedPiManagedPackage } from './pi-managed-package-mutation.js';
import {
  createPiNativeProviderResolver,
  createPiSubscriptionConnectionReader,
  readPiBundledModels,
  resolvePiCindyGatewayModelApi,
  resolvePiCindyGatewayModelSpec,
} from './piNativeProvidersCore.js';
export {
  buildPiSubscriptionNativeProviders,
  createPiSubscriptionConnectionReader,
  listedPiModelIds,
  mergePiNativeProviderResults,
  parsePiListModels,
  PI_XAI_COMPAT_FORWARD_PORT,
  piNativeModelId,
  pruneAnthropicCompatForGateway,
  readPiBundledModels,
  resolvePiBundledApiByModelId,
  resolvePiCindyGatewayModelApi,
  resolvePiCindyGatewayModelSpec,
  type PiListedModelIds,
} from './piNativeProvidersCore.js';

const log = createLogger('pi-host');




/**
 * 解析 pi 主执行文件绝对路径;找不到返回 null(pi 为可选实验 agent,不阻塞启动)。
 * pi 产物是目录形态(主二进制 + theme/ 等运行时资产),路径指向其中的可执行文件。
 * 路径只来自 agent-binaries 受管链：正式版是 CDN 下载到 userData/pi/<version>/
 * 的已校验目录，dev 是 apps/pi-bin/<platform>/ 中 pnpm install:pi 的产物。
 */
export function resolvePiBinaryPath(): string | null {
  return getReadyBinaryPath('pi') ?? null;
}

/**
 * #12298: 订阅来源的连接态(与「设置 → 模型供应商」列表同口径,纯读、无自愈副作用)。
 * 断开的订阅仍留在会话目录里(重连后父会话可直接切换),但子代理路由不能列它。
 *
 * 它接在 AgentDeps.isNativeProviderSourceConnected 上,不进入 provider 清单本身 ——
 * 清单是桌面与 Node Host 的逐字节契约(host↔desktop parity),连接态是宿主各自的凭证事实。
 */
const subscriptionSourceConnected = createPiSubscriptionConnectionReader({
  // 架构规则 §5:端口在调用时才取值(转调),不在模块加载时把函数本身存下来。
  getActiveCatalog: () => getActiveCatalog(),
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  codexAccountState: (...args) => codexAccountState(...args),
  hasCodexOAuthLoginReadOnly: () => desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly(),
  hasConnectedSubscriptionPool: (...args) => hasConnectedSubscriptionPool(...args),
  onReadFailure: (providerId, error) => log.warn(
    'pi: subscription connection read failed; keeping the source listed',
    {
      providerId,
      message: error instanceof Error ? error.message : String(error),
    },
  ),
});

// The desktop's ports for the Pi native providers shared with the Node Host (piNativeProvidersCore.ts).
const piNativeProviderResolver = createPiNativeProviderResolver({
  getCatalog: () => getDesktopProviderModelAccessCatalog(),
  getClaudeEndpoint: () => getClaudeEndpoint(),
  isAnthropicCompatProxyHandleReady: () => isAnthropicCompatProxyHandleReady(),
  ensureAnthropicCompatProxyReady: () => ensureAnthropicCompatProxyReady(),
  resolvePiBinaryPath: () => resolvePiBinaryPath(),
  isOpenAiSubscriptionProviderId: (...args) => isOpenAiSubscriptionProviderId(...args),
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  listCustomProvidersWithSecureHeaders: () => listCustomProvidersWithSecureHeaders(),
  readCustomProviderKey: (...args) => readCustomProviderKey(...args),
  ensureSharedGlobalSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
  ensureManagedOllamaReadyForSession: (input) => ensureManagedOllamaReadyForSession(input),
  readPiBundledModels: (...args) => readPiBundledModels(...args),
  getUserDataDir: () => app.getPath('userData'),
});

export async function buildXaiPiNativeProvider(
  ...args: Parameters<typeof piNativeProviderResolver.buildXaiPiNativeProvider>
): ReturnType<typeof piNativeProviderResolver.buildXaiPiNativeProvider> {
  return piNativeProviderResolver.buildXaiPiNativeProvider(...args);
}

export async function resolvePiNativeProviders(
  ...args: Parameters<typeof piNativeProviderResolver.resolvePiNativeProviders>
): ReturnType<typeof piNativeProviderResolver.resolvePiNativeProviders> {
  return piNativeProviderResolver.resolvePiNativeProviders(...args);
}

// ── AuthAdapter(XD 网关 key)─────────────────────────────────────────────────

export const desktopPiAuthAdapter: AuthAdapter = createPiAuthAdapter({ subscriptionAccountKind, subscriptionAccountState, isOpenAiSubscriptionProviderId, desktopCodexAuthAdapter, hasGrokOAuthLogin, listCustomProvidersWithSecureHeaders, readCustomProviderKey, readCachedGenericOAuthAccessToken, readClaudeApiKey });

// ── RuntimeConfig ────────────────────────────────────────────────────────────

// Shared with the Node Host (runtimeConfigsCore.ts).
export { composePiSystemPrompt } from './runtimeConfigsCore.js';

function buildDesktopPiRuntimeConfig(): AgentRuntimeConfig {
  return withCloudPluginOauthPrompt(buildPiRuntimeConfig({
    ripgrepPath: getRipgrepBinaryPath(),
    userDataPath: app.getPath('userData'),
    endpoint: () => isAnthropicCompatProxyHandleReady() ? getClaudeEndpoint() : undefined,
    remoteEndpoint: () => claudeUpstreamEndpoint(),
  }));
}

// ── 构造入口 ─────────────────────────────────────────────────────────────────

export interface BuildPiAgentOpts {
  logger: AgentDeps['logger'];
  turnChangeCapture?: AgentDeps['turnChangeCapture'];
  toolLifecycleControl?: AgentDeps['toolLifecycleControl'];
  nativeRecoveryObserver?: AgentDeps['nativeRecoveryObserver'];
  registerLocalAgentProcess?: AgentDeps['registerLocalAgentProcess'];
  capabilityAdditions?: AgentDeps['capabilityAdditions'];
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  /** Cindy MCP providers(与 claude/codex 同源工厂产物);经 HTTP bridge 暴露给 pi。 */
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemory?: AgentDeps['makerMemory'];
  /** Commit-edge fence; live caller retirement remains post-receipt below. */
  onPiManagedPackageMutationCommitted?: () => Promise<void>;
  onPiManagedPackageMutationSettled?: AgentDeps['onPiManagedPackageMutationSettled'];
  resolvePiRuntimeModelDescriptor?: AgentDeps['resolvePiRuntimeModelDescriptor'];
  resolvePiRuntimeModels?: AgentDeps['resolvePiRuntimeModels'];
  resolvePiGatewayModelDescriptor?: AgentDeps['resolvePiGatewayModelDescriptor'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  /** Trusted project-approval authority; omitted until the host has one, which fails closed. */
  resolvePiProjectTrustInput?: AgentDeps['resolvePiProjectTrustInput'];
  /** SSH remote pi 会话的 transport 工厂(host 装配;缺省 = 远端 pi 会话被拒)。 */
  getRemotePiTransport?: AgentDeps['getRemotePiTransport'];
  /** Credential-free reachability check on the SSH execution host. */
  probeRemotePiProviderEndpoint?: AgentDeps['probeRemotePiProviderEndpoint'];
  /** SSH remote pi 会话的 agentHome 文件操作原语(host 装配;缺省 = 远端 fs 走本地,错误语义)。 */
  getRemotePiFileOps?: AgentDeps['getRemotePiFileOps'];
  getRemoteAgentFileOps?: AgentDeps['getRemoteAgentFileOps'];
  /** 远端 pi 二进制解析(host probe;缺省 = 回落本地路径)。 */
  resolveRemotePiBinaryPath?: AgentDeps['resolveRemotePiBinaryPath'];
  /** 远端会话是否跳过 in-process MCP bridge(Phase 1 不桥 orca/memory/ghost)。 */
  remotePiSkipMcpBridge?: AgentDeps['remotePiSkipMcpBridge'];
  /** 远端 MCP bridge URL 改写器:把本地 loopback URL 改成 remote-forward 地址。
   *  轮 24 HIGH-2:返回 { url, close } —— close 关闭本次 rewrite 建立的 forward,
   *  pi-host 在会话 dispose 时调用, 防远端端口随会话累积泄漏。 */
  rewriteRemotePiMcpBridgeUrl?: (
    remoteHostId: string,
    localUrl: string,
  ) => Promise<{ url: string; close: () => void }>;
  /** 远端 agent-proxy env(HTTPS_PROXY/HTTP_PROXY/NO_PROXY 经 SSH remote-forward)。 */
  getRemotePiAgentProxyEnv?: AgentDeps['getRemotePiAgentProxyEnv'];
}



/** pi 二进制缺失时返回 null(调用方跳过注册);其余情况构造 PiAgent。 */
export function buildPiAgent(opts: BuildPiAgentOpts): PiAgent | null {
  const binaryPath = resolvePiBinaryPath();
  if (!binaryPath) {
    log.warn('pi binary unavailable after managed prepare; pi agent disabled for this launch');
    return null;
  }
  log.info('pi agent enabled', { binaryPath });
  return new PiAgent({
    // Pi can switch providers without respawning. Let each new HTTPS tunnel
    // resolve its own destination, even if the first model used a direct route.
    getLocalPiHttpsProxy: async env => hasProxyEnvConfig(env)
      ? undefined
      : ensureCliProxyBridge(resolveDesktopOutboundProxy),
    resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
    getDisabledSkillPaths: readDisabledSkillPaths,
    // 执行端动态学习；SSH 独立存储，避免把本机线路结论带到远端。
    resolvePiNativeCompatStorePath: remoteHostId => remoteHostId
      ? '$HOME/.xdt-server/v1/pi-agent-home/pi-native-compat-overrides.json'
      : path.join(app.getPath('userData'), 'pi-native-compat-overrides.json'),
    resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
      readPiNativeCompatOverride(providerId, modelId, routeKey),
    getManagedSkills: listCindyManagedSkills,
    scanLocalCustomizations,
    ...createPiModelResolvers({ getCatalog: getActiveCatalog, resolveContextProviderId: resolveModelContextProviderId }),
    auth: desktopPiAuthAdapter,
    runtimeConfig: buildDesktopPiRuntimeConfig(),
    get binaryPath() { return resolvePiBinaryPath() ?? binaryPath; },
    logger: opts.logger,
    turnChangeCapture: opts.turnChangeCapture,
    toolLifecycleControl: opts.toolLifecycleControl,
    nativeRecoveryObserver: opts.nativeRecoveryObserver,
    registerLocalAgentProcess: opts.registerLocalAgentProcess,
    spawnPiSubagentRunner,
    derivePiProxySessionToken,
    capabilityAdditions: opts.capabilityAdditions,
    reviewAutoPermissionAction: opts.reviewAutoPermissionAction,
    mcpProviders: opts.mcpProviders,
    makerMemory: opts.makerMemory,
    // 与 Claude Code / Codex 同一份第一方 MCP 审批真源。Pi 之前没接,导致 orca 这类
    // 可信 server 的工具落进 Auto-review 灰区被模型静默 block(详见 pi/index.ts 权限门)。
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: getDesktopMcpToolApprovalEvidence,
    resolvePiAgentHome: (remoteHostId) => {
      // 轮 40-w4-t3 CRITICAL:远端 agentHome 承载 session 历史(sessions/*.jsonl,
      // 与 DB sdk_session_id 持久关联)—— 必须落远端持久目录, 不能用本机
      // userData(远端 fileOps 会创建含反斜杠的字面目录)或 /tmp(重启即丢)。
      // $HOME 由远端 fileOps 的 bash 统一展开;DB 里存 $HOME/... 字面, 跨会话
      // 一致。run-tmp 等短生命周期内容仍走 agentHome/run-tmp。
      if (remoteHostId) return '$HOME/.xdt-server/v1/pi-agent-home';
      return path.join(app.getPath('userData'), 'pi-agent-home');
    },
    resolvePiGlobalContextHome: (remoteHostId) => {
      if (remoteHostId) return '$HOME/.pi/agent';
      const override = process.env.PI_CODING_AGENT_DIR;
      return override
        ? path.resolve(override.replace(/^~(?=$|[\\/])/, () => os.homedir()))
        : path.join(os.homedir(), '.pi', 'agent');
    },
    resolvePiManagedPackageResources: resolveManagedPiPackageResources,
    resolvePiNativePackagePaths: resolveManagedPiNativePackagePaths,
    mutatePiManagedPackage: (request) => mutateAuthorizedPiManagedPackage(
      request,
      undefined,
      opts.onPiManagedPackageMutationCommitted
        ? { onRuntimeInvalidationPublished: opts.onPiManagedPackageMutationCommitted }
        : undefined,
    ),
    onPiManagedPackageMutationSettled: opts.onPiManagedPackageMutationSettled,
    formatPiStartupCloudFileHint: (file) => t('logic.errors.piStartupCloudFile').replace('{{path}}', () => file),
    getPiExtensionUiStrings: () => ({
      confirm: t('settings.piPackages.extensionDialogConfirm'),
      cancel: t('settings.piPackages.cancel'),
      mutationFailed: t('settings.piPackages.operationFailed'),
      mutationFailure: {
        'source-unavailable': t('settings.piPackages.failure.sourceUnavailable'),
        'package-not-found': t('settings.piPackages.failure.packageNotFound'),
        'version-not-found': t('settings.piPackages.failure.versionNotFound'),
        'state-unavailable': t('settings.piPackages.failure.stateUnavailable'),
        'native-command-failed': t('settings.piPackages.failure.nativeCommandFailed'),
      },
      mutationSuccess: {
        install: t('settings.piPackages.success.install'),
        installEnabled: t('settings.piPackages.success.installEnabled'),
        update: t('settings.piPackages.success.update'),
        remove: t('settings.piPackages.success.remove'),
      },
    }),
    preparePiExtraSpawnConfig: async (providers, ctx) => {
      const extra = await getPiExtraSpawnConfig(providers, opts.logger, ctx);
      if (!extra?.mcpBridge || extra.mcpBridge.servers.length === 0) return extra;
      // 远端会话:把 in-process bridge 的 loopback URL 改成 remote-forward 地址
      // (SSH 隧道转发回本地 bridge)。身份 query / token 不变。
      const remoteHostId = ctx?.remoteHostId;
      const rewriter = opts.rewriteRemotePiMcpBridgeUrl;
      if (remoteHostId && rewriter) {
        let servers;
        // 轮 24 HIGH-2:rewriter 每次调用建一条远端 forward, 会话结束必须关闭
        // —— 收集 close, 包装进 disposeSessionCtx, 否则端口随会话累积泄漏。
        const forwardClosers: Array<() => void> = [];
        // 轮 40-w4-t8 HIGH:并发重写时一个 rewriter reject 后, 其它 pending 的
        // rewriter 晚到 resolve 仍会 push close 并创建 forward —— Promise.all
        // 的 catch 只关当时已收集的, 晚到的 forward 永不关闭(端口/句柄泄漏)。
        // 改 Promise.allSettled: 全部 settle 后统一判定, 任一失败则关闭所有
        // 已成功项(含晚到的), 再重抛。
        const settled = await Promise.allSettled(
          extra.mcpBridge.servers.map(async (s) => {
            if (s.remote) return s; // 外部 HTTP MCP 直连,不改。
            const rewritten = await rewriter(remoteHostId, s.url);
            forwardClosers.push(rewritten.close);
            // 轮 29 LOW-2:显式标 PiMcpServerRef —— rewrite 后 URL 指向 SSH
            // 隧道本地端(不再是远端直连), remote 字段缺省 = undefined。
            const ref: PiMcpServerRef = {
              name: s.name,
              ...(s.displayName ? { displayName: s.displayName } : {}),
              url: rewritten.url,
            };
            return ref;
          }),
        );
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed) {
          // URL 改写失败(SSH forward 不可用等):**所有**已建立的 forward 一并
          // 关闭(含晚到 resolve 的), 再注销已注册的 session ctx(否则 bridge
          // 端残留引用泄漏 —— R2 凭证 Bug7)。然后重抛,由 PiAgent 的 catch
          // 降级为「远端无 MCP」。
          for (const close of forwardClosers) {
            try {
              close();
            } catch {
              /* best-effort */
            }
          }
          try {
            extra.disposeSessionCtx?.();
          } catch {
            /* best-effort */
          }
          const reason = (failed as PromiseRejectedResult).reason;
          throw reason instanceof Error ? reason : new Error(String(reason));
        }
        servers = settled.map((r) => (r as PromiseFulfilledResult<PiMcpServerRef>).value);
        const baseDispose = extra.disposeSessionCtx;
        return {
          ...extra,
          mcpBridge: { ...extra.mcpBridge, servers },
          disposeSessionCtx: () => {
            for (const close of forwardClosers) {
              try {
                close();
              } catch {
                /* best-effort */
              }
            }
            baseDispose?.();
          },
        };
      }
      return extra;
    },
    registerPiProxySession,
    resolvePiNativeProviders: (ctx) => resolvePiNativeProviders(ctx),
    // 旧会话切模时的能力对账读这里：活动目录已含本机 override 合并(applyExistingModelLocalPatch
    // 在末位，local 永远最高)，所以用户刚声明的「图片输入」能被读到。查不到(provider/model
    // 不在目录)返回 undefined → 调用方按「未声明」不动会话快照。
    readModelImageInput: (providerId, modelId) =>
      getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((model) => model.id === modelId)?.supportsImageInput,
    // 目录未声明时的**最终结论**（与 resolvePiNativeProviders 的 input 映射同一口径：
    // supportsImageInput 未声明 → 默认支持，显式 false → 不支持）。能力对账靠它区分
    // 「用户改回跟随供应商，该恢复支持」与「目录自己标了不支持，应保持纯文本」—— 这两种
    // 状态在 supportsImageInput 上都是 undefined，只有最终 input 能分辨。
    // provider/model 不在目录里 → undefined，调用方保持现状不翻转。
    readModelCatalogImageCapability: (providerId, modelId) => {
      const model = getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((entry) => entry.id === modelId);
      if (!model) return undefined;
      if (model.supportsImageInput !== undefined) return model.supportsImageInput;
      // 未声明 → 落到默认结论。口径与 resolvePiNativeProviders 的 input 映射一致
      // (`supportsImageInput === undefined ? template?.input ?? ['text','image']`)：
      // 目录若用 modalities.input 明确列了能力就以它为准，否则默认支持。
      const declaredInput = model.modalities?.input;
      return declaredInput === undefined ? true : declaredInput.includes('image');
    },
    // 该模型在活动目录里最终的思考档位集合（目录与本机 override 合并后的结论）。
    // 活会话的 activeEffortSnapshot 是启动时解析的，Pi 的 set_model 不重读 models.json，
    // 用户声明档位后必须靠这个钩子在切模点对齐，否则 thinking 通道开不出来。
    // provider/model 不在目录里 → undefined，调用方保持现状不猜。
    readModelCatalogThinkingTiers: (providerId, modelId) => {
      const model = getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((entry) => entry.id === modelId);
      // 模型不在目录里 → 拿不到结论，调用方保持快照不变。
      if (!model) return undefined;
      // `efforts: []` 是**有效结论**：用户在设置里显式声明了「该模型不支持思考」。
      // 把它折成 undefined 会让对账退回「保持旧快照」，于是刚保存的关闭声明在当前
      // 会话不生效（仍按启动时的非空档位继续发 set_thinking_level）。
      return [...model.efforts];
    },
    // #12298: 子代理路由不列确知断开的订阅来源(连接态是桌面宿主的凭证事实,纯读)。
    isNativeProviderSourceConnected: subscriptionSourceConnected,
    resolvePiRuntimeModelDescriptor: opts.resolvePiRuntimeModelDescriptor,
    resolvePiRuntimeModels: opts.resolvePiRuntimeModels,
    resolvePiGatewayModelDescriptor: opts.resolvePiGatewayModelDescriptor,
    // `cindy` is the gateway fallback block even when the session starts on a subscription or
    // BYOM provider. Its explicit protocol comes from the exact XD model; the local Pi table only
    // fills a remote omission and never inherits the currently selected provider's endpoint.
    resolvePiGatewayModelApi: resolvePiCindyGatewayModelApi,
    resolvePiGatewayModelSpec: resolvePiCindyGatewayModelSpec,
    getGhostRosterPrompt: opts.getGhostRosterPrompt,
    resolvePiProjectTrustInput: opts.resolvePiProjectTrustInput,
    getRemotePiTransport: opts.getRemotePiTransport,
    probeRemotePiProviderEndpoint: opts.probeRemotePiProviderEndpoint,
    getRemotePiFileOps: opts.getRemotePiFileOps,
    getRemoteAgentFileOps: opts.getRemoteAgentFileOps,
    resolveRemotePiBinaryPath: opts.resolveRemotePiBinaryPath,
    remotePiSkipMcpBridge: opts.remotePiSkipMcpBridge,
    getRemotePiAgentProxyEnv: opts.getRemotePiAgentProxyEnv,
  });
}
