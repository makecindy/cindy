import fs from 'node:fs';
import { readDesktopProviders } from '../readDesktopProviders.js';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type Catalog } from '@cindy/model-providers';

const h = vi.hoisted(() => ({
  userDataDir: '',
  dataOwnerId: 'owner-a' as string | null,
  generation: 1,
  legacyCloudOwner: false,
  catalog: null as Catalog | null,
  claudeCredentialPresent: true,
  grokCredentialPresent: true,
  refreshXaiModels: vi.fn(async () => true),
  loadXaiDiskCache: vi.fn(async () => false),
  refreshXaiMediaModels: vi.fn(async () => true),
  loadAnthropicDiskCache: vi.fn(async () => {}),
  requestAnthropicModelProbe: vi.fn(),
  hasAnthropicModels: true,
  refreshAnthropicModelsFromProbe: vi.fn(async () => true),
  codexLoginWithSideEffects: vi.fn(async () => false),
  codexLoginReadOnly: vi.fn(() => false),
  readClaudeStatus: vi.fn(),
  readNativeLogin: vi.fn(),
  codexIdentity: undefined as string | undefined,
  codexWorkspace: 'workspace-a',
  piBinaryPath: undefined as string | undefined,
  piUltraAuthFile: undefined as string | undefined,
  piUltraCachedByBinary: new Map<string, Array<{
    id: string;
    name: string;
    reasoning: boolean;
    thinkingLevelMap?: Record<string, string | null>;
    input: Array<'text' | 'image'>;
    contextWindow: number;
    maxTokens: number;
  }>>(),
  readPiGoogleAiUltraModels: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir },
  net: { request: vi.fn() },
}));

vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  getActiveAppSession: () => ({
    mode: h.dataOwnerId ? ('local' as const) : ('signed-out' as const),
    dataOwnerId: h.dataOwnerId,
    generation: h.generation,
  }),
  activeOwnerScopeKey: () => `local:${h.dataOwnerId ?? 'none'}:${h.generation}`,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...segments: string[]) => path.join(h.userDataDir, ...segments),
  dataOwnerStorageKey: (ownerId: string) => ownerId,
}));
vi.mock('../../userDataPath.js', () => ({
  userDataPath: (...segments: string[]) => path.join(h.userDataDir, ...segments),
}));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => h.dataOwnerId,
  isOwnerBoundaryPending: () => false,
  ownerGeneration: () => h.generation,
  ownerScopedPath: (...segments: string[]) => path.join(h.userDataDir, ...segments),
  hasCommittedOwner: () => Boolean(h.dataOwnerId),
}));

vi.mock('../claude-native-auth.js', () => ({
  hasClaudeNativeLoginUnbound: () => h.claudeCredentialPresent,
  hasClaudeNativeLogin: () => h.claudeCredentialPresent && isBoundToCurrentOwner('anthropic'),
}));
vi.mock('../claude-native-connection.js', () => ({
  readClaudeNativeLogin: async () => {
    h.readNativeLogin();
    return h.claudeCredentialPresent && isBoundToCurrentOwner('anthropic')
      ? { loggedIn: true, email: 'claude@example.test' }
      : null;
  },
}));
vi.mock('../claude-native-cli.desktop.js', () => ({
  readClaudeCliLoginStatus: async () => {
    h.readClaudeStatus();
    return { loggedIn: h.claudeCredentialPresent };
  },
}));
vi.mock('../claude-native-cli-status.js', () => ({
  peekClaudeCliLoginStatus: () => ({ loggedIn: h.claudeCredentialPresent, email: 'claude@example.test' }),
}));
vi.mock('../grok-oauth-login.desktop.js', () => ({
  grokAccountIdentity: () => 'grok@example.test',
  hasGrokOAuthLoginUnbound: () => h.grokCredentialPresent,
  hasGrokOAuthLogin: () => h.grokCredentialPresent && isBoundToCurrentOwner('xai'),
  getGrokAccessToken: () => null,
  peekGrokAccessToken: () => null,
  resetGrokOAuthMemoryCache: () => {},
}));

