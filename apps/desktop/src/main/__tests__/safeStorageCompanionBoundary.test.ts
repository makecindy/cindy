import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callCloudManagement, cloudManagementProviderRegistry, cloudManagementExecution, isCloudManagementInvocation } from '../host-settings/managementCalls.js';
import { createProviderSettingsChannel, type ProviderSettingsChannelDeps } from '../instance-runtime/providerSettingsChannel.js';
import { createCredentialFiles } from '../stage5CredentialsCore.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { companionEnvironmentKey } from '../bot-import/environment.js';
import * as mcp from '../../renderer/lib/customMcpServers.js';
import { readCustomProviderKey } from '../../renderer/lib/customProviders.js';
import { isRendererSafeStorageOperationAllowed, isCustomProviderRuntimeKeyStorageKey,
  customProviderHeaderStorageKey, customProviderSecretStorageKey, customMcpSecretStorageKey,
  providerOAuthStorageKey, ghostSecretStorageKey, ghostSecretHintStorageKey, providerSecretStorageKey,
  DYNAMIC_SECRET_PREFIXES, GHOST_QUARANTINED_OAUTH_PREFIX, PROVIDER_SECRET_IDS,
  MCP_APP_REVISION_KEY_STORAGE_KEY, PI_PROXY_DERIVATION_KEY_STORAGE_KEY,
  PROVIDER_SECRET_OWNER_STORAGE_KEY, REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY,
  type RendererSafeStorageOperation } from '../../shared/providerSecrets.js';

const source = fs.readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
const start = source.indexOf('const isValidKey = (key: string): boolean =>');
const end = source.indexOf('const builtinApiKeyLog =', start);
if (start < 0 || end <= start) throw new Error('safeStorage registration block not found');
const compiled = transpileModule(source.slice(start, end), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
type Handler = (event: object, key: string, value?: string) => Promise<unknown>;
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-bridge-test-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function bridge({ cloud = false, restart = false, attached = false }: { cloud?: boolean; restart?: boolean; attached?: boolean } = {}) {
  const handlers = new Map<string, Handler>();
  const log = { error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const readXdKey = vi.fn<(id: string) => string | null>(() => null);
  const deps = {
    ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler); } },
    isRendererSafeStorageOperationAllowed, isCustomProviderRuntimeKeyStorageKey,
    assertTrustedAppRendererEvent: vi.fn(),
    createCredentialFiles, withCrossProcessLock,
    captureWindowAction(event: object) {
      if (attached) {
        const context = cloudManagementExecution();
        if (!isCloudManagementInvocation(event) || !context) throw new Error('Missing management context');
        return { document: event, caller: 'management', signal: context.signal, assertCurrent: context.assertCurrent };
      }
      if (!cloud) deps.assertTrustedAppRendererEvent(event);
      return { document: event, caller: cloud ? 'management' : 'window',
        signal: new AbortController().signal, assertCurrent: deps.check };
    },
    check: vi.fn(), prepareCodexForAuthModeChange: vi.fn(), finalizeCodexAfterAuthModeChange: vi.fn(),
    cancelCodexAuthModeChange: vi.fn(), createLogger: () => log,
    resolveOwnerScopedSecretStorageKey: vi.fn((key: string) => `owner_fixture_${key}`),
    app: { getPath: () => root }, fs, path, Buffer,
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => true), getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: vi.fn((value: string) => Buffer.from(`fixture:${value}`)),
      decryptString: vi.fn((value: Buffer) => value.toString().slice('fixture:'.length)),
    },
    getCodexProxyAuthInjectionState: () => restart ? 'env-key' : 'oauth-bearer',
    activeOwnerScopeKey: vi.fn(() => 'fixture-owner'),
    getProviderSecretStore: vi.fn(() => ({ get: readXdKey })),
    noteCindyGatewayKeyReplaced: vi.fn(),
    noteManualXdKeySaved: vi.fn(), noteManualXdKeyRemoved: vi.fn(),
    notifyLocalProvidersChanged: vi.fn(),
    getGhostSetupChangeBus: () => ({ emitAll: vi.fn() }),
    BrowserWindow: { getAllWindows: () => [] },
    safeStorageReadLog: log, console: log,
    isIpcError: () => false,
    throwIpcError: (_code: string, message: string) => { throw new Error(message); },
    hostClientMode: attached, vaultWindow: undefined,
    cloudManagementProviderRegistry: attached ? cloudManagementProviderRegistry : (registry: unknown) => registry,
    isCloudManagementInvocation: () => cloud,
    providerSecretStorageKey,
  };
  new Function(...Object.keys(deps), compiled)(...Object.values(deps));
  expect([...handlers.keys()]).toEqual(attached ? ['safe-storage-read'] : ['safe-storage-store', 'safe-storage-read', 'safe-storage-remove']);
  return { ...deps, readXdKey, invoke: (operation: string, key: string, value?: string) => handlers.get(`safe-storage-${operation}`)!({}, key, value) };
}

