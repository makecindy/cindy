import { listEvaluationModels } from '../cindy-evaluate/models.js';
import { createXaiProviderTokenReader } from './xaiProviderToken.js';
import { createCatalogCache } from './catalogCache.js';
import { isModelContextLimitCustomized, readModelContextLimits } from './model-context-limit-store.js';
import { requestCodexApiModelProbe } from './codex-api-model-capabilities.js';
import { readModelPriceOverrideView } from '../usage/modelPriceOverrideStore.js';
import { readProviderPresentation, readProviderConnectionIcons } from './provider-presentation-store.js';
import { projectSubscriptionFastPolicy } from './subscription-fast-policy.js';
import { filterLegacyGptContextProfiles } from './legacy-context-profiles.js';
import { subscriptionAccountState, isXaiSubscriptionProviderId, resetSubscriptionAccountCaches } from './subscription-account-auth.js';
/**
 * createDesktopProviderService —— 桌面端目录加载落地 + provider-service 接线。
 *
 * 两块职责：
 *   1. 目录加载器 `ensureActiveCatalogLoaded`：用 electron net.request 拉公共 Catalog、node fs 读 dev
 *      本地文件，把结果写进 active-catalog 单例（getActiveCatalog 同步读）。
 *        - release / dev：都从区域化 Model Access 公共接口加载，失败时回退旧 OSS 目录。
 *        - dev 可由 XDT_MODELS_PATH 指向本地文件即时生效（本地文件优先于远端）。
 *        - env 兜底：XDT_MODELS_URL（完整覆盖 URL）/ XDT_DISABLE_MODELS_FETCH（强制不联网）。
 *      **每进程拉一次、存内存、无 TTL**：启动总是先拉远端；失败时才读按端点隔离的
 *      last-known-good 快照，最后回退 bundled。
 *      启动期（splash）由 bootstrap-electron 在构造 Maker 前 await 一次（见 registerMakerIpcsAfterSplash）。
 *   2. `getDesktopProviderService`：把 active-catalog + 连接状态读取器注入 provider-service。
 *      连接状态直接复用现有凭证存储——XD = 托管 gateway key 是否存在、
 *      Anthropic = 内置 Claude Code CLI 是否已登录(且 Cindy 获准使用)、OpenAI = Codex 是否 OAuth 登录。
 *      与设置页现有 auth 流程同源，不另立通道。
 */

import { app, net } from 'electron';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { subscriptionProviderAccountKeys, hasConnectedSubscriptionPool, hasUnavailableSubscriptionPoolAccount, isSubscriptionPoolReadUnreachable, lastConfirmedSubscriptionModelsAt, refreshSubscriptionPool,
  refreshSubscriptionPoolCodexModels,
  readSubscriptionPoolCodexModels,
  readSubscriptionPoolClaudeModels,
  refreshSubscriptionPoolClaudeModels, isStandaloneApiKeyPoolConnection,
  resetDefaultSubscriptionCodexDiscovery } from '../subscription-accounts/runtime.js';
import { readPool } from '../subscription-accounts/store.js';
import { apiKeyPoolMembers } from '../subscription-accounts/apiKeyMembers.js';
import { subscriptionProviderContainerName } from '../../shared/subscriptionProviderName.js';
import {
  accountProviderId,
  providerAccounts,
  readCreatedSubscriptionProviders,
  readCreatedSubscriptionProvidersIfReadable,
  readMergedProviderAccount,
  restoreAutoMergedLegacyCodexAccounts,
  resolveSubscriptionPoolProvider,
} from '../subscription-accounts/placement.js';
import { setMergedProviderPoolResolver } from './mergedProviderPool.js';
import {
  BUNDLED_CATALOG,
  compareModelRegistryRevisions,
  decideModelRegistrySnapshot,
  DEFAULT_REMOTE_CATALOG_BUDGET_MS,
  loadCatalog,
  loadCatalogWithSource,
  parseCatalog,
  isModelDisabled,
  isProviderDisabled,
  storedCustomProviderId,
  xaiAccountKey,
  type Catalog,
  type CatalogCapabilityEvidence,
  type CatalogIO,
  type CatalogLoadResult,
  type CatalogSourceConfig,
} from '@cindy/model-providers';

