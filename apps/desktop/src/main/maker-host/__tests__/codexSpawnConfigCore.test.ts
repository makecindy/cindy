import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { setActiveCatalog } from '../active-catalog.js';
import { captureCodexLocalAuthPolicy } from '../provider-route.js';
import { createCodexSpawnConfig } from '../codexSpawnConfigCore.js';
import { prepareCodexBrowserCompanion } from '../codex-browser-companion.js';
import { prepareCodexCustomContextCatalog } from '../codex-custom-context-catalog.js';
import { desktopMakerLogger } from '../logger-adapter.js';

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../subagent-model-settings-store.js', () => ({
  readSubagentModelSettings: () => ({ codexSmartSubagentRouting: false }),
}));
vi.mock('../codex-smart-subagent-routing.js', () => ({
  prepareCodexSmartSubagentConfig: vi.fn(), codexSmartSubagentRoutingSignature: vi.fn(),
  selectCodexSmartSubagentCandidates: vi.fn(),
}));
vi.mock('../codex-custom-context-catalog.js', () => ({
  prepareCodexGuestModelCatalog: async () => ({ extraArgs: [] }),
  prepareCodexCustomContextCatalog: vi.fn(),
}));
vi.mock('../model-context-limit-store.js', () => ({
  readModelContextLimit: vi.fn(), resolveModelCompactionPct: vi.fn(),
}));
vi.mock('../catalog-to-descriptors.js', () => ({ resolveModelDefaultContextWindow: vi.fn() }));
vi.mock('../codex-browser-companion.js', () => ({
  prepareCodexBrowserCompanion: vi.fn(),
  resolveCodexBrowserCompanionSpawnConfig: (value: { extraArgs: string[] } | null) => ({
    extraArgs: value?.extraArgs ?? [], codexBrowserUseAvailable: value !== null,
  }),
}));

const localMcpArgs = ['-c', 'mcp_servers.local_slow.url="http://127.0.0.1:9/mcp"'];
const browserArgs = ['-c', 'mcp_servers.node_repl.command="local-browser"'];

// The launch factory now provisions native rules in its managed runtime home.
let scratch: string;
let homedirSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-spawn-'));
  // 不读取运行者真实的 ~/.codex/config.toml（architecture-invariants.md §5）。
  homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(scratch);
});
afterEach(async () => {
  homedirSpy.mockRestore();
  await fs.rm(scratch, { recursive: true, force: true });
});
const fixtureHome = () => path.join(scratch, 'codex-home');

function fixture(
  bridge: import('../../mcp-integrations/codexHttpBridge.js').CodexHttpBridge | null = null,
  hasCodexOAuthLogin: () => Promise<boolean> = async () => true,
) {
  const buildSessionMcpConfig = vi.fn(() => ({ 'mcp_servers.local_slow.enabled': true }));
  const getCodexExtraSpawnConfig = vi.fn(async () => ({
    extraArgs: localMcpArgs, extraEnv: { LOCAL_MCP_TOKEN: 'fixture-only' },
    bridge, bridgeServerNames: ['local_slow'], buildSessionMcpConfig,
  }));
  const scopedReady = vi.fn(() => true);
  const release = vi.fn(async () => {});
  const prepare = createCodexSpawnConfig({
    binaryPath: 'unused-test-binary', getCodexHome: fixtureHome,
    getCodexExtraSpawnConfig,
    broadcastCodexRuntimeRoute: vi.fn(async () => {}),
    readClaudeApiKey: () => null, isReplacedCindyGatewayKey: () => false,
    hasCodexOAuthLogin, listProviders: async () => [],
    getDesktopSelectableCatalog: () => ({ version: 'fixture', providers: [] }),
    resolveDesktopModelContextProviderId: vi.fn(), prepareRemote: vi.fn(),
    readSubagentOAuth: async () => ({ accessToken: 'fixture-only', accountId: 'fixture', canDispatch: () => true }),
    proxy: {
      setCodexProxyAuthInjection: vi.fn(), setCodexProxyGatewayKeyReader: vi.fn(),
      setCodexSubagentOAuthReader: vi.fn(), setCodexAppliedCustomProviderRoutes: vi.fn(),
      ensureCodexCustomContextProxyReady: vi.fn(async () => {}),
      isCodexCustomContextProxyHandleReady: scopedReady,
      releaseCodexCustomContextProxy: release,
      ensureCodexControlPlaneProxyReady: vi.fn(async () => {}),
      ensureCodexProxyReady: vi.fn(async () => {}),
      isCodexControlPlaneProxyHandleReady: () => true, isCodexProxyHandleReady: () => true,
      getCodexCustomContextProxyEndpoint: () => 'http://127.0.0.1:9',
      getCodexControlPlaneProxyEndpoint: () => 'http://127.0.0.1:9',
      getCodexProxyEndpoint: () => 'http://127.0.0.1:9',
    },
  });
  return { prepare, getCodexExtraSpawnConfig, buildSessionMcpConfig, scopedReady, release };
}

