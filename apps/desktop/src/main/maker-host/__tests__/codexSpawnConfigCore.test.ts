import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { setActiveCatalog } from '../active-catalog.js';
import { captureCodexLocalAuthPolicy } from '../provider-route.js';
import { createCodexSpawnConfig } from '../codexSpawnConfigCore.js';
import { prepareCodexBrowserCompanion } from '../codex-browser-companion.js';
import {
  prepareCodexCustomContextCatalog,
  prepareCodexNativeIsolationCatalog,
  readBundledCodexNativeCatalog,
} from '../codex-custom-context-catalog.js';
import { desktopMakerLogger } from '../logger-adapter.js';
import { readSubagentModelSettings } from '../subagent-model-settings-store.js';
import { prepareCodexSmartSubagentConfig } from '../codex-smart-subagent-routing.js';
import { CODEX_OAUTH_UPSTREAM } from '../codex-gateway-config.js';
import { resetCodexConfigIsolationDiagnosticsForTest } from '../codexConfigIsolationCore.js';

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../subagent-model-settings-store.js', () => ({
  readSubagentModelSettings: vi.fn(() => ({ codexSmartSubagentRouting: false })),
}));
vi.mock('../codex-smart-subagent-routing.js', () => ({
  prepareCodexSmartSubagentConfig: vi.fn(), codexSmartSubagentRoutingSignature: vi.fn(),
  selectCodexSmartSubagentCandidates: vi.fn(),
}));
vi.mock('../codex-custom-context-catalog.js', () => ({
  prepareCodexGuestModelCatalog: async () => ({ extraArgs: [] }),
  prepareCodexCustomContextCatalog: vi.fn(),
  prepareCodexNativeIsolationCatalog: vi.fn(),
  readBundledCodexNativeCatalog: vi.fn(),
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

let scratch: string;
beforeEach(async () => { scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-spawn-')); });
afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });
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
    expect(localMcpArgs).not.toContain(browserArgs[1]);
  });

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

  it('skips MCP bridge setup for control-plane hosts', async () => {
    const f = fixture();
    const result = await f.prepare([], { hostPurpose: 'control-plane' });
    expect(f.getCodexExtraSpawnConfig).not.toHaveBeenCalled();
    expect(result.buildSessionMcpConfig).toBeUndefined();
    expect(result.extraArgs).not.toEqual(expect.arrayContaining(localMcpArgs));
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

  it('forwards runtimeCodexHome as outputCodexHome for custom context catalogs so external codexHome stays untouched', async () => {
    const external = path.join(scratch, '.codex');
    const runtimeHome = fixtureHome();
    await fs.mkdir(external, { recursive: true });
    vi.mocked(prepareCodexCustomContextCatalog).mockResolvedValueOnce({
      catalogPath: path.join(runtimeHome, 'cindy-runtime', 'model-catalogs', 'cat.json'),
      extraArgs: ['-c', 'model_catalog_json="cat.json"'],
    });
    const f = fixture();
    await f.prepare([], {
      codexHome: external,
      runtimeCodexHome: runtimeHome,
      hostPurpose: 'custom-context',
      customContextHostKey: 'scope-1',
      customContextModel: 'gpt-5.4',
      customContextWindow: 500_000,
      customContextProviderId: 'openai',
    });
    expect(prepareCodexCustomContextCatalog).toHaveBeenCalledWith(expect.objectContaining({
      codexHome: external,
      outputCodexHome: runtimeHome,
    }));
    expect(await fs.readdir(external)).toEqual([]);
  });

  it('leaves an external directory behind a linked account parent untouched', async () => {
    const external = path.join(scratch, 'external');
    await fs.mkdir(external);
    await fs.symlink(external, path.join(scratch, 'codex-accounts'), 'junction');
    const historyHome = path.join(scratch, 'codex-accounts', 'a'.repeat(64), 'openai-fixture');
    await expect(fixture().prepare([], { runtimeCodexHome: historyHome })).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(await fs.readdir(external)).toEqual([]);
  });

  it('installs rules inside a linked codex-home while still rejecting an escaped rules directory', async () => {
    const migratedHome = path.join(scratch, 'migrated-codex-home');
    await fs.mkdir(migratedHome);
    await fs.symlink(migratedHome, fixtureHome(), process.platform === 'win32' ? 'junction' : 'dir');

    const f = fixture();
    await f.prepare([], {});
    const rulesFile = path.join(migratedHome, 'rules', 'cindy-computer-use.rules');
    expect(await fs.readFile(rulesFile, 'utf8')).toContain('SHELL_DESKTOP_INPUT_NOT_ALLOWED');

    await f.prepare([], {});
    expect(await fs.readFile(rulesFile, 'utf8')).toContain('SHELL_DESKTOP_INPUT_NOT_ALLOWED');

    const outsideRules = path.join(scratch, 'outside-rules');
    await fs.mkdir(outsideRules);
    await fs.rm(path.join(migratedHome, 'rules'), { recursive: true, force: true });
    await fs.symlink(outsideRules, path.join(migratedHome, 'rules'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(f.prepare([], {})).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(await fs.readdir(outsideRules)).toEqual([]);

    await fs.rm(path.join(migratedHome, 'rules'), { recursive: true, force: true });
    await fs.mkdir(path.join(migratedHome, 'rules'));
    await fs.writeFile(rulesFile, '# custom user policy');
    await expect(f.prepare([], {})).rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(await fs.readFile(rulesFile, 'utf8')).toBe('# custom user policy');
  });

  it('skips rule installation without failing when codex-home links to standalone ~/.codex or CODEX_HOME', async () => {
    const fakeUserHome = path.join(scratch, 'user-home');
    const standaloneCodex = path.join(fakeUserHome, '.codex');
    await fs.mkdir(standaloneCodex, { recursive: true });
    await fs.symlink(standaloneCodex, fixtureHome(), process.platform === 'win32' ? 'junction' : 'dir');

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    const previousCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      await expect(fixture().prepare([], {})).resolves.toBeDefined();
      expect(await fs.readdir(standaloneCodex)).toEqual([]);

      const customCodexHome = path.join(scratch, 'custom-codex-home');
      await fs.mkdir(customCodexHome);
      await fs.rm(fixtureHome(), { recursive: true, force: true });
      await fs.symlink(customCodexHome, fixtureHome(), process.platform === 'win32' ? 'junction' : 'dir');
      process.env.CODEX_HOME = customCodexHome;

      await expect(fixture().prepare([], {})).resolves.toBeDefined();
      expect(await fs.readdir(customCodexHome)).toEqual([]);
    } finally {
      homedirSpy.mockRestore();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  it('fails closed when codex-home is a dangling link', async () => {
    const missingTarget = path.join(scratch, 'missing-codex-home');
    await fs.mkdir(missingTarget);
    await fs.symlink(missingTarget, fixtureHome(), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.rm(missingTarget, { recursive: true, force: true });

    await expect(fixture().prepare([], {})).rejects.toMatchObject({ codexSpawnConfigFatal: true });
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
    expect(prepareCodexCustomContextCatalog).toHaveBeenCalledWith(expect.objectContaining({
      allowFallbackApplyPatch: false,
    }));
    await config.onHostRetired?.();
  });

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

  it('stops before launching with an external catalog and releases the account proxy if isolation fails', async () => {
    const home = fixtureHome();
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'config.toml'), 'model_catalog_json = "external.json"');
    const f = fixture();
    vi.mocked(prepareCodexNativeIsolationCatalog).mockRejectedValueOnce(new Error('unavailable'));
    await expect(f.prepare([], { credentialMode: 'oauth-bearer', accountHostKey: 'account-1' }))
      .rejects.toMatchObject({ codexSpawnConfigFatal: true });
    expect(f.release).toHaveBeenCalledWith('account-1');
  });

  it('keeps the keyring home and overrides the external catalog for model discovery', async () => {
    const home = fixtureHome();
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'config.toml'), 'cli_auth_credentials_store = "keyring"\nmodel_catalog_json = "external.json"');
    const f = fixture();
    const catalogPath = '/fixture/bundled.json';
    const extraArgs = ['-c', `model_catalog_json=${JSON.stringify(catalogPath)}`];
    vi.mocked(prepareCodexNativeIsolationCatalog).mockResolvedValueOnce({ catalogPath, extraArgs });
    const spawn = await f.prepare([], {
      hostPurpose: 'control-plane', credentialMode: 'oauth-bearer', modelDiscoveryOnly: true,
    });
    expect(spawn.extraEnv.CODEX_HOME).toBeUndefined();
    expect(spawn.extraArgs).toEqual(expect.arrayContaining(extraArgs));
    await spawn.onHostRetired?.();
  });

  it('supplies a trusted base to smart routing when only the endpoint was overridden', async () => {
    const home = fixtureHome();
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'config.toml'), 'openai_base_url = "http://localhost:3425/v1"');
    const f = fixture();
    vi.mocked(readSubagentModelSettings).mockReturnValueOnce({
      ...readSubagentModelSettings(), codexSmartSubagentRouting: true,
    });
    const baseCatalog = { models: [{ slug: 'gpt-5.6-sol' }] };
    vi.mocked(readBundledCodexNativeCatalog).mockResolvedValueOnce(baseCatalog);
    vi.mocked(prepareCodexSmartSubagentConfig).mockReturnValueOnce({
      catalogPath: '/fixture/smart.json', modelCatalog: baseCatalog,
      routes: [{ providerId: 'openai', catalogModel: 'gpt-5.6-sol' }], routingSignature: 'smart:1',
    });
    const spawn = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(prepareCodexSmartSubagentConfig).toHaveBeenCalledWith(expect.objectContaining({ baseCatalog }));
    expect(spawn.extraArgs).toContain('model_catalog_json="/fixture/smart.json"');
    await spawn.onHostRetired?.();
  });

  it('isolates built-in oauth control-plane and task spawns when config.toml has external overrides', async () => {
    resetCodexConfigIsolationDiagnosticsForTest();
    const home = fixtureHome();
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-token' } }));
    await fs.writeFile(path.join(home, 'config.toml'), [
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      'model_catalog_json = "magpie-desktop-models.json"',
    ].join('\n'));
    const f = fixture();

    const controlPlane = await f.prepare([], {
      hostPurpose: 'control-plane', credentialMode: 'oauth-bearer', modelDiscoveryOnly: true,
    });
    const probeHome = controlPlane.extraEnv.CODEX_HOME;
    expect(probeHome).toBeTruthy();
    expect(probeHome).not.toBe(home);
    expect(await fs.readFile(path.join(probeHome!, 'config.toml'), 'utf8')).not.toContain('model_catalog_json');
    expect(controlPlane.extraArgs).toContain(`openai_base_url=${JSON.stringify(CODEX_OAUTH_UPSTREAM)}`);
    await controlPlane.onHostRetired?.();
    await expect(fs.stat(probeHome!)).rejects.toMatchObject({ code: 'ENOENT' });

    const isolatedCatalogArgs = ['-c', 'model_catalog_json="/fixture/cindy-runtime/model-catalogs/clean.json"'];
    vi.mocked(prepareCodexNativeIsolationCatalog).mockResolvedValueOnce({
      catalogPath: '/fixture/cindy-runtime/model-catalogs/clean.json',
      extraArgs: isolatedCatalogArgs,
    });
    const account = await f.prepare([], { hostPurpose: 'control-plane', credentialMode: 'oauth-bearer' });
    expect(account.extraEnv.CODEX_HOME).toBeUndefined();
    expect(account.extraArgs).toEqual(expect.arrayContaining(isolatedCatalogArgs));
    await account.onHostRetired?.();
    vi.mocked(prepareCodexNativeIsolationCatalog).mockResolvedValueOnce({
      catalogPath: '/fixture/cindy-runtime/model-catalogs/clean.json',
      extraArgs: isolatedCatalogArgs,
    });
    const taskSpawn = await f.prepare([], { credentialMode: 'oauth-bearer' });
    expect(prepareCodexNativeIsolationCatalog).toHaveBeenCalledWith(expect.objectContaining({ codexHome: home }));
    expect(taskSpawn.extraArgs).toEqual(expect.arrayContaining([
      ...isolatedCatalogArgs,
      '-c', `openai_base_url=${JSON.stringify(CODEX_OAUTH_UPSTREAM)}`,
    ]));
    expect(taskSpawn.extraEnv.CODEX_HOME).toBeUndefined();
    await taskSpawn.onHostRetired?.();
  });
});