import { createLogger } from '../logger.js';
import { codexAccountState, codexAccountHome } from './codex-account-auth.desktop.js';
import { codexAccountDisplayKey } from './codex-auth-identity.js';
import { readNativeCodexTokens } from '../subscription-accounts/nativeCli.js';
import { getCodexHome } from './codex-home-path.js';
import { publishSubscriptionPoolProviders as publishSubscriptionPoolProvidersWith } from './subscriptionPoolCatalog.js';
import { getDesktopProviderModelAccessCatalog, projectDesktopSubscriptionPoolCatalog as projectSubscriptionPoolCatalog } from './subscriptionPoolCatalog.desktop.js';
import { setGuestProviderModelCatalogReader } from './guest-provider-route-store.js';
import { listReadyProviderMediaModels } from '../cindy-media/providerMediaRuntime.js';
import { speechModels } from '../voice-conversation/models.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import {
  filterEnabledGatewayMediaModels,
  isMediaModelExecutable,
} from '../model-access/mediaModels.js';
import { hasCustomProviderCredential } from './provider-connection-state.js';
import { getBaseUrl } from '../manifestService.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getBuildClientEndpoint, getClientEndpoint } from '../clientEndpointsService.js';
import {
  commitActiveCatalogSnapshot,
  clearDiscoveredProviderModels,
  getActiveCatalog,
  getXdGatewayModels,
  getModelPlaneWarnings,
  setActiveCatalog,
  setCustomProviderConfigs,
  setCustomProviders,
  setDiscoveredCodexModels,
  setLocalCatalogOverrides,
  setSubscriptionPoolProviders,
} from './active-catalog.js';
import { readModelCatalogOverrides } from './model-catalog-override-store.js';
import {
  readCodexDiscoveredModels,
  readCodexDiscoveredModelsForAuthRefresh,
} from './codex-model-discovery.js';
import {
  hasAnthropicDiscoveredModels,
  loadAnthropicModelsFromDiskCache,
  refreshAnthropicModelsFromProbe,
  requestAnthropicModelProbe,
} from './model-discovery/anthropic.js';
import {
  clearXaiDiscoveredModels,
  loadXaiModelsFromDiskCache,
  refreshXaiModelsFromHttp,
} from './model-discovery/xai.js';
import { createProviderService, type ConnectionReadOptions, type ProviderService } from './provider-service.js';
import { readModelDisableOverrides, setProviderDisabled } from './model-disable-store.js';
import { listCustomProvidersWithSecureHeaders } from './custom-provider-header-secrets.js';
import { updateCustomProviderIfUnchanged } from './custom-provider-store.js';
import { migrateManagedOllamaProvider } from '../local-model-runtime/managedOllamaProvider.js';
import { migrateLocalConnectProvider } from '../../shared/localConnectHarness.js';
import {
  setCustomProviderKeyReader,
  setCustomProviderHeaderReader,
  setOAuthTokenReader,
  setProviderOAuthTokenReader,
  setProviderViewsReader,
  type ProviderOAuthTokenReadOptions,
} from './provider-route.js';
import { setDiagnosticsKeyReader, setDiagnosticsOAuthTokenReader } from './provider-diagnostics.js';
import {
  configureGenericOAuth,
  hasGenericOAuthLogin,
  readGenericOAuthAccessToken,
  resetGenericOAuthMemoryCache,
} from './generic-oauth.desktop.js';
import {
  genericOAuthSecretIo,
  addProviderSecretsClearedListener,
} from '../secrets/providerSecretStore.js';
import { readClaudeApiKey, desktopCodexAuthAdapter } from './auth-adapters.js';
import {
  getProviderSecretStore,
  readCustomProviderHeaders,
  readCustomProviderKey,
} from '../secrets/providerSecretStore.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginUnbound } from './claude-native-auth.js';
import { peekClaudeCliLoginStatus } from './claude-native-cli-status.js';
import { readClaudeCliLoginStatus } from './claude-native-cli.desktop.js';
import {
  getGrokAccessToken,
  hasGrokOAuthLogin,
  grokAccountIdentity,
  recoverGrokAuthAfterRejection,
  resetGrokOAuthMemoryCache,
} from './grok-oauth-login.desktop.js';
import {
  notifyOpenAiMediaCredentialChanged,
  refreshOpenAiMediaModels,
} from './model-discovery/openai-media.js';
import { clearXaiMediaModels } from './model-discovery/xai-media.js';
import { organizationProviderLogoKind } from '../organizationProviderLogo.js';
import { getAuthState } from '../authManager.js';
import { getCindyAiProviderName, getCindyAiProviderLogoKind } from '../cindyAiProviderName.js';
import { getActiveAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { filterProviderCatalogForAccount } from './provider-access-policy.js';
import { getAppCapabilities } from '../appCapabilities.js';
import {
  claimDetectedNativeProviderAuth,
  getNativeProviderAuthSource,
  isNativeProviderAuthBound,
  isNativeProviderAuthRevoked,
  migrateLegacyNativeProviderAuthBindings,
} from './nativeProviderAuthBinding.js';
import { hasLegacyOwnerNamespaceClaim } from '../ownerNamespaceMigration.js';
import { broadcastReferenceModelPricing, setReferencePricingDisplayProviders } from '../usage/referenceModelPricing.js';

const log = createLogger('provider-service');

/**
 * electron net.request GET → 文本。非 200 / 超时 / 网络错均 reject，
 * 由 loadCatalog 兜底到内置目录（绝不让目录加载抛穿）。
 */
function fetchText(url: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    try {
      const request = net.request(url);
      request.setHeader('Cache-Control', 'no-cache');
      const decoder = new StringDecoder('utf8');
      let body = '';
      const timer = setTimeout(() => {
        request.abort();
        settle(() => reject(new Error(`catalog fetch timeout: ${url}`)));
      }, timeoutMs);

      request.on('response', (response) => {
        response.on('error', (err) => {
          clearTimeout(timer);
          settle(() => reject(err));
        });
        if (response.statusCode !== 200) {
          clearTimeout(timer);
          settle(() => reject(new Error(`catalog fetch HTTP ${response.statusCode}`)));
          // No error body is needed; draining after clearing the timer can hang.
          request.abort();
          return;
        }
        response.on('data', (chunk) => {
          body += decoder.write(chunk);
        });
        response.on('end', () => {
          clearTimeout(timer);
          settle(() => resolve(body + decoder.end()));
        });
      });
      request.on('error', (err) => {
        clearTimeout(timer);
        settle(() => reject(err));
      });
      request.end();
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
}

const { catalogLkgEnvelope, catalogLkgPath, catalogLkgTemporaryPath, readCatalogLkg, replaceCatalogLkgFile, selectCatalogLkgSnapshot, serializeCatalogLkgWrite, writeCatalogLkg } = createCatalogCache(() => app.getPath('userData'));

/** 桌面端 CatalogIO —— net + fs + 按端点隔离的 last-known-good 快照。 */
const io: CatalogIO = {
  fetchText,
  readCache: readCatalogLkg,
  writeCache: writeCatalogLkg,
  async readFile(p) {
    try {
      return await fsp.readFile(p, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  },
  log: (level, msg, meta) => log[level](msg, meta),
};

/**
 * 构建目录源配置。release 与 dev 统一使用区域化 Model Access 公共接口，旧 OSS 保留为迁移期回退。
 *
 * 会话切到另一 auth realm 时，Model Access 公共接口随 active endpoint 改变并触发整份目录
 * 重载。旧 OSS 只属于安装包区域，因此仅同区加载允许使用；跨区主源失败时直接退化 bundled，
 * 绝不把安装区域的 provider/routing 目录冒充成组织区域目录。
 */
function buildSource(): CatalogSourceConfig {
  const explicitUrl = process.env.XDT_MODELS_URL;
  const baseUrl = getClientEndpoint('modelAccessApiBaseUrl');
  const usesBuildRealm = baseUrl === getBuildClientEndpoint('modelAccessApiBaseUrl');
  return {
    url: explicitUrl,
    localPath: process.env.XDT_MODELS_PATH,
    baseUrl,
    fallbackBaseUrl: !usesBuildRealm ? undefined : getBaseUrl(),
    remoteBudgetMs: DEFAULT_REMOTE_CATALOG_BUDGET_MS,
    disableFetch: process.env.XDT_DISABLE_MODELS_FETCH === '1',
  };
}

function catalogSourceKey(source: CatalogSourceConfig): string {
  return JSON.stringify({
    url: source.url ?? null,
    localPath: source.localPath ?? null,
    baseUrl: source.baseUrl ?? null,
    fallbackBaseUrl: source.fallbackBaseUrl ?? null,
    disableFetch: source.disableFetch ?? false,
  });
}

/**
 * 一次性清理旧版本遗留的未分 scope 目录缓存（provider-catalog-cache.json + .tmp）。
 * 新版 LKG 使用 cache/model-catalog/<scope-hash>.json，不读取这两个历史文件。
 * best-effort：不存在 / 删除失败都静默忽略（fsp.rm force 不因 ENOENT 抛），绝不阻塞或抛。
 */
async function cleanupLegacyCatalogCache(): Promise<void> {
  const file = path.join(app.getPath('userData'), 'provider-catalog-cache.json');
  for (const p of [file, `${file}.tmp`]) {
    try {
      await fsp.rm(p, { force: true });
    } catch {
      /* 历史孤儿清理失败无所谓（权限 / 占用等），不影响目录加载。 */
    }
  }
}

let activeLoaded = false;
let activeInflight: Promise<Catalog> | null = null;
let catalogRefreshInflight: {
  sourceKey: string;
  promise: Promise<Catalog>;
} | null = null;
let activeCatalogSourceKey: string | null = null;
let endpointReloadGeneration = 0;
let endpointReloadInflight: {
  sourceKey: string;
  promise: Promise<Catalog>;
} | null = null;

const readXaiProviderOAuthToken = createXaiProviderTokenReader({
  getGrokAccessToken: (...args) => getGrokAccessToken(...args),
  recoverGrokAuthAfterRejection: (...args) => recoverGrokAuthAfterRejection(...args),
});

/** Set 用稳定函数引用去重，ensureActiveCatalogLoaded 的幂等调用不会重复注册清理副作用。 */
function handleProviderSecretsCleared(): void {
  resetGenericOAuthMemoryCache();
  resetGrokOAuthMemoryCache();
  resetSubscriptionAccountCaches();
  clearDiscoveredProviderModels();
  clearXaiDiscoveredModels();
  clearXaiMediaModels();
  notifyOpenAiMediaCredentialChanged();
}

/**
 * 启动期（splash）await 一次：加载远端目录写入 active-catalog。幂等 + 并发去重。
 * loadCatalog 永不抛（最差回落 bundled），加载后的 Claude 账号池预热失败也只记日志，故本函数也不会抛。
 * 调用点：bootstrap-electron 的 registerMakerIpcsAfterSplash，第一次 getMaker() 构造之前。
 */
export function ensureActiveCatalogLoaded(): Promise<Catalog> {
  // 接通自定义供应商密钥读取器（idempotent）：provider-route 用 setter 注入避免触电，
  // 这里在路由发生前（splash 早于任何 turn）把真实 safeStorage 读取接进去。
  setCustomProviderKeyReader(readCustomProviderKey);
  setCustomProviderHeaderReader(readCustomProviderHeaders);
  setProviderOAuthTokenReader((providerId, agent, options) => {
    if (isXaiSubscriptionProviderId(providerId)) return readXaiProviderOAuthToken(options, providerId);
    // Claude 订阅凭证只在内置 Claude Code CLI 里,Cindy 从不读取;因此不为任何
    // provider 路由(含 Codex / Pi bridge)提供 Claude 订阅 token。
    return null;
  });
  // 测试连接探测与路由同源读 key（同 setter 模式，见 provider-diagnostics.ts）。
  setDiagnosticsKeyReader(readCustomProviderKey);
  // 通用 OAuth Runner 接线（idempotent）：safeStorage blob IO + 系统浏览器拉起;
  // 路由与连接测试共用异步 reader，必要时先完成刷新。
  configureGenericOAuth({
    storage: genericOAuthSecretIo,
    openExternal: async (url) => {
      const { shell } = await import('electron');
      await shell.openExternal(url);
    },
  });
  // 账号切换清空本机密钥后,同步失效 generic-oauth 的内存缓存——
  // 不失效的话磁盘 blob 已删但缓存还热,B 账号会继续用 A 的 token 路由(串号)。
  addProviderSecretsClearedListener(handleProviderSecretsCleared);
  const readOAuthToken = (providerId: string): Promise<string | null> => {
    const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
    const storageProviderId =
      provider?.source === 'user' ? storedCustomProviderId(providerId) : providerId;
    return readGenericOAuthAccessToken(storageProviderId, provider?.auth.oauth);
  };
  setOAuthTokenReader(readOAuthToken);
  setDiagnosticsOAuthTokenReader(readOAuthToken);
  // 在启动期固定 service 实例，避免请求路由热路径重复进入 getter 里的 legacy
  // owner 绑定迁移；每次 listProviders 仍会实时读取凭证连接态。
  const providerService = getDesktopProviderService();
  setProviderViewsReader(() =>
    providerService.listProviders({
      allowSideEffects: false,
      catalog: getActiveCatalog(),
    }),
  );
  if (activeLoaded) {
    // 幂等路径也重同步本地 override:手改文件 / 换 owner 后,任何经过这里的
    // 刷新触发都会带出新快照(store 内 mtime/路径守卫,未变零开销)。
    syncLocalCatalogOverridesIntoActiveCatalog();
    const activeCatalog = getActiveCatalog();
    logModelPlaneWarnings();
    return Promise.resolve(activeCatalog);
  }
  if (!activeInflight) {
    const source = { ...buildSource(), remoteBudgetMs: 2_500 };
    const sourceKey = catalogSourceKey(source);
    // 首次加载时顺手清掉旧版磁盘缓存孤儿（fire-and-forget，每进程一次）。
    void cleanupLegacyCatalogCache();
    let authorityCatalog: CatalogLoadResult['authorityCatalog'] = null;
    let capabilityEvidence: CatalogCapabilityEvidence = 'fallback';
    let unverifiedXdMediaKinds: CatalogLoadResult['unverifiedXdMediaKinds'] = [
      'image',
      'video',
      'embedding',
    ];
    activeInflight = loadCatalog(source, io, (result) => {
      authorityCatalog = result.authorityCatalog;
      capabilityEvidence = result.capabilityEvidence;
      unverifiedXdMediaKinds = result.unverifiedXdMediaKinds;
    })
      .then(async (catalog) => {
        activeCatalogSourceKey = sourceKey;
        setActiveCatalog(catalog, { authorityCatalog, capabilityEvidence, unverifiedXdMediaKinds });
        syncLocalCatalogOverridesIntoActiveCatalog();
        getActiveCatalog();
        logModelPlaneWarnings();
        broadcastReferenceModelPricing();
        // 读 codex models_cache.json 得到规范化快照,由 active-catalog 同时投影到 Codex 与
        // Claude bridge。null 表示没读到有效 cache,保留现值 / 静态兜底;[] 表示合法空快照。
        try {
          const discovered = await readCodexDiscoveredModels();
          if (discovered !== null) setDiscoveredCodexModels(discovered);
        } catch {
          /* 读/映射失败:保持现值,不影响启动 */
        }
        // Anthropic 动态清单:同步加载磁盘缓存(上次成功结果,登录态 gate 在内部),
        // 让首次 maker 构建的 availableModels 派生就包含它。gate 读的是 CLI 登录态:只有
        // 已连接 Claude 订阅的用户才等一次 `claude auth status`(约 0.1–0.3s),其余用户的
        // 启动不等 CLI 进程(未绑定时缓存加载本就早退)。此后由会话 init 的 SDK 捕获刷新。
        // 账号池读取只是预热:启动时账号边界(未登录 → 已登录)尚未提交完会让它抛
        // `Subscription account owner changed`。splash 的 check-environment 会 await 本函数,
        // 抛出就把启动打成「环境初始化失败」;这里只记日志,之后的 provider 读取按新 owner 重读。
        if (readPool('anthropic')) {
          await refreshSubscriptionPool('anthropic').catch((err: unknown) => {
            log.warn('Claude subscription pool warm-up skipped during catalog load', { error: String(err) });
          });
        }
        if (isNativeProviderAuthBound('anthropic') || hasConnectedSubscriptionPool('anthropic')) {
          await readClaudeCliLoginStatus();
          await loadAnthropicModelsFromDiskCache();
        }
        // xAI 账号成员同样先恢复当前 owner 的成功 LKG，再后台读官方账号清单。
        // 无 LKG / 刷新失败时 active-catalog 才继续使用 server Catalog → bundled 救急。
        await loadXaiModelsFromDiskCache();
        void refreshXaiModelsFromHttp();
        void refreshOpenAiMediaModels();
        activeLoaded = true;
        return catalog;
      })
      .finally(() => {
        activeInflight = null;
      });
  }
  return activeInflight;
}

/**
 * Auth realm 激活后的整目录重载。若目标端点变化，先同步失效旧区域目录并回到
 * bundled，再异步加载目标区域；generation 保证快速 CN↔Global 切换时迟到响应
 * 不能覆盖最新区域。
 */
export function reloadActiveCatalogForEndpointChange(): Promise<Catalog> {
  if (!activeLoaded) {
    return ensureActiveCatalogLoaded().then(() => reloadActiveCatalogForEndpointChange());
  }

  // owner 切换与 endpoint/realm 切换可能同时发生；即使 URL 没变、下面直接早退，
  // 也必须先按新的 ownerScopedUserDataPath 换掉本地 override，不能让上一账号的
  // additions/patches 继续留在 active-catalog 内存层。
  syncLocalCatalogOverridesIntoActiveCatalog();
  // Secret invalidation can run before the owner commit. Re-read the committed
  // owner's image key synchronously, even when the endpoint fast path is reused.
  void refreshOpenAiMediaModels();

  const source = buildSource();
  const sourceKey = catalogSourceKey(source);
  if (endpointReloadInflight?.sourceKey === sourceKey) {
    return endpointReloadInflight.promise;
  }
  if (activeCatalogSourceKey === sourceKey && endpointReloadInflight === null) {
    return Promise.resolve(getActiveCatalog());
  }

  const generation = ++endpointReloadGeneration;
  activeCatalogSourceKey = null;
  // 必须在网络 await 前失效：登录提交后 renderer/agent 可能立即读取目录。
  setActiveCatalog(BUNDLED_CATALOG, { capabilityEvidence: 'fallback' });
  broadcastReferenceModelPricing();

  let authorityCatalog: CatalogLoadResult['authorityCatalog'] = null;
  let capabilityEvidence: CatalogCapabilityEvidence = 'fallback';
  let unverifiedXdMediaKinds: CatalogLoadResult['unverifiedXdMediaKinds'] = [
    'image',
    'video',
    'embedding',
  ];
  const flight = loadCatalog(source, io, (result) => {
    authorityCatalog = result.authorityCatalog;
    capabilityEvidence = result.capabilityEvidence;
    unverifiedXdMediaKinds = result.unverifiedXdMediaKinds;
  })
    .then((catalog) => {
      if (
        endpointReloadGeneration !== generation ||
        catalogSourceKey(buildSource()) !== sourceKey
      ) {
        return getActiveCatalog();
      }
      activeCatalogSourceKey = sourceKey;
      setActiveCatalog(catalog, { authorityCatalog, capabilityEvidence, unverifiedXdMediaKinds });
      broadcastReferenceModelPricing();
      return getActiveCatalog();
    })
    .finally(() => {
      if (endpointReloadInflight?.promise === flight) {
        endpointReloadInflight = null;
      }
    });
  endpointReloadInflight = { sourceKey, promise: flight };
  return flight;
}

/**
 * 重载模型平面(xAI 双 root 静态清单 + 统一 modelRegistry)。先确保启动期动态发现
 * 已完成,再复用同一 `loadCatalogWithSource` 源选择;bundled fallback 视为失败保
 * LKG。守卫序:realm/generation → updatedAt 时间单调 → 同一时刻规范化 digest
 * (同=no-op,异=拒收+告警——线上纠错必须 forward-fix 抬 updatedAt)。通过后经
 * `commitActiveCatalogSnapshot` **单次 swap、单次 markChanged** 提交,成功且有
 * 变化 = 恰 1 revision/1 广播(出口只有 active-catalog changedListener),
 * fallback → current 会连同完整目录快照一起替换；精确 no-op/失败/拒收 = 0。
 */
export async function refreshActiveCatalogFromSource(): Promise<Catalog> {
  await ensureActiveCatalogLoaded();
  const sourceConfig = buildSource();
  // XDT_DISABLE_MODELS_FETCH=1 时这里根本不会发起请求,落到 bundled 是
  // 预期行为而非网络失败——用专用错误码如实返回,不让 renderer 误报成可重试的刷新失败。
  // XDT_MODELS_PATH 是纯本地源,不依赖远程拉取,不受 disableFetch 约束。
  if (sourceConfig.disableFetch && !sourceConfig.localPath) {
    throwIpcError(
      'MODEL_CATALOG_FETCH_DISABLED',
      '模型目录远程拉取未启用,本次未发起请求(若已设 XDT_DISABLE_MODELS_FETCH=1 请先移除)',
    );
  }
  const sourceKey = catalogSourceKey(sourceConfig);
  if (catalogRefreshInflight?.sourceKey === sourceKey) {
    return catalogRefreshInflight.promise;
  }
  const generation = endpointReloadGeneration;
  const flight = loadCatalogWithSource(sourceConfig, io)
    .then(({ catalog, authorityCatalog, source, capabilityEvidence, unverifiedXdMediaKinds }) => {
      if (source === 'bundled') {
        throw new Error('catalog refresh exhausted configured sources; keeping current snapshot');
      }
      if (
        endpointReloadGeneration !== generation ||
        activeCatalogSourceKey !== sourceKey ||
        catalogSourceKey(buildSource()) !== sourceKey
      ) {
        return getActiveCatalog();
      }
      const currentRegistry = getActiveCatalog().modelRegistry;
      const incomingRegistry = catalog.modelRegistry;
      if (currentRegistry && incomingRegistry) {
        const relation = compareModelRegistryRevisions(incomingRegistry, currentRegistry);
        if (relation === 'older') {
          // 旧版拒收，不 commit，零 revision 零广播。
          return getActiveCatalog();
        }
        if (relation === 'same') {
          // Registry 相同不代表 provider media / presets 等完整目录相同；无论本次
          // 选中 current 还是 fallback，都必须把完整快照与能力证据原子安装。
          // commitActiveCatalogSnapshot 会保留完整快照与证据均相同的精确 no-op。
          commitActiveCatalogSnapshot(catalog, {
            authorityCatalog,
            capabilityEvidence,
            unverifiedXdMediaKinds,
          });
          return getActiveCatalog();
        }
        if (relation === 'invalid-incoming') {
          log.warn('model registry updatedAt is invalid; rejecting', {
            incomingUpdatedAt: incomingRegistry.updatedAt,
            currentUpdatedAt: currentRegistry.updatedAt,
          });
          return getActiveCatalog();
        }
        if (relation === 'conflict') {
          // 同一 revision 异内容 = 非法重发:拒收保当前快照并告警(telemetry 走日志管道)。
          log.warn(
            'model registry republished the same revision with different content; rejecting',
            {
              incomingUpdatedAt: incomingRegistry.updatedAt,
              currentUpdatedAt: currentRegistry.updatedAt,
            },
          );
          return getActiveCatalog();
        }
      }
      commitActiveCatalogSnapshot(catalog, {
        authorityCatalog,
        capabilityEvidence,
        unverifiedXdMediaKinds,
      });
      // computeMerged 在这里同步完成，确保告警属于刚提交的同一代目录；不能读取
      // 上一代惰性缓存留下的 warnings。
      const activeCatalog = getActiveCatalog();
      logModelPlaneWarnings();
      broadcastReferenceModelPricing();
      return activeCatalog;
    })
    .finally(() => {
      if (catalogRefreshInflight?.promise === flight) catalogRefreshInflight = null;
    });
  catalogRefreshInflight = { sourceKey, promise: flight };
  return flight;
}

/**
 * 把 owner-scoped 本地目录 override 快照同步进 active-catalog。mtime/路径守卫在
 * store 内(手改文件、换 owner 都会现读);内容未变时不触发 revision。
 * 调用点:启动装载、目录刷新、realm 重载——owner 切换后任一路径都会带出新快照。
 */
let lastSyncedOverridesJson: string | null = null;
let lastLoggedModelPlaneWarningsJson: string | null = null;

function logModelPlaneWarnings(): void {
  const warnings = getModelPlaneWarnings();
  if (warnings.length === 0) {
    lastLoggedModelPlaneWarningsJson = null;
    return;
  }
  const serialized = JSON.stringify(warnings);
  if (serialized === lastLoggedModelPlaneWarningsJson) return;
  lastLoggedModelPlaneWarningsJson = serialized;
  log.warn('model plane ignored inconsistent registry/local entries', {
    count: warnings.length,
    samples: warnings.slice(0, 5),
  });
}

export function syncLocalCatalogOverridesIntoActiveCatalog(): void {
  const overrides = readModelCatalogOverrides();
  const serialized = JSON.stringify(overrides);
  if (serialized === lastSyncedOverridesJson) return;
  lastSyncedOverridesJson = serialized;
  setLocalCatalogOverrides(overrides);
}

/**
 * 重读 codex models_cache.json 并刷新 catalog 里的规范化 Codex 模型快照。
 * 启动期 ensureActiveCatalogLoaded 只读一次,若当时 models_cache 尚不存在(codex 从未登录 /
 * 首次登录还没写缓存)或 codex 之后发现了新模型,discovered 列表会一直停在启动时的旧值直到
 * 重启 —— 因此 codex auth 变化(登录/登出/切模式)收口时调用本函数,再广播 provider 更新,
 * renderer refetch 即能看到最新清单。登出时由 authenticated=false 直接清空；登录边界
 * 读取失败 / cache 缺失时也清空动态快照，回到静态目录，避免继续暴露上一账号的模型。
 */
export async function refreshDiscoveredCodexModels(
  authenticated = true,
  shouldApply: () => boolean = () => true,
): Promise<void> {
  if (!shouldApply()) return;
  resetDefaultSubscriptionCodexDiscovery(authenticated);
  if (!authenticated) {
    if (shouldApply()) setDiscoveredCodexModels([]);
    return;
  }
  const discovered = await readCodexDiscoveredModelsForAuthRefresh();
  if (shouldApply()) setDiscoveredCodexModels(discovered);
}

/**
 * 把当前账号 localDb 里的自定义供应商配置展开成标准 Provider，注入 active-catalog。
 *
 * 调用时机：
 *   - DB ready / 换账号（bootstrap onReady(userId)，DB 文件按 user 切片，重开后内容随账号变）；
 *   - 自定义供应商 CRUD 之后（providerHandlers，刷新 active-catalog 让路由 / 列表 / 选择器即时反映）。
 *
 * best-effort：localDb 未就绪 / 读失败时清空 custom（不抛），不影响内置供应商与路由默认行为。
 */
// Same-owner refreshes can overlap (startup readiness, model discovery, and Settings CRUD). An
// older DB read must never publish after a newer one or a persisted capability can disappear from
// the in-memory routing catalog until the next full app restart.
let customProviderCatalogRefreshGeneration = 0;

let upgradeSplitRepair: (() => Promise<void>) | null = null;
/** Installed by subscription-accounts/upgradeSplitRepair.desktop.ts (window process only; Host never writes). */
export function setUpgradeSplitRepair(repair: (() => Promise<void>) | null): void {
  upgradeSplitRepair = repair;
}

export async function refreshCustomProvidersIntoCatalog(
  shouldApply: () => boolean = () => true,
): Promise<void> {
  if (!shouldApply()) {
    log.info('discarded stale custom provider catalog refresh');
    return;
  }
  const generation = ++customProviderCatalogRefreshGeneration;
  const owner = activeOwnerScopeKey();
  const isCurrent = (): boolean =>
    generation === customProviderCatalogRefreshGeneration && owner === activeOwnerScopeKey() && shouldApply();
  try {
    const configs = await listCustomProvidersWithSecureHeaders();
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh');
      return;
    }
    const next = configs.map((config) => {
      const migrated =
        migrateManagedOllamaProvider(config) ?? migrateLocalConnectProvider(config);
      return migrated ?? config;
    });
    const persisted = await Promise.all(
      next.flatMap((config, index) => {
        const previous = configs[index];
        if (!previous || JSON.stringify(config.runtimes) === JSON.stringify(previous.runtimes)) {
          return [];
        }
        if (!isCurrent()) return [];
        return [
          updateCustomProviderIfUnchanged(previous.id, previous, config).catch((err: unknown) => {
            log.warn('persist migrated custom provider failed', {
              id: config.id,
              err: String(err),
            });
            return false;
          }),
        ];
      }),
    );
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh after migration');
      return;
    }
    if (persisted.some((applied) => applied !== true)) {
      const fresh = await listCustomProvidersWithSecureHeaders();
      if (!isCurrent()) {
        log.info('discarded stale custom provider catalog refresh after cas miss');
        return;
      }
      setCustomProviderConfigs(fresh);
      requestCodexApiModelProbe();
      log.info('custom providers merged into active catalog after cas miss', { count: fresh.length });
      return;
    }
    setCustomProviderConfigs(next);
    // Publish old routes first. Accounts are never merged automatically any more (2026-11-13,
    // subscription-account-pools.md 合并与拿出由用户决定); connections the 11-11 upgrade folded into
    // OpenAI belong to their own connection again, keeping their account, login and task bindings.
    try {
      await restoreAutoMergedLegacyCodexAccounts(
        new Set(next.filter(config => config.auth?.method === 'oauth' && config.auth.native === 'codex')
          .map(config => config.id)),
        {
          disable: providerId => setProviderDisabled(providerId, true),
          isDisabled: providerId => readModelDisableOverrides().disabledProviders?.[providerId] === true,
          isCurrent,
        },
      );
    } catch {
      // The merged view stays as it was; the next refresh retries.
      log.warn('restoring pooled subscription accounts did not complete');
    }
    // Old pooled accounts stay in their built-in provider (2026-11-18, subscription-account-pools.md
    // 升级不再自动拆分). Where the 0.1.137–0.1.139 split left the built-in provider without a usable
    // account, the desktop wiring merges the untouched split provider back. Not awaited: a merge
    // reads account snapshots, which must not hold up provider readiness; it never rejects.
    if (isCurrent()) void upgradeSplitRepair?.();
    if (!isCurrent()) return;
    publishSubscriptionPoolProviders();
    requestCodexApiModelProbe();
    log.info('custom providers merged into active catalog', { count: next.length });
  } catch (err) {
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh failure', {
        err: String(err),
      });
      return;
    }
    setCustomProviders([]);
    log.warn('failed to load custom providers; cleared current owner catalog snapshot', {
      err: String(err),
    });
  }
}