const guest = {
  credentialMode: 'oauth-bearer' as const, accountHostKey: 'guest-host',
  deviceHostedGuestProviderId: 'openai', deviceHostedGuestSessionId: 'guest-session',
};

// Production entry: shared Desktop / Node Host spawn factory. The hosted adapter
// tests stub this factory and missed process-level local MCP initialization before
// the thread isolation gate. A single slow local MCP can block mcpServerStatus/list
// even though the guest will only use its controller's tunnel. Unit tier: no IO.
describe('Codex spawn MCP ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [] });
    vi.mocked(prepareCodexBrowserCompanion).mockResolvedValue({
      status: 'ready', extraArgs: browserArgs, version: 'fixture', startupTimeoutMs: 10_000,
      browserClientPath: 'unused-browser-client',
    });
  });

  it('does not provision local MCP credentials or browser processes for a shared guest', async () => {
    const f = fixture();
    const result = await f.prepare([], guest);
    expect(result.extraArgs.some(arg => arg.startsWith('mcp_servers.'))).toBe(false);
    expect(result.extraEnv).not.toHaveProperty('LOCAL_MCP_TOKEN');
    expect(result.buildSessionMcpConfig).toBeUndefined();
    expect(result.codexBrowserUseAvailable).toBe(false);
    expect(f.getCodexExtraSpawnConfig).not.toHaveBeenCalled();
    expect(prepareCodexBrowserCompanion).not.toHaveBeenCalled();
    expect(result.codexProxyActive).toBe(true);
    await result.onHostRetired?.();
    expect(f.release).toHaveBeenCalledWith('guest-host');
  });

  it('preserves the owner task MCP bridge and browser configuration', async () => {
    const f = fixture();
    const result = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(result.extraArgs).toEqual(expect.arrayContaining([...localMcpArgs, ...browserArgs]));
    expect(result.extraEnv).toHaveProperty('LOCAL_MCP_TOKEN', 'fixture-only');
    expect(result.buildSessionMcpConfig).toBe(f.buildSessionMcpConfig);
    expect(result.codexBrowserUseAvailable).toBe(true);
    // The per-host preparation must not mutate the shared bridge snapshot.
    expect(localMcpArgs).not.toContain(browserArgs[1]);
  });

  // Startup perf regression: MCP bridge prep, browser companion prep, and OAuth login check
  // are independent after input-rules preparation and must start concurrently, while keeping
  // MCP bridge failure degradation intact. Unit tier, temp fixture dir.
  it('runs MCP bridge, browser companion, and OAuth checks concurrently and tolerates MCP prep failure', async () => {
    let releaseMcp!: () => void;
    let releaseBrowser!: () => void;
    let releaseOAuth!: () => void;
    const started: string[] = [];
    const hasOAuth = vi.fn(
      () => new Promise<boolean>((resolve) => {
        started.push('oauth');
        releaseOAuth = () => resolve(true);
      }),
    );
    const f = fixture(null, hasOAuth);
    f.getCodexExtraSpawnConfig.mockImplementationOnce(
      () => new Promise((_, reject) => {
        started.push('mcp');
        releaseMcp = () => reject(new Error('bridge unavailable'));
      }),
    );
    vi.mocked(prepareCodexBrowserCompanion).mockImplementationOnce(
      () => new Promise((resolve) => {
        started.push('browser');
        releaseBrowser = () => resolve({
          status: 'ready', extraArgs: browserArgs, version: 'fixture', startupTimeoutMs: 10_000,
          browserClientPath: 'unused-browser-client',
        });
      }),
    );

    const pending = f.prepare([], {});
    await vi.waitFor(() => expect(started.sort()).toEqual(['browser', 'mcp', 'oauth']));
    releaseMcp();
    releaseBrowser();
    releaseOAuth();
    const result = await pending;

    expect(result.extraArgs).toEqual(expect.arrayContaining(browserArgs));
    expect(result.extraArgs).not.toEqual(expect.arrayContaining(localMcpArgs));
    expect(result.codexBrowserUseAvailable).toBe(true);
    expect(desktopMakerLogger.error).toHaveBeenCalledWith(
      'codex MCP bridge prep failed, continuing without lizi MCP',
      { message: 'bridge unavailable' },
    );
  });

  it('retires only the instances configured by that host on the shared bridge', async () => {
    const closeSessionInstance = vi.fn();
    const f = fixture({ closeSessionInstance } as unknown as import('../../mcp-integrations/codexHttpBridge.js').CodexHttpBridge);
    const first = await f.prepare([], { credentialMode: 'oauth-bearer' });
    const second = await f.prepare([], { credentialMode: 'oauth-bearer', accountHostKey: 'account' });
    const session = { vendorOptions: { example: true } };
    first.buildSessionMcpConfig!('one', session);
    second.buildSessionMcpConfig!('two');
    expect(f.buildSessionMcpConfig).toHaveBeenCalledWith('one', session);
    await first.onHostRetired!();
    expect(closeSessionInstance.mock.calls).toEqual([['one']]);
    await second.onHostRetired!();
    expect(closeSessionInstance.mock.calls).toEqual([['one'], ['two']]);
    expect(f.release).toHaveBeenCalledWith('account');
  });

  it('places desktop input rules in the resumed runtime home and leaves external profiles alone', async () => {
    const historyHome = path.join(scratch, 'codex-accounts', 'a'.repeat(64), 'openai-fixture');
    const f = fixture();
    await f.prepare([], { runtimeCodexHome: historyHome });
    const rules = path.join(historyHome, 'rules', 'cindy-computer-use.rules');
    expect(await fs.readFile(rules, 'utf8')).toContain('SHELL_DESKTOP_INPUT_NOT_ALLOWED');
    await expect(fs.stat(path.join(fixtureHome(), 'rules'))).rejects.toMatchObject({ code: 'ENOENT' });
    const external = path.join(scratch, '.codex');
    await f.prepare([], { codexHome: external });
    await expect(fs.stat(path.join(external, 'rules'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(rules, '# owner policy');
    await expect(f.prepare([], { runtimeCodexHome: historyHome })).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(await fs.readFile(rules, 'utf8')).toBe('# owner policy');
  });

  it('leaves an external directory behind a linked account parent untouched', async () => {
    const external = path.join(scratch, 'external');
    await fs.mkdir(external);
    await fs.symlink(external, path.join(scratch, 'codex-accounts'), 'junction');
    const historyHome = path.join(scratch, 'codex-accounts', 'a'.repeat(64), 'openai-fixture');
    await expect(fixture().prepare([], { runtimeCodexHome: historyHome })).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(await fs.readdir(external)).toEqual([]);
  });

  it('keeps Review hosts free of local MCP provisioning', async () => {
    const f = fixture();
    const result = await f.prepare([], { hostPurpose: 'review', credentialMode: 'oauth-bearer' });
    expect(result.extraArgs.some(arg => arg.startsWith('mcp_servers.'))).toBe(false);
    expect(f.getCodexExtraSpawnConfig).not.toHaveBeenCalled();
    expect(prepareCodexBrowserCompanion).not.toHaveBeenCalled();
  });

  it('still fails closed and releases the guest proxy when it is unavailable', async () => {
    const f = fixture();
    f.scopedReady.mockReturnValue(false);
    await expect(f.prepare([], guest)).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(f.release).toHaveBeenCalledOnce();
  });

  // 测试价值：依据未装 ChatGPT.app 重复 WARN 1550 次事故；此前 codexSpawnConfigCore.test.ts 只 mock ready 状态，
  // 漏测 unavailable 时的日志级别与重复准备去重；失效后果是每次会话准备都向主进程日志刷重复 WARN；
  // 生产入口 createCodexSpawnConfig；最小失败输入为连续返回 provider_not_installed 与重复 provider_untrusted；tier: unit。
  it('never warns when ChatGPT.app is not installed and deduplicates unchanged unavailable warnings until state changes', async () => {
    const f = fixture();
    vi.mocked(prepareCodexBrowserCompanion)
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'provider_not_installed',
        detail: 'companion app bundle is not installed: /Applications/ChatGPT.app',
        extraArgs: [],
      })
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'provider_not_installed',
        detail: 'companion app bundle is not installed: /Applications/ChatGPT.app',
        extraArgs: [],
      });
    await f.prepare([], { credentialMode: 'oauth-bearer' });
    await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(desktopMakerLogger.warn).not.toHaveBeenCalled();
    expect(desktopMakerLogger.debug).toHaveBeenCalledTimes(1);

    vi.mocked(prepareCodexBrowserCompanion)
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'provider_untrusted',
        detail: 'companion app bundle failed OpenAI macOS signature verification',
        extraArgs: [],
      })
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'provider_untrusted',
        detail: 'companion app bundle failed OpenAI macOS signature verification',
        extraArgs: [],
      })
      .mockResolvedValueOnce({
        status: 'ready',
        extraArgs: browserArgs,
        version: 'fixture',
        startupTimeoutMs: 10_000,
        browserClientPath: 'unused-browser-client',
      })
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'provider_untrusted',
        detail: 'companion app bundle failed OpenAI macOS signature verification',
        extraArgs: [],
      });

    await f.prepare([], { credentialMode: 'oauth-bearer' });
    await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(desktopMakerLogger.warn).toHaveBeenCalledTimes(1);

    await f.prepare([], { credentialMode: 'oauth-bearer' });
    await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(desktopMakerLogger.warn).toHaveBeenCalledTimes(2);
  });
});