vi.mock('../model-discovery/anthropic.js', () => ({
  loadAnthropicModelsFromDiskCache: h.loadAnthropicDiskCache,
  requestAnthropicModelProbe: h.requestAnthropicModelProbe,
  hasAnthropicDiscoveredModels: () => h.hasAnthropicModels,
  refreshAnthropicModelsFromProbe: h.refreshAnthropicModelsFromProbe,
}));
vi.mock('../model-discovery/xai.js', () => ({
  clearXaiDiscoveredModels: vi.fn(),
  loadXaiModelsFromDiskCache: h.loadXaiDiskCache,
  refreshXaiModelsFromHttp: h.refreshXaiModels,
}));
vi.mock('../model-discovery/xai-media.js', () => ({
  refreshXaiMediaModels: h.refreshXaiMediaModels,
  clearXaiMediaModels: vi.fn(),
}));

vi.mock('../active-catalog.js', async () => {
  const actual =
    await vi.importActual<typeof import('../active-catalog.js')>('../active-catalog.js');
  return {
    ...actual,
    getActiveCatalog: () => h.catalog ?? actual.getActiveCatalog(),
  };
});

vi.mock('../auth-adapters.js', () => ({
  readClaudeApiKey: () => null,
  desktopCodexAuthAdapter: {
    hasCodexOAuthLogin: h.codexLoginWithSideEffects,
    hasCodexOAuthLoginReadOnly: h.codexLoginReadOnly,
    readAccountPresentationState: async () => ({ authenticated: h.codexLoginReadOnly(), identity: h.codexIdentity }),
    hasCodexOAuthLoginUnbound: () => false,
  },
}));

vi.mock('../../subscription-accounts/nativeCli.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../subscription-accounts/nativeCli.js')>(),
  readNativeCodexTokens: async () => ({ chatgptAccountId: h.codexWorkspace, canDispatch: () => true }),
}));

vi.mock('../../authManager.js', () => ({
  getAuthState: () => h.legacyCloudOwner
    ? { mode: 'cloud', user: { id: h.dataOwnerId } }
    : { mode: 'local', user: null },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: false }),
}));
vi.mock('../../ownerNamespaceMigration.js', () => ({
  hasLegacyOwnerNamespaceClaim: () => h.legacyCloudOwner,
}));
vi.mock('../../manifestService.js', () => ({
  isDev: () => true,
  getBaseUrl: () => 'https://example.invalid',
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getBuildClientEndpoint: () => 'https://example.invalid',
  getClientEndpoint: () => 'https://example.invalid',
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  genericOAuthSecretIo: {},
  setProviderSecretsClearedListener: () => {},
  addProviderSecretsClearedListener: () => {},
  readCustomProviderKey: () => null,
  getProviderSecretStore: () => ({ get: () => null, has: () => h.grokCredentialPresent }),
}));

vi.mock('../../agent-binaries/index.js', () => ({
  getReadyBinaryPath: (kind: string) => (kind === 'pi' ? h.piBinaryPath : undefined),
}));
vi.mock('../pi-google-ai-ultra.desktop.js', () => ({
  piGoogleAiUltraAuthFile: () => h.piUltraAuthFile,
}));
vi.mock('../piNativeProvidersCore.js', () => ({
  getCachedPiGoogleAiUltraModels: (binaryPath?: string | null) =>
    binaryPath ? h.piUltraCachedByBinary.get(binaryPath) : undefined,
  readPiGoogleAiUltraModels: (binaryPath: string) => h.readPiGoogleAiUltraModels(binaryPath),
}));

import {
  getDesktopProviderService,
  getDesktopSelectableCatalog,
  refreshPiGoogleAiUltraModels,
  setNativeProviderClaimListener,
} from '../createDesktopProviderService.js';
import {
  bindNativeProviderAuth,
  getNativeProviderAuthSource,
  isNativeProviderAuthBound,
} from '../nativeProviderAuthBinding.js';

function isBoundToCurrentOwner(provider: 'anthropic' | 'xai'): boolean {
  return isNativeProviderAuthBound(provider);
}