describe('generic safeStorage companion boundary', () => {
  it.each([
    ['read', null], ['store', false], ['remove', { success: false, error: 'invalid key' }],
  ])('denies %s before resolving a path, touching the vault or changing stored data', async (operation, result) => {
    const api = bridge();
    const key = companionEnvironmentKey('fixture-companion');
    const directory = path.join(root, 'safe-storage');
    fs.mkdirSync(directory);
    const file = path.join(directory, `owner_fixture_${key}.enc`);
    const original = Buffer.from('fixture:{"env":{"KEY":"fixture-private-token"}}').toString('base64');
    fs.writeFileSync(file, original);
    for (const variant of [key, key.toUpperCase(), 'bot_environment_future_format', 'bot_environment_',
      MCP_APP_REVISION_KEY_STORAGE_KEY, MCP_APP_REVISION_KEY_STORAGE_KEY.toUpperCase()]) {
      expect(await api.invoke(String(operation), variant, 'replacement')).toEqual(result);
    }
    expect(api.assertTrustedAppRendererEvent).toHaveBeenCalledTimes(6);
    expect(api.resolveOwnerScopedSecretStorageKey).not.toHaveBeenCalled();
    expect(api.safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(api.safeStorage.decryptString).not.toHaveBeenCalled();
    expect(api.safeStorage.encryptString).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readdirSync(directory)).toEqual([path.basename(file)]);
  });

  type Access = Readonly<Record<RendererSafeStorageOperation, boolean>>;
  const MAIN_ONLY: Access = { read: false, store: false, remove: false };
  const RENDERER_ACCESS: Record<string, { sample: string; access: Access }> = {
    ghost_alias_migration_: { sample: 'ghost_alias_migration_fixture', access: MAIN_ONLY },
    bot_environment_: { sample: companionEnvironmentKey('fixture-companion'), access: MAIN_ONLY },
    byok_cache_: { sample: `byok_cache_${'a'.repeat(64)}`, access: MAIN_ONLY },
    mcp_token_: { sample: customMcpSecretStorageKey('fixture-mcp'), access: { read: true, store: true, remove: true } },
    provider_headers_: { sample: customProviderHeaderStorageKey('fixture-provider', 'pi'), access: MAIN_ONLY },
    provider_key_: { sample: customProviderSecretStorageKey('fixture-provider', 'codex'), access: { read: true, store: false, remove: false } },
    provider_oauth_: { sample: providerOAuthStorageKey('fixture-oauth'), access: MAIN_ONLY },
    ghost_secret_: { sample: ghostSecretStorageKey('fixture-plugin', 'token'), access: MAIN_ONLY },
    ghost_hint_: { sample: ghostSecretHintStorageKey('fixture-plugin', 'token'), access: MAIN_ONLY },
    ghost_quarantined_oauth_: { sample: `${GHOST_QUARANTINED_OAUTH_PREFIX}${'b'.repeat(32)}`, access: MAIN_ONLY },
    api_key: { sample: 'api_key', access: { read: true, store: false, remove: true } },
    mivo_api_key: { sample: 'mivo_api_key', access: MAIN_ONLY },
    brave_search_api_key: { sample: 'brave_search_api_key', access: MAIN_ONLY },
    tavily_api_key: { sample: 'tavily_api_key', access: MAIN_ONLY },
    provider_key_xai: { sample: 'provider_key_xai', access: MAIN_ONLY },
    voice_input_asr_api_key: { sample: 'voice_input_asr_api_key', access: MAIN_ONLY },
    provider_key_gemini: { sample: 'provider_key_gemini', access: MAIN_ONLY },
    provider_key_openai_images: { sample: 'provider_key_openai_images', access: MAIN_ONLY },
    remote_mcp_bridge_token: { sample: 'remote_mcp_bridge_token', access: MAIN_ONLY },
    pi_proxy_derivation_key: { sample: 'pi_proxy_derivation_key', access: MAIN_ONLY },
    mcp_app_revision_key: { sample: 'mcp_app_revision_key', access: MAIN_ONLY },
    provider_secret_owner: { sample: 'provider_secret_owner', access: MAIN_ONLY },
  };
  const FIXED_KEYS = [...PROVIDER_SECRET_IDS.map(providerSecretStorageKey), REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY,
    PI_PROXY_DERIVATION_KEY_STORAGE_KEY, MCP_APP_REVISION_KEY_STORAGE_KEY, PROVIDER_SECRET_OWNER_STORAGE_KEY];

  it('registers every Main-managed key family in the Renderer access table', () => {
    expect(Object.keys(RENDERER_ACCESS).sort()).toEqual([...new Set([...DYNAMIC_SECRET_PREFIXES, ...FIXED_KEYS])].sort());
    for (const prefix of DYNAMIC_SECRET_PREFIXES) expect(RENDERER_ACCESS[prefix].sample.startsWith(prefix)).toBe(true);
    for (const key of FIXED_KEYS) expect(RENDERER_ACCESS[key].sample).toBe(key);
  });

  const MAIN_LOGIN_AND_INTEGRATION_TOKENS = ['cindy_auth_session_v1', 'cindy_auth_refresh_token',
    'cindy_auth_account_refresh_token', 'refresh_token', 'github_token', 'gitlab_token', 'jira_refresh_token'];
  const families: Array<readonly [string, string, Access]> = [
    ...Object.entries(RENDERER_ACCESS).map(([family, { sample, access }]) => [family, sample, access] as const),
    ...MAIN_LOGIN_AND_INTEGRATION_TOKENS.map((key) => [`main token ${key}`, key, MAIN_ONLY] as const),
    ['unregistered prefix', 'future_secret_fixture', MAIN_ONLY] as const,
    ['bare mcp_token_ prefix', 'mcp_token_', MAIN_ONLY] as const,
    ...Object.entries(RENDERER_ACCESS).map(([family, { sample }]) => [`${family} upper-case`, sample.toUpperCase(), MAIN_ONLY] as const),
  ];
  const OPERATIONS: readonly RendererSafeStorageOperation[] = ['read', 'store', 'remove'];
  const rows = families.flatMap(([family, key, access]) =>
    OPERATIONS.map((operation) => [family, operation, access[operation] ? 'allowed' : 'denied', key] as const));

  const seeded = Buffer.from('fixture:fixture-seeded-value').toString('base64');
  it.each(rows)('%s: Renderer %s is %s', async (_family, operation, verdict, key) => {
    const api = bridge();
    const directory = path.join(root, 'safe-storage');
    fs.mkdirSync(directory);
    const file = path.join(directory, `owner_fixture_${key}.enc`);
    fs.writeFileSync(file, seeded);
    const allowed = verdict === 'allowed';

    if (operation === 'read') {
      expect(await api.invoke('read', key)).toBe(allowed ? 'fixture-seeded-value' : null);
      expect(fs.readFileSync(file, 'utf8')).toBe(seeded);
    } else if (operation === 'store') {
      expect(await api.invoke('store', key, 'fixture-replacement')).toBe(allowed);
      expect(fs.readFileSync(file, 'utf8')).toBe(allowed ? Buffer.from('fixture:fixture-replacement').toString('base64') : seeded);
    } else {
      expect(await api.invoke('remove', key)).toEqual(allowed ? { success: true } : { success: false, error: 'invalid key' });
      expect(fs.existsSync(file)).toBe(!allowed);
      expect(api.noteManualXdKeyRemoved).toHaveBeenCalledTimes(allowed && key === 'api_key' ? 1 : 0);
      expect(api.notifyLocalProvidersChanged).toHaveBeenCalledTimes(allowed && key === 'api_key' ? 1 : 0);
    }
    if (!allowed) {
      expect(api.resolveOwnerScopedSecretStorageKey).not.toHaveBeenCalled();
      expect(api.safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(api.safeStorage.decryptString).not.toHaveBeenCalled();
      expect(api.safeStorage.encryptString).not.toHaveBeenCalled();
    }
  });
});

describe('ordinary Renderer credential flows through the real safeStorage handlers', () => {
  const stored = (key: string) => {
    const file = path.join(root, 'safe-storage', `owner_fixture_${key}.enc`);
    return fs.existsSync(file) ? Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').toString().slice('fixture:'.length) : null;
  };
  let bridgeApi: ReturnType<typeof bridge>;
  function wireRenderer() {
    bridgeApi = bridge();
    const maker = {
      listCustomMcpServers: async () => ({ servers: [{ id: 'fixture-mcp' }] }),
      createCustomMcpServer: vi.fn(async () => undefined), updateCustomMcpServer: vi.fn(async () => undefined),
      deleteCustomMcpServer: vi.fn(async () => undefined), refreshCustomMcpCodex: vi.fn(async () => undefined),
    };
    vi.stubGlobal('window', { electronAPI: {
      safeStorageRead: (key: string) => bridgeApi.invoke('read', key),
      safeStorageStore: (key: string, value: string) => bridgeApi.invoke('store', key, value),
      safeStorageRemove: (key: string) => bridgeApi.invoke('remove', key),
      maker,
    } });
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it('echoes a saved custom provider key while editing (read only)', async () => {
    wireRenderer();
    const key = customProviderSecretStorageKey('fixture-provider', 'codex');
    fs.mkdirSync(path.join(root, 'safe-storage'));
    fs.writeFileSync(path.join(root, 'safe-storage', `owner_fixture_${key}.enc`), Buffer.from('fixture:fixture-provider-key').toString('base64'));
    expect(await readCustomProviderKey('fixture-provider', 'codex')).toBe('fixture-provider-key');
    expect(await readCustomProviderKey('fixture-provider', 'claude-code')).toBeNull();
  });

  it('adds, edits, reads back, clears and deletes a custom MCP token', async () => {
    wireRenderer();
    const config = { id: 'fixture-mcp' } as Parameters<typeof mcp.createCustomMcpServer>[0];
    const key = customMcpSecretStorageKey('fixture-mcp');

    await mcp.createCustomMcpServer(config, ' fixture-token-1 ');
    expect(stored(key)).toBe('fixture-token-1');
    expect(await mcp.readCustomMcpToken('fixture-mcp')).toBe('fixture-token-1');

    await mcp.updateCustomMcpServer(config, 'fixture-token-2', false, config.url);
    expect(stored(key)).toBe('fixture-token-2');
    await mcp.updateCustomMcpServer(config, '', false, config.url);
    expect(stored(key)).toBe('fixture-token-2');
    await mcp.updateCustomMcpServer(config, '', true, config.url);
    expect(stored(key)).toBeNull();

    await mcp.updateCustomMcpServer(config, 'fixture-token-3', false, config.url);
    await mcp.deleteCustomMcpServer('fixture-mcp');
    expect(stored(key)).toBeNull();
    expect(await mcp.readCustomMcpToken('fixture-mcp')).toBeNull();
  });

});

describe('cloud providers page removal', () => {
  it('removes only the Cindy AI key through cloud management', async () => {
    const api = bridge({ cloud: true });
    expect(await api.invoke('remove', customProviderSecretStorageKey('fixture-provider', 'codex'))).toEqual({
      success: false, error: 'invalid key',
    });
    expect(api.assertTrustedAppRendererEvent).not.toHaveBeenCalled();
    expect(api.resolveOwnerScopedSecretStorageKey).not.toHaveBeenCalled();
    expect(await api.invoke('remove', 'api_key')).toEqual({ success: true });
    expect(api.noteManualXdKeyRemoved).toHaveBeenCalledOnce();
    expect(api.notifyLocalProvidersChanged).toHaveBeenCalledOnce();
  });
});

it.each(['revoked', 'success', 'rollback'])('checks the original lease after Codex prepare and before removing the key: %s', async mode => {
  const api = bridge({ restart: true });
  const file = path.join(root, 'safe-storage', 'owner_fixture_api_key.enc');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'original');
  const steps: string[] = [];
  api.prepareCodexForAuthModeChange.mockImplementation(() => {
    steps.push(fs.readFileSync(file, 'utf8'));
    if (mode === 'revoked') api.check.mockImplementation(() => { throw Error('retired'); });
  });
  api.finalizeCodexAfterAuthModeChange.mockImplementation(() => {
    steps.push(fs.existsSync(file) ? 'present' : 'removed');
    if (mode === 'rollback') throw Error('restart failed');
  });
  await expect(api.invoke('remove', 'api_key')).resolves.toMatchObject({ success: mode === 'success' });
  expect(steps).toEqual(mode === 'revoked' ? ['original'] : ['original', 'removed']);
  if (mode !== 'success') expect(fs.readFileSync(file, 'utf8')).toBe('original');
  expect(api.notifyLocalProvidersChanged).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
});

it('attached XD disconnect remains a private instance-owner deletion with no window grant', async () => {
  const f = bridge({ attached: true });
  const vault = path.join(root, 'safe-storage');
  const xd = path.join(vault, 'owner_fixture_api_key.enc');
  fs.mkdirSync(vault);
  fs.writeFileSync(xd, 'fixture');
  let owner = false;
  let key = 'api_key';
  const channel = createProviderSettingsChannel({
    isInstanceOwner: () => owner,
    owner: () => ({ dataOwnerId: 'fixture', ownerGeneration: 3 }),
    call: callCloudManagement,
    get xdKey() { return key; },
    setup: {}, modelAccess: () => ({ status: () => ({ state: 'off' }) }),
  } as unknown as ProviderSettingsChannelDeps);
  const disconnect = (ownerGeneration = 3) => channel.handle('synthetic', { op: 'xd', action: 'disconnect', ownerGeneration });
  await expect(disconnect()).rejects.toThrow('PERMISSION_DENIED');
  owner = true;
  await expect(disconnect(2)).rejects.toThrow('OWNER_CHANGED');
  key = 'mcp_token_other';
  await expect(disconnect()).rejects.toThrow('INTERNAL');
  expect(fs.existsSync(xd)).toBe(true);
  key = 'api_key';
  await expect(disconnect()).resolves.toMatchObject({ ok: true, catalogChanged: true, value: { state: 'off' } });
  expect(fs.existsSync(xd)).toBe(false);
  expect(f.assertTrustedAppRendererEvent).not.toHaveBeenCalled();
  expect(f.noteManualXdKeyRemoved).toHaveBeenCalledTimes(1);
});

it.each(['missing', 'encryption', 'file', 'decrypt'])('distinguishes MCP token read outcomes for %s', async mode => {
  const api = bridge();
  const key = customMcpSecretStorageKey('fixture-private-id');
  const directory = path.join(root, 'safe-storage');
  fs.mkdirSync(directory);
  const file = path.join(directory, `owner_fixture_${key}.enc`);
  if (mode === 'file') fs.mkdirSync(file);
  else if (mode !== 'missing') fs.writeFileSync(file, Buffer.from('fixture:fake-token').toString('base64'));
  if (mode === 'encryption') api.safeStorage.isEncryptionAvailable.mockReturnValue(false);
  if (mode === 'decrypt') api.safeStorage.decryptString.mockImplementation(() => {
    throw new Error(`${file} fake-token`);
  });
  if (mode === 'missing') await expect(api.invoke('read', key)).resolves.toBeNull();
  else await expect(api.invoke('read', key)).rejects.toThrow(/^MCP credential is unreadable$/);
  const messages = JSON.stringify(api.safeStorageReadLog.error.mock.calls);
  for (const value of [key, root, 'fake-token']) expect(messages).not.toContain(value);
});

it.each(['api_key', 'mcp_token_'])('keeps ordinary read behavior for %s', async key => {
  const api = bridge();
  api.safeStorage.isEncryptionAvailable.mockReturnValue(false);
  await expect(api.invoke('read', key)).resolves.toBeNull();
  api.safeStorage.isEncryptionAvailable.mockReturnValue(true);
  fs.mkdirSync(path.join(root, 'safe-storage'));
  fs.writeFileSync(path.join(root, 'safe-storage', `owner_fixture_${key}.enc`), 'Zg==');
  api.safeStorage.decryptString.mockImplementation(() => { throw new Error('unreadable'); });
  await expect(api.invoke('read', key)).resolves.toBeNull();
});