// #10523 unit: the real spawn factory must wait for routing or fail before a
// fallback endpoint is frozen. Listener-only tests missed this config boundary.
type Ports = Parameters<typeof createCodexSpawnConfig>[0];
type Context = Parameters<ReturnType<typeof createCodexSpawnConfig>>[1];
const provider = buildUserProvider({ id: 'fixture-provider', name: 'Fixture', runtimes: { codex: {
  baseUrl: 'https://provider.invalid/v1', wireProtocol: 'openai-responses', supportsImageGeneration: true,
  models: [{ id: 'fixture-model', name: 'Fixture model' }, { id: 'owner-only', name: 'Owner only' }],
} } });

function routeFixture() {
  let ready = false;
  const warmup = vi.fn(async () => {});
  const endpoint = vi.fn(() => ready ? 'http://127.0.0.1:12345' : 'https://fallback.invalid/v1');
  const release = vi.fn(async () => {});
  const ports: Ports = {
    binaryPath: process.execPath, getCodexHome: fixtureHome,
    getCodexExtraSpawnConfig: vi.fn(async () => ({ extraArgs: [], extraEnv: {}, bridge: null, bridgeServerNames: [] })),
    broadcastCodexRuntimeRoute: async () => {}, readClaudeApiKey: () => 'fake-key',
    isReplacedCindyGatewayKey: () => false, hasCodexOAuthLogin: async () => false,
    listProviders: async () => [], getDesktopSelectableCatalog: () => BUNDLED_CATALOG,
    resolveDesktopModelContextProviderId: () => null,
    prepareRemote: vi.fn(async () => ({ extraArgs: ['remote'], extraEnv: {} })),
    readSubagentOAuth: async () => ({ accessToken: 'fake-token', accountId: null, canDispatch: () => false }),
    proxy: {
      setCodexProxyAuthInjection: () => {}, setCodexProxyGatewayKeyReader: () => {}, setCodexSubagentOAuthReader: () => {},
      ensureCodexProxyReady: warmup, ensureCodexControlPlaneProxyReady: warmup, ensureCodexCustomContextProxyReady: warmup,
      isCodexProxyHandleReady: () => ready, isCodexControlPlaneProxyHandleReady: () => ready,
      isCodexCustomContextProxyHandleReady: () => ready,
      getCodexProxyEndpoint: endpoint, getCodexControlPlaneProxyEndpoint: endpoint, getCodexCustomContextProxyEndpoint: endpoint,
      releaseCodexCustomContextProxy: release, setCodexAppliedCustomProviderRoutes: vi.fn(),
    },
  };
  return { prepare: createCodexSpawnConfig(ports), ports, warmup, endpoint, release, ready: () => { ready = true; } };
}