/**
 * 连接态读取路径上的原生 Harness 绑定自愈。
 *
 * 写失败绝不抛穿:connection 回调服务于 listProviders,抛出会让整份供应商列表取不到,
 * 比「这一次没认领上」严重得多 —— 下一次读取还会再试。Codex 的同款自愈挂在异步
 * reconcile 收口(见 auth-adapters.claimDetectedCodexOAuthBinding),因为它的凭证是
 * 惰性物化的；Claude 凭证同步可读，在读连接态时就地认领即可。
 */
async function claimNativeProviderAuthOnRead(
  provider: 'anthropic',
  hasCredential: () => boolean,
  onClaimed?: () => void | Promise<void>,
  waitForClaimed = false,
): Promise<void> {
  try {
    if (!claimDetectedNativeProviderAuth(provider, hasCredential)) return;
    log.info('native provider credential auto-bound to current owner', { provider });
    const ownerAtClaim = getActiveAppSession();
    const notifyIfClaimStillCurrent = () => {
      const current = getActiveAppSession();
      if (
        current.generation !== ownerAtClaim.generation ||
        current.dataOwnerId !== ownerAtClaim.dataOwnerId
      ) {
        log.info('native provider claim broadcast skipped after owner change', {
          provider,
          claimedGeneration: ownerAtClaim.generation,
          currentGeneration: current.generation,
        });
        return;
      }
      notifyNativeProviderClaimed();
    };
    const claimedWork = onClaimed?.();
    if (waitForClaimed) {
      await claimedWork;
      // 认领成功 = 这家供应商刚从「未连接」翻成「已连接」,但只有触发这次读取的那个调用方
      // 拿到了新快照。其它窗口会一直留着 connected:false;配对的手机 / 控制端更是只认
      // maker:provider:changed 这一条推送来失效缓存,不广播就永远停在旧快照
      // (PR #548 review)。显式登录 / 登出路径本来就会广播,自愈这条同样得补上。
      notifyIfClaimStillCurrent();
      return;
    }
    if (claimedWork) {
      // 连接态已经在本次读里从 false 翻成 true，必须立即广播；媒体／模型发现可以继续
      // 在后台跑，成功时 active-catalog revision 会再广播清单变化。不能让慢上游把
      // “已连接”本身拖到超时以后才出现在其它窗口。
      notifyIfClaimStillCurrent();
      void Promise.resolve(claimedWork).catch((err) => {
        log.warn('native provider post-claim work failed', { provider, error: String(err) });
      });
      return;
    }
    // 认领成功 = 这家供应商刚从「未连接」翻成「已连接」,但只有触发这次读取的那个调用方
    // 拿到了新快照。其它窗口会一直留着 connected:false;配对的手机 / 控制端更是只认
    // maker:provider:changed 这一条推送来失效缓存,不广播就永远停在旧快照
    // (PR #548 review)。显式登录 / 登出路径本来就会广播,自愈这条同样得补上。
    notifyIfClaimStillCurrent();
  } catch (err) {
    log.warn('native provider auth binding claim failed', { provider, error: String(err) });
  }
}