async function listProviders(allowSideEffects = true, waitForDiscovery = false) {
  return getDesktopProviderService({ allowSideEffects }).listProviders({ allowSideEffects, waitForDiscovery });
}

async function connectedMap(allowSideEffects = true): Promise<Record<string, boolean>> {
  const providers = await listProviders(allowSideEffects);
  return Object.fromEntries(providers.map((p) => [p.id, p.connected]));
}

beforeEach(() => {
  h.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-native-conn-claim-'));
  h.dataOwnerId = 'owner-a';
  h.generation = 1;
  h.legacyCloudOwner = false;
  h.catalog = BUNDLED_CATALOG;
  h.claudeCredentialPresent = true;
  h.grokCredentialPresent = true;
  h.refreshXaiModels.mockClear();
  h.loadXaiDiskCache.mockClear();
  h.refreshXaiMediaModels.mockClear();
  h.loadAnthropicDiskCache.mockClear();
  h.requestAnthropicModelProbe.mockClear();
  h.hasAnthropicModels = true;
  h.refreshAnthropicModelsFromProbe.mockClear();
  h.codexLoginWithSideEffects.mockClear();
  h.codexLoginReadOnly.mockReset().mockReturnValue(false);
  h.codexIdentity = undefined;
  h.codexWorkspace = 'workspace-a';
  h.readClaudeStatus.mockClear();
  h.readNativeLogin.mockClear();
});

afterEach(() => {
  fs.rmSync(h.userDataDir, { recursive: true, force: true });
});