describe('Codex launch requires its local route', () => {
  beforeEach(() => {
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [provider] });
    vi.mocked(prepareCodexBrowserCompanion).mockResolvedValue({
      status: 'ready', extraArgs: [], version: 'fixture', startupTimeoutMs: 10_000,
      browserClientPath: 'unused-browser-client',
    });
  });

  it.each<Context>([
    { credentialMode: 'gateway-key' },
    { credentialMode: 'oauth-bearer' },
    { credentialMode: 'provider-oauth' },
    { credentialMode: 'gateway-key', hostPurpose: 'control-plane' },
    { credentialMode: 'gateway-key', hostPurpose: 'review' },
    { credentialMode: 'gateway-key', accountHostKey: 'account-fixture' },
    { credentialMode: 'gateway-key', localAuthPolicy: 'isolated', hostScopeKey: 'scope-fixture' },
    { credentialMode: 'gateway-key', accountHostKey: 'guest-fixture', deviceHostedGuestProviderId: provider.id, deviceHostedGuestSessionId: 'guest' },
  ])('rejects not-ready configuration as fatal: %j', async ctx => {
    const f = routeFixture();
    await expect(f.prepare([], ctx)).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(f.endpoint).not.toHaveBeenCalled();
    if (ctx.accountHostKey || ctx.localAuthPolicy === 'isolated') expect(f.release).toHaveBeenCalledOnce();
  });

  it('waits for warmup, then freezes the ready endpoint and selected custom route', async () => {
    const f = routeFixture();
    let complete!: () => void;
    f.warmup.mockImplementationOnce(() => new Promise(resolve => { complete = () => { f.ready(); resolve(); }; }));
    let settled = false;
    const pending = f.prepare([], { credentialMode: 'gateway-key' }).then(value => { settled = true; return value; });
    await vi.waitFor(() => expect(f.warmup).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(f.endpoint).not.toHaveBeenCalled();
    complete();
    const config = await pending;
    expect(config.codexProxyActive).toBe(true);
    expect(config.extraArgs.join(' ')).toContain('http://127.0.0.1:12345');
    expect(config.codexCustomProviderRoutes).toEqual(expect.arrayContaining([expect.objectContaining({ providerId: provider.id })]));
    expect(config.extraArgs.join(' ')).not.toContain('fallback.invalid');
  });

  it('can retry materialization after failure without losing the selected route', async () => {
    const f = routeFixture();
    await expect(f.prepare([], { credentialMode: 'gateway-key' })).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    f.ready();
    const config = await f.prepare([], { credentialMode: 'gateway-key' });
    expect(config.codexProxyActive).toBe(true);
    expect(config.codexCustomProviderRoutes).toEqual(expect.arrayContaining([expect.objectContaining({ providerId: provider.id })]));
  });

  // #13314: the native fixture supplies routes directly. Check that a real local fork
  // receives the same provider identity from Desktop's isolated control-plane proxy.
  it('declares the custom Responses identity on the local fork host', async () => {
    const f = routeFixture();
    f.ready();
    const { policy } = await captureCodexLocalAuthPolicy(provider.id, 'fixture-model');
    const config = await f.prepare([], { hostPurpose: 'control-plane', localAuthPolicy: policy,
      hostScopeKey: 'local-fork:fixture', credentialMode: 'gateway-key' });
    try {
      expect(config.codexCustomProviderRoutes).toContainEqual(expect.objectContaining({
        providerId: provider.id, responseModels: expect.arrayContaining(['fixture-model']),
      }));
    } finally { await config.onHostRetired?.(); }
  });

  it('freezes only granted models for previous-model compaction on a shared connection', async () => {
    const f = routeFixture();
    f.ready();
    const catalogPath = path.join(scratch, 'fixture-catalog.json');
    await fs.writeFile(catalogPath, JSON.stringify({ models: [] }));
    vi.mocked(prepareCodexCustomContextCatalog).mockResolvedValueOnce({ catalogPath, extraArgs: [] });
    const prepare = createCodexSpawnConfig({
      ...f.ports,
      getDesktopSelectableCatalog: () => ({ ...BUNDLED_CATALOG, providers: [provider] }),
      resolveDesktopModelContextProviderId: () => provider.id,
    });
    const config = await prepare([], {
      ...guest, deviceHostedGuestProviderId: provider.id, deviceHostedGuestModelIds: ['fixture-model'],
      hostPurpose: 'custom-context', customContextHostKey: 'context-fixture', customContextProviderId: provider.id,
      customContextModel: 'fixture-model', customContextWindow: 272_000,
    });
    expect(config.contextProviderModels).toEqual(['fixture-model']);
    await config.onHostRetired?.();
  });

  // #12423 unit: verify the shared Desktop/Host launch boundary propagates
  // Fast for the selected official connection, including a guest whose grant covers it.
  it.each([
    { official: true, expected: true },
    { official: false, expected: false },
    { official: true, grant: 'matching', expected: true },
    { official: true, grant: 'different-connection', expected: false },
    { official: true, grant: 'different-model', expected: false },
    { official: true, review: true, expected: true },
    { official: false, review: true, expected: false },
  ])('limits the native Fast declaration to the selected route and guest grant (%j)', async ({ official, grant, review, expected }) => {
    const f = routeFixture();
    f.ready();
    const modelId = 'gpt-6.2-sol';
    const selectedProvider = buildUserProvider({ id: 'fixture-fast-api', name: 'API connection', runtimes: { codex: {
      baseUrl: official ? 'https://api.openai.com/v1' : 'https://relay.example/v1',
      wireProtocol: 'openai-responses',
      models: [{ id: modelId, name: modelId, supportsFastMode: true }],
    } } }, { getDiscoveredModelMetadata: () => ({ supportsUltrafastMode: official }) });
    const prepare = createCodexSpawnConfig({
      ...f.ports,
      getDesktopSelectableCatalog: () => ({ ...BUNDLED_CATALOG, providers: [selectedProvider] }),
      resolveDesktopModelContextProviderId: () => selectedProvider.id,
    });
    const catalogPath = path.join(scratch, 'fixture-catalog.json');
    const extraArgs = ['-c', 'model_catalog_json=' + JSON.stringify(catalogPath)];
    vi.mocked(prepareCodexCustomContextCatalog).mockReset();
    await fs.writeFile(catalogPath, JSON.stringify({ models: [] }));
    vi.mocked(prepareCodexCustomContextCatalog).mockResolvedValueOnce({ catalogPath, extraArgs });
    const config = await prepare([], {
      hostPurpose: review ? 'review' : 'custom-context', customContextHostKey: 'fast-fixture',
      customContextProviderId: selectedProvider.id, customContextModel: modelId,
      ...(!review ? { customContextWindow: 272_000 } : {}),
      ...(grant ? {
        deviceHostedGuestProviderId: grant === 'different-connection' ? provider.id : selectedProvider.id,
        deviceHostedGuestSessionId: 'guest-fast-fixture',
        deviceHostedGuestModelIds: [grant === 'different-model' ? 'fixture-model' : modelId],
      } : {}),
    });
    if (review && !official) {
      expect(prepareCodexCustomContextCatalog).not.toHaveBeenCalled();
    } else {
      expect(prepareCodexCustomContextCatalog).toHaveBeenLastCalledWith(expect.objectContaining({ modelId, declareFastMode: expected, declareUltrafastMode: expected }));
      if (review) {
        const [options] = vi.mocked(prepareCodexCustomContextCatalog).mock.lastCall!;
        expect(options.contextWindow).toBeUndefined();
        expect(options.resolveContextWindow).toBeUndefined();
      }
      if (!grant) expect(config.extraArgs).toEqual(expect.arrayContaining(extraArgs));
    }
    await config.onHostRetired?.();
  });

  it('leaves remote materialization independent of the local proxy', async () => {
    const f = routeFixture();
    expect(await f.prepare([], { remoteHostId: 'remote-fixture', credentialMode: 'gateway-key' })).toEqual({ extraArgs: ['remote'], extraEnv: {} });
    expect(f.warmup).not.toHaveBeenCalled();
  });
});