/**
 * 首个 Anthropic 绑定认领后的目录补拉共用同一趟 flight。
 * 普通 provider 读取只启动后台补拉并保留低延迟/LKG；scheduler 与 Orca 等明确要求
 * post-claim routing snapshot 的调用方通过 waitForDiscovery 共等这趟 flight。
 */
let anthropicClaimDiscoveryInflight: Promise<void> | null = null;

function refreshAnthropicCatalogAfterClaim(): Promise<void> {
  if (anthropicClaimDiscoveryInflight) return anthropicClaimDiscoveryInflight;

  const flight = (async () => {
    // 启动期的磁盘清单加载可能因尚未绑定而早退,认领后补一次;失败保留已有目录,
    // 不把连接态读取整条打穿。成员只来自 SDK 清单:有缓存时后台刷新即可;没有缓存时
    // 要等主动读取完成,否则 waitForDiscovery 的调用方(Orca 路由、定时任务解析)会拿到
    // 空目录。读取失败同样不打穿连接态读取。
    await loadAnthropicModelsFromDiskCache().catch(() => undefined);
    if (hasAnthropicDiscoveredModels()) requestAnthropicModelProbe();
    else await refreshAnthropicModelsFromProbe().catch(() => false);
  })();
  anthropicClaimDiscoveryInflight = flight;
  const clear = () => {
    if (anthropicClaimDiscoveryInflight === flight) {
      anthropicClaimDiscoveryInflight = null;
    }
  };
  void flight.then(clear, clear);
  return flight;
}