describe('native provider connection claim on read', () => {
  it('projects verified workspace identity for a native login without creating an account pool', async () => {
    h.codexLoginReadOnly.mockReturnValue(true);
    h.codexIdentity = 'same@example.test';
    const first = (await listProviders(false)).find(provider => provider.id === 'openai')!;
    expect(first.subscriptionAccountKeys).toHaveLength(1);
    expect(first.subscriptionAccountPool).toBeUndefined();
    h.codexWorkspace = 'workspace-b';
    const second = (await listProviders(false)).find(provider => provider.id === 'openai')!;
    expect(second.subscriptionAccountKeys).not.toEqual(first.subscriptionAccountKeys);
    expect(second.subscriptionAccountKeys?.[0]).not.toContain('workspace');
  });

  it('snapshot reads never probe CLI or account identity, while normal reads still refresh', async () => {
    const service = getDesktopProviderService({ allowSideEffects: false });
    for (const present of [false, true]) {
      h.claudeCredentialPresent = present;
      bindNativeProviderAuth('anthropic', { sharedSystem: true });
      const views = await service.listProviders({ allowSideEffects: false, snapshotOnly: true });
      expect(views.find(p => p.id === 'anthropic')?.connected).toBe(present);
      expect(views.find(p => p.id === 'anthropic')?.subscriptionAccount).toBeUndefined();
    }
    expect(h.readClaudeStatus).not.toHaveBeenCalled();
    expect(h.readNativeLogin).not.toHaveBeenCalled();
    expect(h.codexLoginWithSideEffects).not.toHaveBeenCalled();
    await service.listProviders({ allowSideEffects: false });
    expect(h.readClaudeStatus).toHaveBeenCalledTimes(1);
    expect(h.readNativeLogin).not.toHaveBeenCalled();
  });
  it.each(['implicit provider', 'default chain'])('reads the %s without claiming a legacy CLI login', async (pathway) => {
    h.legacyCloudOwner = true;
    const providers = await readDesktopProviders(pathway === 'implicit provider' ? BUNDLED_CATALOG : undefined);
    expect(providers.some(provider => provider.id === 'anthropic')).toBe(true);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(isNativeProviderAuthBound('xai')).toBe(false);
    expect(fs.existsSync(path.join(h.userDataDir, 'native-provider-auth.json'))).toBe(false);
    getDesktopProviderService();
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(isNativeProviderAuthBound('xai')).toBe(true);
  });

  it('read-only service acquisition skips legacy migration even for eligible cloud owners', async () => {
    h.legacyCloudOwner = true;
    await listProviders(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(isNativeProviderAuthBound('xai')).toBe(false);
    expect(fs.existsSync(path.join(h.userDataDir, 'native-provider-auth.json'))).toBe(false);
    getDesktopProviderService();
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(isNativeProviderAuthBound('xai')).toBe(true);
  });

  it('projects only bound native account identities without exposing credentials', async () => {
    const before = await listProviders(false);
    for (const id of ['anthropic', 'xai']) {
      expect(before.find((p) => p.id === id)?.subscriptionAccount?.identity).toBeUndefined();
    }
    bindNativeProviderAuth('anthropic', { sharedSystem: true });
    bindNativeProviderAuth('xai');
    const after = await listProviders(false);
    expect(after.find((p) => p.id === 'anthropic')?.subscriptionAccount).toEqual({
      source: 'local', identity: 'claude@example.test',
    });
    expect(after.find((p) => p.id === 'xai')?.subscriptionAccount).toEqual({
      source: 'oauth', identity: 'grok@example.test',
    });
    expect(after.find((p) => p.id === 'xai')?.subscriptionAccountKeys).toEqual(['xai:grok@example.test']);
    const snap = await getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true });
    expect(snap.find((p) => p.id === 'xai')?.subscriptionAccountKeys).toEqual(['xai:grok@example.test']);
    h.dataOwnerId = 'owner-b';
    h.generation += 1;
    const switched = await listProviders(false);
    for (const id of ['anthropic', 'xai']) {
      expect(switched.find((p) => p.id === id)?.subscriptionAccount?.identity).toBeUndefined();
    }
    expect(switched.find((p) => p.id === 'xai')?.subscriptionAccountKeys).toBeUndefined();
  });
  it('认领本机 anthropic 登录并补载一次磁盘清单(修「已连接 + 零模型」)', async () => {
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);

    expect((await connectedMap()).anthropic).toBe(true);
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(getNativeProviderAuthSource('anthropic')).toBe('native-harness-inherited');
    await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.requestAnthropicModelProbe).toHaveBeenCalledTimes(1));

    await connectedMap();
    expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1);
    expect(h.requestAnthropicModelProbe).toHaveBeenCalledTimes(1);
  });

  it('首次认领要等磁盘清单补载完成后再返回本次 provider 快照', async () => {
    const anthropic = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'anthropic')!;
    const modelSeed = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xd')!.models[
      'claude-code'
    ]![0]!;
    const cachedModel = { ...modelSeed, id: 'claude-cached', name: 'Claude Cached' };
    const cachedCatalog: Catalog = {
      ...BUNDLED_CATALOG,
      providers: BUNDLED_CATALOG.providers.map((provider) =>
        provider.id === anthropic.id
          ? { ...provider, models: { ...provider.models, 'claude-code': [cachedModel] } }
          : provider,
      ),
    };
    let releaseCache!: () => void;
    h.loadAnthropicDiskCache.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCache = () => {
            h.catalog = cachedCatalog;
            resolve();
          };
        }),
    );

    let settled = false;
    const providersPromise = listProviders(true, true).then((providers) => {
      settled = true;
      return providers;
    });

    await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));
    const settledBeforeCache = settled;
    releaseCache();

    const providers = await providersPromise;
    expect(settledBeforeCache).toBe(false);
    expect(providers.find((provider) => provider.id === 'anthropic')?.connected).toBe(true);
    expect(
      providers.find((provider) => provider.id === 'anthropic')?.models['claude-code'],
    ).toEqual([cachedModel]);
  });

  it('首次认领且没有缓存时,waitForDiscovery 要等主动读取清单完成再返回', async () => {
    h.hasAnthropicModels = false;
    const anthropic = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'anthropic')!;
    const modelSeed = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xd')!.models[
      'claude-code'
    ]![0]!;
    const probedModel = { ...modelSeed, id: 'claude-probed', name: 'Claude Probed' };
    let releaseProbe!: () => void;
    h.refreshAnthropicModelsFromProbe.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseProbe = () => {
            h.catalog = {
              ...BUNDLED_CATALOG,
              providers: BUNDLED_CATALOG.providers.map((provider) =>
                provider.id === anthropic.id
                  ? { ...provider, models: { ...provider.models, 'claude-code': [probedModel] } }
                  : provider,
              ),
            };
            resolve(true);
          };
        }),
    );

    let settled = false;
    const providersPromise = listProviders(true, true).then((providers) => {
      settled = true;
      return providers;
    });

    await vi.waitFor(() => expect(h.refreshAnthropicModelsFromProbe).toHaveBeenCalledTimes(1));
    const settledBeforeProbe = settled;
    releaseProbe();

    const providers = await providersPromise;
    expect(settledBeforeProbe).toBe(false);
    expect(h.requestAnthropicModelProbe).not.toHaveBeenCalled();
    expect(
      providers.find((provider) => provider.id === 'anthropic')?.models['claude-code'],
    ).toEqual([probedModel]);
  });

  it('普通可信 provider read 不等待首次磁盘清单补载，先返回 connected', async () => {
    let releaseCache!: () => void;
    h.loadAnthropicDiskCache.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCache = resolve;
        }),
    );

    const providers = await listProviders();
    expect(providers.find((provider) => provider.id === 'anthropic')?.connected).toBe(true);
    await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));

    releaseCache();
    await listProviders(true, true);
  });

  it('fresh routing read 在磁盘清单补载失败时仍返回 connected 状态', async () => {
    h.loadAnthropicDiskCache.mockRejectedValueOnce(new Error('disk unreadable'));

    const providers = await listProviders(true, true);
    expect(providers.find((provider) => provider.id === 'anthropic')?.connected).toBe(true);
  });

  it('并发读取要共等首次认领的同一趟清单补载', async () => {
    let releaseCache!: () => void;
    h.loadAnthropicDiskCache.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCache = resolve;
        }),
    );

    const first = listProviders(true, true);
    await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);

    let secondSettled = false;
    const second = listProviders(true, true).then((providers) => {
      secondSettled = true;
      return providers;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    releaseCache();
    const [firstProviders, secondProviders] = await Promise.all([first, second]);
    expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1);
    expect(firstProviders.find((provider) => provider.id === 'anthropic')?.connected).toBe(true);
    expect(secondProviders.find((provider) => provider.id === 'anthropic')?.connected).toBe(true);
  });

  it('不把 Cindy 存在的 xAI token 当本机 CLI 凭证自动认领', async () => {
    expect((await connectedMap()).xai).toBe(false);
    expect(isNativeProviderAuthBound('xai')).toBe(false);
    expect(h.refreshXaiModels).not.toHaveBeenCalled();
    expect(h.loadXaiDiskCache).not.toHaveBeenCalled();

    bindNativeProviderAuth('xai');
    expect((await connectedMap()).xai).toBe(true);
    expect(getNativeProviderAuthSource('xai')).toBe('explicit-provider-oauth');
    expect(h.refreshXaiModels).not.toHaveBeenCalled();
    expect(h.refreshXaiMediaModels).not.toHaveBeenCalled();
  });

  it('认领成功要广播:其它窗口与 device-link 对端只认这条推送来失效快照', async () => {
    h.grokCredentialPresent = false;
    const onClaimed = vi.fn();
    setNativeProviderClaimListener(onClaimed);
    try {
      await listProviders(true, true);
      expect(isNativeProviderAuthBound('anthropic')).toBe(true);
      expect(onClaimed).toHaveBeenCalledTimes(1);

      await connectedMap();
      expect(onClaimed).toHaveBeenCalledTimes(1);
    } finally {
      setNativeProviderClaimListener(null);
    }
  });

  it('认领等待期间 owner generation 切换时不向新 owner 广播旧 claim', async () => {
    h.grokCredentialPresent = false;
    let releaseCache!: () => void;
    h.loadAnthropicDiskCache.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCache = resolve;
        }),
    );
    const onClaimed = vi.fn();
    setNativeProviderClaimListener(onClaimed);
    try {
      const providersPromise = listProviders(true, true);
      await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));
      h.generation = 2;
      releaseCache();
      await providersPromise;
      expect(onClaimed).not.toHaveBeenCalled();
    } finally {
      setNativeProviderClaimListener(null);
    }
  });

  it('广播收口抛错不影响认领结果', async () => {
    setNativeProviderClaimListener(() => {
      throw new Error('broadcast boom');
    });
    try {
      await expect(connectedMap()).resolves.toMatchObject({ anthropic: true });
      expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    } finally {
      setNativeProviderClaimListener(null);
    }
  });

  it('不受信 sender(含 device-link 合成 event)只读,不触发认领与清单拉取', async () => {
    const connected = await connectedMap(false);
    expect(connected.anthropic).toBe(false);
    expect(connected.xai).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(h.loadAnthropicDiskCache).not.toHaveBeenCalled();

    expect((await connectedMap(true)).anthropic).toBe(true);
    await vi.waitFor(() => expect(h.loadAnthropicDiskCache).toHaveBeenCalledTimes(1));
  });

  it('openai 同样按 sender 分流:不受信只读,不触发 reconcile 的硬链与绑定写入', async () => {
    await connectedMap(false);
    expect(h.codexLoginReadOnly).toHaveBeenCalled();
    expect(h.codexLoginWithSideEffects).not.toHaveBeenCalled();

    await connectedMap(true);
    expect(h.codexLoginWithSideEffects).toHaveBeenCalled();
  });

  it('凭证不在本机时既不认领也不误报已连接', async () => {
    h.claudeCredentialPresent = false;
    h.grokCredentialPresent = false;

    const connected = await connectedMap();
    expect(connected.anthropic).toBe(false);
    expect(connected.xai).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(h.loadAnthropicDiskCache).not.toHaveBeenCalled();
  });

  it('anthropic 没有 HTTP 清单发现通道,ProviderView 不带发现失败态', async () => {
    const providers = await listProviders();
    const anthropic = providers.find((p) => p.id === 'anthropic');
    expect(anthropic?.connected).toBe(true);
    expect(anthropic?.modelDiscoveryFailure).toBeUndefined();
  });

  it('凭证已属于别的 owner 时保持 fail-closed', async () => {
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ anthropic: 'owner-b', legacyClaimOwner: 'owner-b' }),
    );

    const connected = await connectedMap();
    expect(connected.anthropic).toBe(false);
    expect(h.loadAnthropicDiskCache).not.toHaveBeenCalled();
  });

  it('durable disconnect 后即使本机 Claude 凭证仍在，也不绑定、不发现、不回灌', async () => {
    fs.writeFileSync(
      path.join(h.userDataDir, 'native-provider-auth.json'),
      JSON.stringify({ revoked: { anthropic: 'owner-a' } }),
    );

    const connected = await connectedMap();
    expect(connected.anthropic).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(h.loadAnthropicDiskCache).not.toHaveBeenCalled();
  });

  it('已预填充 Pi Ultra 缓存时首次 warm 仍对比静态基线并触发刷新通知', async () => {
    const newerModels = [
      {
        id: 'gemini-5-preview',
        name: 'Gemini 5 Preview',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 2_000_000,
        maxTokens: 131_072,
      },
    ];
    h.claudeCredentialPresent = false;
    h.grokCredentialPresent = false;
    h.piBinaryPath = '/fixture/pi/1.12.0/pi';
    h.piUltraAuthFile = '/fixture/ultra/auth.json';
    h.piUltraCachedByBinary.set(h.piBinaryPath, newerModels);
    h.readPiGoogleAiUltraModels.mockResolvedValue(newerModels);
    const onClaimed = vi.fn();
    setNativeProviderClaimListener(onClaimed);
    try {
      await getDesktopProviderService({ allowSideEffects: true }).listProviders({
        allowSideEffects: true,
        picker: { scope: 'available' },
      });
      await vi.waitFor(() => expect(onClaimed).toHaveBeenCalledTimes(1));
      const ultra = getDesktopSelectableCatalog().providers.find(p => p.id === 'google-ai-ultra');
      expect(ultra?.models.pi?.map(m => m.id)).toEqual(['gemini-5-preview']);
    } finally {
      setNativeProviderClaimListener(null);
      h.piBinaryPath = undefined;
      h.piUltraAuthFile = undefined;
      h.piUltraCachedByBinary.clear();
      h.readPiGoogleAiUltraModels.mockReset();
    }
  });

  it('refreshPiGoogleAiUltraModels 在新二进制返回新模型时返回 true，且忽略过期的二进制切换竞态', async () => {
    const binaryA = '/fixture/pi/1.13.0/pi';
    const binaryB = '/fixture/pi/1.14.0/pi';
    const modelsA = [
      {
        id: 'gemini-5-next',
        name: 'Gemini 5 Next',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    h.piBinaryPath = binaryA;
    h.readPiGoogleAiUltraModels.mockResolvedValue(modelsA);
    try {
      await expect(refreshPiGoogleAiUltraModels()).resolves.toBe(true);
      await expect(refreshPiGoogleAiUltraModels()).resolves.toBe(false);

      h.readPiGoogleAiUltraModels.mockImplementationOnce(async () => {
        h.piBinaryPath = binaryB;
        return modelsA;
      });
      await expect(refreshPiGoogleAiUltraModels()).resolves.toBe(false);
    } finally {
      h.piBinaryPath = undefined;
      h.piUltraCachedByBinary.clear();
      h.readPiGoogleAiUltraModels.mockReset();
    }
  });

  it('服务端目录声明 google-ai-ultra 显式空清单时不误报变更，且非空目录与 Pi 模型合并展示', async () => {
    const binary = '/fixture/pi/1.15.0/pi';
    const piModels = [
      {
        id: 'gemini-5-pi',
        name: 'Gemini 5 Pi',
        reasoning: true,
        thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high', minimal: null, xhigh: null, max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    const previousCatalog = h.catalog;
    h.piBinaryPath = binary;
    h.piUltraCachedByBinary.set(binary, piModels);
    h.readPiGoogleAiUltraModels.mockResolvedValue(piModels);
    try {
      h.catalog = {
        version: 'server-ultra-empty',
        providers: [
          {
            id: 'google-ai-ultra',
            name: 'Google AI Ultra (Pi)',
            source: 'builtin',
            agents: ['pi'],
            auth: { method: 'oauth' },
            routing: { pi: { upstream: 'https://generativelanguage.googleapis.com/v1beta', authStrategy: 'oauth-passthrough' } },
            models: { pi: [] },
          },
        ],
      };
      await expect(refreshPiGoogleAiUltraModels()).resolves.toBe(false);
      expect(getDesktopSelectableCatalog().providers.find(p => p.id === 'google-ai-ultra')?.models.pi).toEqual([]);

      h.catalog = {
        version: 'server-ultra-non-empty',
        providers: [
          {
            id: 'google-ai-ultra',
            name: 'Google AI Ultra (Pi)',
            source: 'builtin',
            agents: ['pi'],
            auth: { method: 'oauth' },
            routing: { pi: { upstream: 'https://generativelanguage.googleapis.com/v1beta', authStrategy: 'oauth-passthrough' } },
            models: {
              pi: [
                {
                  id: 'gemini-5-server',
                  name: 'Gemini 5 Server',
                  contextWindow: 2_000_000,
                  maxOutput: 131_072,
                  efforts: ['low', 'medium', 'high'],
                  defaultEffort: 'medium',
                  reasoning: true,
                  defaultEnabled: true,
                },
              ],
            },
          },
        ],
      };
      expect(
        getDesktopSelectableCatalog().providers.find(p => p.id === 'google-ai-ultra')?.models.pi?.map(m => m.id),
      ).toEqual(['gemini-5-pi', 'gemini-5-server']);

      const binaryC = '/fixture/pi/1.16.0/pi';
      const binaryD = '/fixture/pi/1.17.0/pi';
      const onClaimed = vi.fn();
      setNativeProviderClaimListener(onClaimed);
      h.claudeCredentialPresent = false;
      h.grokCredentialPresent = false;
      h.catalog = null;
      h.piBinaryPath = binaryC;
      h.piUltraAuthFile = '/fixture/ultra/auth.json';
      h.readPiGoogleAiUltraModels.mockImplementationOnce(async () => {
        h.piBinaryPath = binaryD;
        return piModels;
      });
      await getDesktopProviderService({ allowSideEffects: true }).listProviders({
        allowSideEffects: true,
        picker: { scope: 'available' },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(onClaimed).not.toHaveBeenCalled();
    } finally {
      setNativeProviderClaimListener(null);
      h.catalog = previousCatalog;
      h.piBinaryPath = undefined;
      h.piUltraAuthFile = undefined;
      h.piUltraCachedByBinary.clear();
      h.readPiGoogleAiUltraModels.mockReset();
    }
  });

  it('picker 首次预热完成时不把上一步生成的静态回退列表误当服务端目录', async () => {
    const binary = '/fixture/pi/1.18.0/pi';
    const olderPiModels = [
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    h.claudeCredentialPresent = false;
    h.grokCredentialPresent = false;
    h.piBinaryPath = binary;
    h.piUltraAuthFile = '/fixture/ultra/auth.json';
    h.readPiGoogleAiUltraModels.mockImplementation(async (requestedBinary: string) => {
      h.piUltraCachedByBinary.set(requestedBinary, olderPiModels);
      return olderPiModels;
    });
    try {
      const views = await getDesktopProviderService({ allowSideEffects: true }).listProviders({
        allowSideEffects: true,
        picker: { scope: 'available' },
      });
      expect(views.find(p => p.id === 'google-ai-ultra')?.models.pi?.map(m => m.id)).toEqual([
        'gemini-4-hydrogen',
        'gemini-4-neon',
      ]);
    } finally {
      h.piBinaryPath = undefined;
      h.piUltraAuthFile = undefined;
      h.piUltraCachedByBinary.clear();
      h.readPiGoogleAiUltraModels.mockReset();
    }
  });

  it('桌面端普通 listProviders（无 picker）在已登录且允许副作用时触发 Pi Ultra 预热，只读与快照不触发', async () => {
    const binary = '/fixture/pi/1.19.0/pi';
    const desktopPiModels = [
      {
        id: 'gemini-5-desktop',
        name: 'Gemini 5 Desktop',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 2_000_000,
        maxTokens: 131_072,
      },
    ];
    h.claudeCredentialPresent = false;
    h.grokCredentialPresent = false;
    h.piBinaryPath = binary;
    h.piUltraAuthFile = '/fixture/ultra/auth.json';
    h.readPiGoogleAiUltraModels.mockImplementation(async (requestedBinary: string) => {
      h.piUltraCachedByBinary.set(requestedBinary, desktopPiModels);
      return desktopPiModels;
    });
    const onClaimed = vi.fn();
    setNativeProviderClaimListener(onClaimed);
    try {
      await getDesktopProviderService({ allowSideEffects: false }).listProviders({
        allowSideEffects: false,
        snapshotOnly: true,
      });
      await getDesktopProviderService({ allowSideEffects: false }).listProviders({
        allowSideEffects: false,
      });
      expect(h.readPiGoogleAiUltraModels).not.toHaveBeenCalled();

      await getDesktopProviderService({ allowSideEffects: true }).listProviders({
        allowSideEffects: true,
      });
      await vi.waitFor(() => expect(onClaimed).toHaveBeenCalledTimes(1));
      expect(h.readPiGoogleAiUltraModels).toHaveBeenCalledWith(binary);
      expect(
        getDesktopSelectableCatalog().providers.find(p => p.id === 'google-ai-ultra')?.models.pi?.map(m => m.id),
      ).toEqual(['gemini-5-desktop']);
    } finally {
      setNativeProviderClaimListener(null);
      h.piBinaryPath = undefined;
      h.piUltraAuthFile = undefined;
      h.piUltraCachedByBinary.clear();
      h.readPiGoogleAiUltraModels.mockReset();
    }
  });
});