// 测试价值（#14082 后续）：验证共享 Desktop / Node Host 入口 createCodexSpawnConfig 在本地
// config.toml（含 profile 配置）显式关闭 tools.update_plan.enabled 时不再注入
// `-c tools.update_plan.enabled=true`，未配置时维持默认开启，且受邀者会话不读取本机用户配置。
// 最小失败输入：~/.codex/config.toml 或 codex-home/config.toml 写 `tools.update_plan.enabled = false`
// 时仍被硬编码 `-c tools.update_plan.enabled=true` 覆盖；tier: unit。
describe('Codex spawn user update_plan config override', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [] });
    vi.mocked(prepareCodexBrowserCompanion).mockResolvedValue(null);
  });

  it('defaults to enabling update_plan, and omits the flag when local config.toml sets tools.update_plan.enabled = false', async () => {
    const f = fixture();
    const defaultResult = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(defaultResult.extraArgs).toContain('tools.update_plan.enabled=true');

    // ~/.codex/config.toml 显式关闭时，宿主不再注入 -c tools.update_plan.enabled=true。
    const standaloneDir = path.join(scratch, '.codex');
    await fs.mkdir(standaloneDir, { recursive: true });
    await fs.writeFile(path.join(standaloneDir, 'config.toml'), '[tools.update_plan]\nenabled = false\n');
    const disabledViaStandalone = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(disabledViaStandalone.extraArgs).not.toContain('tools.update_plan.enabled=true');

    // 受邀者会话隔离：不得读取本机用户的 ~/.codex/config.toml。
    const guestResult = await f.prepare([], guest);
    expect(guestResult.extraArgs).toContain('tools.update_plan.enabled=true');
    await guestResult.onHostRetired?.();

    // 当前运行 CODEX_HOME 的显式 true 优先于 ~/.codex/config.toml 的 false。
    await fs.mkdir(fixtureHome(), { recursive: true });
    await fs.writeFile(path.join(fixtureHome(), 'config.toml'), 'tools.update_plan.enabled = true\n');
    const overriddenByRuntimeHome = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(overriddenByRuntimeHome.extraArgs).toContain('tools.update_plan.enabled=true');

    // profile 级覆盖（[profiles.<name>] 与 <profile>.config.toml）覆盖顶层设置。
    await fs.writeFile(
      path.join(fixtureHome(), 'config.toml'),
      'profile = "minimal"\n[tools.update_plan]\nenabled = true\n[profiles.minimal.tools.update_plan]\nenabled = false\n',
    );
    const disabledViaInlineProfile = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(disabledViaInlineProfile.extraArgs).not.toContain('tools.update_plan.enabled=true');

    await fs.writeFile(path.join(fixtureHome(), 'minimal.config.toml'), '[tools.update_plan]\nenabled = true\n');
    const enabledViaProfileFile = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(enabledViaProfileFile.extraArgs).toContain('tools.update_plan.enabled=true');

    // 损坏或非布尔值回落到默认开启，不阻断启动。
    await fs.rm(path.join(standaloneDir, 'config.toml'));
    await fs.rm(path.join(fixtureHome(), 'minimal.config.toml'));
    await fs.writeFile(path.join(fixtureHome(), 'config.toml'), '{{{ not valid toml');
    const fallbackOnBroken = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(fallbackOnBroken.extraArgs).toContain('tools.update_plan.enabled=true');
  });
});