let nativeProviderClaimListener: (() => void) | null = null;

/**
 * 注册「绑定自愈成功」的收口（desktop host 装配时接 PROVIDER_CHANGED 广播；传 null 解绑）。
 * 监听器不可抛——广播失败不该反过来把这次认领算作失败。
 */
export function setNativeProviderClaimListener(listener: (() => void) | null): void {
  nativeProviderClaimListener = listener;
}

function notifyNativeProviderClaimed(): void {
  try {
    nativeProviderClaimListener?.();
  } catch (err) {
    log.warn('native provider claim broadcast failed', { error: String(err) });
  }
}

let singleton: ProviderService | null = null;

/**
 * User-selectable desktop catalog. Account-free local sessions do not receive
 * the Cindy AI provider or any models whose only source is Cindy AI; every
 * Cindy account session keeps the full active catalog.
 */
export function getDesktopSelectableCatalog(): Catalog {
  return filterLegacyGptContextProfiles(projectSubscriptionPoolCatalog(getDesktopSelectableBaseCatalog()));
}

function getDesktopSelectableBaseCatalog(): Catalog {
  return filterProviderCatalogForAccount(getActiveCatalog(), {
    canUseCindyGateway: getAppCapabilities().canUseCindyGateway,
  });
}

/**
 * Publish the providers Cindy created for this owner's subscription accounts into the catalog
 * (subscription-account-pools.md 合并与拿出由用户决定). Hidden ones (merged away, no accounts left)
 * stay in the catalog so old tasks keep resolving; the provider view marks them as merged.
 */
export function publishSubscriptionPoolProviders(): void {
  publishSubscriptionPoolProvidersWith({
    readCreatedSubscriptionProvidersIfReadable,
    setSubscriptionPoolProviders,
    poolMembership: (kind, providerId) => {
      const pool = readPool(kind);
      const native = pool ? providerAccounts(kind, pool.accounts, providerId) : [];
      const api = kind === 'openai' ? apiKeyPoolMembers(providerId).length : 0;
      return {
        count: native.length + api,
        identities: native.map((account) => account.lastConfirmedIdentity),
      };
    },
    log,
  });
}

/**
 * Read the built-in subscription together with created and legacy targets of its kind.
 * Their connection state comes from these reads; reading only the built-in left a created provider
 * "not connected" (missing from the model picker) until its settings page was opened.
 */
function subscriptionProvidersOfKind(kind: 'openai' | 'anthropic'): string[] {
  let created: string[] = [];
  try {
    created = Object.entries(readCreatedSubscriptionProviders())
      .filter(([, entry]) => entry.kind === kind).map(([id]) => id);
  } catch {
    // Unreadable files return an empty list; thrown reads also skip created providers this round.
  }
  const legacy = kind === 'openai' ? Object.keys(readPool(kind)?.legacyCodexAccounts ?? {}) : [];
  return [...new Set([kind, ...created, ...legacy])];
}

// Directory reads never own upstream liveness. One flight per owner/provider supplies
// local cold discovery and background revalidation alike. Runtime commits already publish
// catalog changes and reject stale owners; check again before starting each next phase.
let poolRefreshOwner = '';
const poolRefreshes = new Map<string, { flight?: Promise<void>; retryAt: number; failures: number }>();
function refreshProviderPool(providerId: string, wait: boolean): Promise<void> {
  const owner = activeOwnerScopeKey();
  if (poolRefreshOwner !== owner) {
    poolRefreshOwner = owner;
    poolRefreshes.clear();
  }
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref || !readPool(ref.kind)) return Promise.resolve();
  // Entries belong only to configured providers, rather than accumulating removed IDs.
  for (const id of poolRefreshes.keys()) if (!resolveSubscriptionPoolProvider(id)) poolRefreshes.delete(id);
  let entry = poolRefreshes.get(providerId);
  if (entry?.flight) return wait ? entry.flight : Promise.resolve();
  if (!wait && entry && Date.now() < entry.retryAt) return Promise.resolve();
  entry ??= { retryAt: 0, failures: 0 };
  poolRefreshes.set(providerId, entry);
  const slot = entry;
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner
    && poolRefreshes.get(providerId) === slot;
  const flight = Promise.resolve().then(async () => {
    if (!current()) return;
    await refreshSubscriptionPool(providerId);
    if (!current()) return;
    if (ref.kind === 'openai') await refreshSubscriptionPoolCodexModels(false, providerId);
    else await refreshSubscriptionPoolClaudeModels(false, providerId);
    if (current()) {
      slot.failures = 0;
      // Account/model readers own freshness and auth invalidation. A second success
      // TTL here would suppress discovery after a same-owner login or pool edit.
      slot.retryAt = 0;
    }
  }).catch(() => {
    if (!current()) return;
    slot.failures = Math.min(slot.failures + 1, 6);
    slot.retryAt = Date.now() + Math.min(60_000, 3_000 * 2 ** (slot.failures - 1));
    log.warn('Subscription catalog refresh unavailable', { providerId });
  }).finally(() => {
    if (slot.flight === flight) {
      slot.flight = undefined;
      if (slot.failures === 0 && poolRefreshes.get(providerId) === slot) poolRefreshes.delete(providerId);
    }
  });
  slot.flight = flight;
  return wait ? flight : Promise.resolve();
}

function refreshProviderPools(providerIds: readonly string[], options: ConnectionReadOptions): Promise<void> {
  if (options.snapshotOnly) return Promise.resolve();
  return Promise.all(providerIds.map(id => {
    const kind = resolveSubscriptionPoolProvider(id)?.kind;
    const models = kind === 'openai' ? readSubscriptionPoolCodexModels(id) : readSubscriptionPoolClaudeModels(id);
    const hasSnapshot = (hasConnectedSubscriptionPool(id) && !!models?.length)
      || lastConfirmedSubscriptionModelsAt(id) !== undefined;
    return refreshProviderPool(id, options.waitForDiscovery === true || (options.allowSideEffects && !hasSnapshot));
  })).then(() => undefined);
}

// Reference prices shown beside models follow the same account-aware membership as the lists.
setReferencePricingDisplayProviders(() => getDesktopProviderModelAccessCatalog().providers);

// A connection merged into an account pool follows the pool's 「允许被远程调用」 (it has no switch on screen).
setMergedProviderPoolResolver((providerId) => {
  const merged = readMergedProviderAccount(providerId);
  const ref = merged ? resolveSubscriptionPoolProvider(providerId) : null;
  return ref && merged ? accountProviderId(ref.kind, merged) : undefined;
});

/** 进程内单例：注入 active-catalog（同步读）+ 实时连接状态读取器。 */
export function getDesktopProviderService(options: { allowSideEffects?: boolean } = {}): ProviderService {
  setGuestProviderModelCatalogReader(getDesktopProviderModelAccessCatalog);
  const authState = getAuthState();
  const ownerId = getActiveAppSession().dataOwnerId;
  if (
    options.allowSideEffects !== false &&
    authState.mode === 'cloud' &&
    ownerId &&
    authState.user?.id === ownerId &&
    hasLegacyOwnerNamespaceClaim(ownerId)
  ) {
    migrateLegacyNativeProviderAuthBindings(ownerId, {
      anthropic: hasClaudeNativeLoginUnbound(),
      openai: desktopCodexAuthAdapter.hasCodexOAuthLoginUnbound(),
      // 这是升级迁移，不是 CLI 自动发现：旧 xAI blob 只可能由 Cindy OAuth 写入，
      // nativeProviderAuthBinding 会把它记为 explicit-provider-oauth。
      xai: getProviderSecretStore().has('xai'),
    });
  }
  if (singleton) return singleton;
  singleton = createProviderService({
    getModelContextLimits: readModelContextLimits,
    projectProvider: provider => {
      const xaiIdentity = provider.connected && (provider.id === 'xai' || provider.auth?.native === 'xai')
        ? (provider.subscriptionAccount?.identity
          ?? (provider.id === 'xai' ? (hasGrokOAuthLogin() ? grokAccountIdentity('xai') : undefined) : subscriptionAccountState(provider.id).identity))
        : undefined;
      const xaiKey = xaiIdentity ? xaiAccountKey(xaiIdentity) : undefined;
      const accountKeys = subscriptionProviderAccountKeys(provider.id)
        ?? (provider.connected && provider.openAiAccount?.accountKey ? [provider.openAiAccount.accountKey] : undefined)
        ?? (xaiKey ? [xaiKey] : undefined);
      const projected = { ...projectSubscriptionFastPolicy(provider),
        ...(accountKeys ? { subscriptionAccountKeys: accountKeys } : {}) };
      // Only a provider whose own account belongs to another provider (and that has no accounts
      // left) is hidden behind it: a merged legacy connection or a merged created provider.
      const mergedAccount = readMergedProviderAccount(provider.id);
      if (mergedAccount) {
        const ref = resolveSubscriptionPoolProvider(provider.id);
        return { ...projected, subscriptionPoolAlias: true,
          ...(ref ? { subscriptionPoolTarget: accountProviderId(ref.kind, mergedAccount) } : {}) };
      }
      // Clients manage this provider's accounts through the account pool (2026-11-13).
      // A Key split out of a pool retains its historical member identity, but not the group UI.
      const pool = resolveSubscriptionPoolProvider(provider.id);
      if (pool && readPool(pool.kind) && (!pool.apiKey || !isStandaloneApiKeyPoolConnection(provider.id))) {
        const storedPool = readPool(pool.kind)!;
        const native = providerAccounts(pool.kind, storedPool.accounts, provider.id);
        const apiCount = pool.kind === 'openai' ? apiKeyPoolMembers(provider.id).length : 0;
        const multiAccount = native.length + apiCount >= 2;
        const withPool = { ...projected, subscriptionAccountPool: pool.kind };
        if (multiAccount && !withPool.customName) {
          const cleaned = subscriptionProviderContainerName(
            withPool,
            native.map((account) => account.lastConfirmedIdentity),
          );
          if (cleaned && cleaned !== withPool.name) return { ...withPool, name: cleaned };
        }
        return withPool;
      }
      return projected;
    },
    getProviderConnectionIcons: readProviderConnectionIcons,
    getOrganizationProviderLogoKind: (provider) => {
      const state = getAuthState();
      return organizationProviderLogoKind(provider, state.mode === 'cloud' ? state.user : null);
    },
    getProviderPresentation: (providerId) => {
      const presentation = readProviderPresentation(providerId);
      if (providerId !== 'xd') return presentation;
      // Read on every snapshot, including remote reads; never capture the first login.
      return {
        ...presentation,
        name: getCindyAiProviderName(),
        logoKind: getCindyAiProviderLogoKind(),
      };
    },
    getCatalog: getDesktopSelectableBaseCatalog,
    refreshPickerPools: (providers, options) => refreshProviderPools(providers.map(provider => provider.id), options),
    projectCatalog: (catalog, routingCatalog, include, includeLastConfirmed) => {
      const projected = projectSubscriptionPoolCatalog(catalog, routingCatalog, include, includeLastConfirmed);
      return routingCatalog ? projected : filterLegacyGptContextProfiles(projected);
    },
    connection: {
      xd: () => getAppCapabilities().canUseCindyGateway && readClaudeApiKey() != null,
      // Claude/Codex 是原生 Harness，可继承本机 CLI 凭证；xAI 是下游 provider，
      // 只能读取已经由 Cindy OAuth 明确绑定的 token，禁止在连接态读取时自动认领。
      anthropic: async ({ allowSideEffects, waitForDiscovery, snapshotOnly, includeBoundAccounts, pickerPoolsReady }) => {
        if (readPool('anthropic')) {
          if (!snapshotOnly && !pickerPoolsReady) {
            await refreshProviderPools(subscriptionProvidersOfKind('anthropic'), { allowSideEffects, waitForDiscovery });
          }
          return hasConnectedSubscriptionPool('anthropic', { includeBoundAccounts });
        }
        if (snapshotOnly) return hasClaudeNativeLogin();
        // 自愈会写绑定文件、读凭证作用域缓存并发起带凭证的上游请求。listProviders 这条通道
        // 同时服务 device-link 与可能不受信的渲染上下文,所以副作用只在本机主页面发起时
        // 才放行,其余降级为纯读(PR #548 review)。
        // 明确断开过:不认领、也不必读 CLI。
        if (!isNativeProviderAuthBound('anthropic') && isNativeProviderAuthRevoked('anthropic')) return false;
        // 列表类读取不等 CLI 进程:用缓存(过期则后台重读,变化经登录态监听广播)。
        // 需要结论的读取(waitForDiscovery,如刚登录后的目录补拉)才等待。
        await readClaudeCliLoginStatus({ maxAgeMs: 30_000,
          staleWhileRevalidate: !waitForDiscovery && (!allowSideEffects || peekClaudeCliLoginStatus() !== null) });
        if (!allowSideEffects) return hasClaudeNativeLogin();
        await claimNativeProviderAuthOnRead(
          'anthropic',
          hasClaudeNativeLoginUnbound,
          () => {
            // 启动期的 loadAnthropicModelsFromDiskCache 因当时未绑定而早退了:认领成功时
            // 把上次成功的清单摆出来并主动读一次最新清单(PR #548 review)。
            return refreshAnthropicCatalogAfterClaim();
          },
          waitForDiscovery === true,
        );
        // 认领者写完绑定后、目录补拉完成前，并发读取会走「已经绑定」分支。它们也必须
        // 等同一趟补拉，才能让随后求值的 lazy catalog 与连接态属于同一个新快照。
        if (waitForDiscovery === true && anthropicClaimDiscoveryInflight) {
          await anthropicClaimDiscoveryInflight;
        }
        return hasClaudeNativeLogin();
      },
      // openai 的自愈挂在 adapter 的 reconcile 收口里(#294 既有形态),这里同样要受开关约束:
      // hasCodexOAuthLogin() 经 getAccessToken 触发 reconcileWithSystemCodex,它会把本机 CLI
      // 凭证硬链进 codex-home 并为首个 owner 补写绑定 —— 判据不是「有没有发上游请求」,而是
      // 「不受信 sender 能不能引发特权状态变更」,建硬链和写绑定都在其内(PR #548 review)。
      openai: async ({ allowSideEffects, waitForDiscovery, snapshotOnly, includeBoundAccounts, pickerPoolsReady }) => {
        if (readPool('openai')) {
          if (!snapshotOnly && !pickerPoolsReady) {
            // Created providers of the kind are read with it (their connection state comes from it).
            await refreshProviderPools(subscriptionProvidersOfKind('openai'), { allowSideEffects, waitForDiscovery });
          }
          return hasConnectedSubscriptionPool('openai', { includeBoundAccounts });
        }
        return allowSideEffects ? desktopCodexAuthAdapter.hasCodexOAuthLogin() : desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly();
      },
      // xAI is a downstream provider, not a native Harness. Its connection state
      // only reflects a Cindy OAuth binding (or the explicit legacy migration above);
      // reading the provider list must never auto-claim an arbitrary local token.
      xai: () => hasGrokOAuthLogin(),
    },
    // 通用 OAuth 供应商（目录 auth.oauth 描述符驱动）：连接态 = 本机凭证 blob 是否存在。
    genericOAuthConnected: (providerId) => hasGenericOAuthLogin(storedCustomProviderId(providerId)),
    codexAccountConnected: (providerId, options) => resolveSubscriptionPoolProvider(providerId)
      ? hasConnectedSubscriptionPool(providerId, options) : codexAccountState(providerId).authenticated,
    subscriptionPoolConnected: hasConnectedSubscriptionPool,
    subscriptionAccountConnected: (providerId) => subscriptionAccountState(providerId).authenticated,
    subscriptionModelsConfirmedAt: lastConfirmedSubscriptionModelsAt,
    subscriptionReadUnavailable: (providerId) => !!resolveSubscriptionPoolProvider(providerId)
      && hasUnavailableSubscriptionPoolAccount(providerId),
    subscriptionReadUnreachable: (providerId) => !!resolveSubscriptionPoolProvider(providerId)
      && isSubscriptionPoolReadUnreachable(providerId),
    subscriptionAccountInfo: async (providerId) => {
      if (providerId === 'anthropic') {
        const login = hasClaudeNativeLogin() ? peekClaudeCliLoginStatus() : null;
        const source = getNativeProviderAuthSource('anthropic');
        return {
          source: source === 'native-harness-inherited' ? 'local'
            : source === 'explicit-provider-oauth' ? 'oauth' : 'unknown',
          identity: login?.email,
        };
      }
      if (providerId === 'xai') {
        return {
          source: 'oauth',
          identity: hasGrokOAuthLogin() ? grokAccountIdentity('xai') : undefined,
        };
      }
      return { source: 'oauth', identity: subscriptionAccountState(providerId).identity };
    },
    openAiAccountInfo: async (providerId) => {
      const state = providerId === 'openai' ? await desktopCodexAuthAdapter.readAccountPresentationState() : codexAccountState(providerId);
      let accountKey: string | undefined;
      // Native logins can predate account pools. Read their existing authorized profile;
      // do not create a pool or adopt a CLI login just to simplify its display.
      if (state.authenticated && state.identity && (!readPool('openai') || !resolveSubscriptionPoolProvider(providerId))) {
        try {
          const native = await readNativeCodexTokens(providerId === 'openai' ? getCodexHome() : codexAccountHome(providerId));
          if (native.canDispatch()) accountKey = codexAccountDisplayKey(state.identity, native.chatgptAccountId);
        } catch { /* Unknown workspace identity keeps the sources separate. */ }
      }
      return {
        source: providerId !== 'openai' ? 'oauth' : state.credentialScope === 'system-shared'
          ? 'local' : state.credentialScope === 'instance-isolated' ? 'oauth' : 'unknown',
        ...(state.identity ? { identity: state.identity } : {}),
        ...(accountKey ? { accountKey } : {}),
        reconnectRequired: !state.authenticated && !!state.errorReason,
      };
    },
    // 内置 API-key 供应商(如 gemini 图像来源):连接态 = key 已存(providerSecretStore)。
    builtinApiKeyConnected: (providerId) =>
      providerId === 'gemini' ? Boolean(getProviderSecretStore().get('gemini')?.trim()) : false,
    customApiKeyConnected: (provider) =>
      hasCustomProviderCredential(provider, readCustomProviderKey),
    getAvailableMediaModels: () => [
      // Settings must keep hidden models ready so their switch can turn them back on.
      ...[...listEvaluationModels('decisions', { includeHidden: true }), ...listEvaluationModels('rerank', { includeHidden: true })].map(model => ({ providerId: model.provider_id, id: model.id })),
      ...listReadyProviderMediaModels(),
      // Keep hidden, admitted TTS routes manageable. This is the same catalog/key
      // policy as companion voice; list visibility never grants execution access.
      ...speechModels({
        catalog: getActiveCatalog(),
        gatewayAllowed: getAppCapabilities().canUseCindyGateway,
        disabled: (providerId, modelId) => {
          const access = readModelDisableOverrides();
          return isProviderDisabled(access, providerId) || isModelDisabled(access, providerId, modelId);
        },
        readKey: readCustomProviderKey,
        gatewayConnection: () => ({
          baseUrl: effectiveXdGatewayBaseUrl(),
          apiKey: getProviderSecretStore().get('xd') ?? '',
        }),
      }).map((model) => ({ providerId: model.providerId ?? 'xd', id: model.id })),
      ...(getAppCapabilities().canUseCindyGateway && readClaudeApiKey() != null
        ? filterEnabledGatewayMediaModels(
            getXdGatewayModels(),
            undefined,
            readModelDisableOverrides(),
          )
            .filter((model) =>
              (['image.generate', 'image.edit', 'video.generate', 'video.image_to_video'] as const).some(
                (capability) =>
                  isMediaModelExecutable(
                    model.id,
                    capability,
                  ),
              ),
            )
            .map((model) => ({ providerId: 'xd', id: model.id }))
        : []),
    ],
    // 「模型 / 供应商停用」override:main 侧持久化真源,烘焙进 ProviderView 后
    // renderer / IM / Orca / device-link 全部消费同一份准入事实。
    getModelAccess: readModelDisableOverrides,
    hasModelAliasOverride: (providerId, agent, modelId) =>
      isModelContextLimitCustomized(agent, providerId, modelId) ||
      readModelPriceOverrideView({ providerId, agent, modelId }, getActiveCatalog().modelRegistry).override !== null,
  });
  return singleton;
}

export const __testing = {
  catalogLkgEnvelope,
  catalogLkgPath,
  catalogLkgTemporaryPath,
  readCatalogLkg,
  replaceCatalogLkgFile,
  readXaiProviderOAuthToken,
  selectCatalogLkgSnapshot,
  serializeCatalogLkgWrite,
  writeCatalogLkg,
  /** Return to the state of a fresh app start, so the next ensureActiveCatalogLoaded runs the startup load again. */
  resetStartupCatalogLoad: (): void => {
    activeLoaded = false;
    activeInflight = null;
  },
};
