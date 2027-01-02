import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOfficialCodexConfigOverrideArgs,
  CODEX_CONFIG_PARSE_FAILED_CODE,
  CODEX_CONFIG_READ_FAILED_CODE,
  CODEX_EXTERNAL_CONFIG_OVERRIDE_CODE,
  CODEX_NON_OFFICIAL_MODEL_SLUG_CODE,
  CODEX_OFFICIAL_CHATGPT_BASE_URL,
  filterOfficialOpenAiCodexModels,
  inspectCodexConfigExternalOverrides,
  inspectCodexConfigExternalOverridesSync,
  isBuiltInCodexModelProvider,
  isCindyManagedCodexCatalogPath,
  isOfficialOpenAiBaseUrl,
  isRoutePrefixedThirdPartyModelId,
  reportCodexExternalConfigOverrideOnce,
  reportCodexNonOfficialModelsFilteredOnce,
  resetCodexConfigIsolationDiagnosticsForTest,
} from '../codexConfigIsolationCore.js';
import { readCodexDiscoveredModelsFromHome } from '../codexModelDiscoveryCore.js';
import { CODEX_OAUTH_UPSTREAM } from '../codex-gateway-config.js';

const tempRoots: string[] = [];

afterEach(async () => {
  resetCodexConfigIsolationDiagnosticsForTest();
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-isolation-'));
  tempRoots.push(dir);
  return dir;
}

describe('codexConfigIsolationCore', () => {
  it('filters third-party cache entries and ignores the cache entirely under external overrides', async () => {
    const home = await makeTempDir();
    const options = { userDataDir: home, warn: vi.fn() };
    await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture' } }));
    await fs.writeFile(path.join(home, 'models_cache.json'), JSON.stringify({
      models: ['gpt-5.5', 'vendor/gpt-5.5'].map(slug => ({ slug, visibility: 'list', supported_in_api: true })),
    }));
    const models = await readCodexDiscoveredModelsFromHome(home, true, options);
    expect(models?.map(model => model.id)).toEqual(['gpt-5.5']);
    await fs.writeFile(path.join(home, 'config.toml'), 'model_provider = "external"');
    await expect(readCodexDiscoveredModelsFromHome(home, true, options)).resolves.toBeNull();
    await expect(readCodexDiscoveredModelsFromHome(home, false, options)).resolves.toEqual([]);
  });

  it('classifies official OpenAI/ChatGPT base URLs and rejects third-party gateways', () => {
    expect(isOfficialOpenAiBaseUrl('https://chatgpt.com/backend-api/codex')).toBe(true);
    expect(isOfficialOpenAiBaseUrl('https://api.openai.com/v1')).toBe(true);
    expect(isOfficialOpenAiBaseUrl('https://sub.chatgpt.com/backend-api')).toBe(true);
    expect(isOfficialOpenAiBaseUrl('http://127.0.0.1:3425/backend-api/codex')).toBe(false);
    expect(isOfficialOpenAiBaseUrl('http://chatgpt.com/backend-api/codex')).toBe(false);
    expect(isOfficialOpenAiBaseUrl('https://chatgpt.com.evil.example/backend-api/codex')).toBe(false);
    expect(isOfficialOpenAiBaseUrl('not-a-url')).toBe(false);
    expect(isOfficialOpenAiBaseUrl('')).toBe(false);
  });

  it('distinguishes Cindy-managed catalog paths from external third-party catalogs', () => {
    const home = path.resolve('/tmp/cindy/codex-home');
    const userData = path.resolve('/tmp/cindy');
    expect(isCindyManagedCodexCatalogPath(home, 'cindy-runtime/model-catalogs/catalog-1.json', userData)).toBe(true);
    expect(isCindyManagedCodexCatalogPath(home, path.join(userData, 'cindy-runtime', 'model-catalogs', 'a.json'), userData)).toBe(true);
    expect(isCindyManagedCodexCatalogPath(home, path.join(userData, 'local-agent', 'codex-catalogs', 'b.json'), userData)).toBe(true);
    expect(isCindyManagedCodexCatalogPath(home, 'magpie-desktop-models.json', userData)).toBe(false);
    expect(isCindyManagedCodexCatalogPath(home, 'cindy-runtime/../../magpie-desktop-models.json', userData)).toBe(false);
    expect(isBuiltInCodexModelProvider('openai')).toBe(true);
    expect(isBuiltInCodexModelProvider('cindy_gateway')).toBe(true);
    expect(isBuiltInCodexModelProvider('magpie')).toBe(false);
  });

  it('detects external overrides across root config, profile tables, and profile files', async () => {
    const root = await makeTempDir();
    await fs.writeFile(path.join(root, 'config.toml'), [
      '[mcp_servers.magpie]',
      'command = "magpie"',
      '[projects."/tmp/demo"]',
      'trust_level = "trusted"',
    ].join('\n'));
    expect(await inspectCodexConfigExternalOverrides(root)).toMatchObject({ hasExternalOverride: false });
    expect(inspectCodexConfigExternalOverridesSync(root)).toMatchObject({ hasExternalOverride: false });

    await fs.writeFile(path.join(root, 'config.toml'), [
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      'model_catalog_json = "magpie-desktop-models.json"',
      'cli_auth_credentials_store = "file"',
      'forced_chatgpt_workspace_id = "ws_123"',
    ].join('\n'));
    const magpie = await inspectCodexConfigExternalOverrides(root);
    expect(magpie).toEqual({
      hasExternalOverride: true,
      externalOpenAiBaseUrl: true,
      externalChatgptBaseUrl: false,
      externalModelCatalog: true,
      externalModelProvider: false,
      hasProfileOverride: false,
    });
    expect(inspectCodexConfigExternalOverridesSync(root)).toEqual(magpie);

    await fs.writeFile(path.join(root, 'config.toml'), [
      'profile = "relay"',
      '[profiles.relay]',
      'chatgpt_base_url = "http://127.0.0.1:3425/backend-api"',
      'model_provider = "relay"',
    ].join('\n'));
    expect(await inspectCodexConfigExternalOverrides(root)).toMatchObject({
      hasExternalOverride: true,
      externalChatgptBaseUrl: true,
      externalModelProvider: true,
      hasProfileOverride: true,
    });

    await fs.writeFile(path.join(root, 'config.toml'), [
      '[model_providers.openai]',
      'base_url = "http://127.0.0.1:3425/v1"',
    ].join('\n'));
    expect(await inspectCodexConfigExternalOverrides(root)).toMatchObject({
      hasExternalOverride: true,
      externalOpenAiBaseUrl: true,
    });

    expect(buildOfficialCodexConfigOverrideArgs({
      externalOpenAiBaseUrl: true,
      externalChatgptBaseUrl: true,
      externalModelProvider: true,
    })).toEqual([
      '-c', 'model_provider="openai"',
      '-c', `openai_base_url=${JSON.stringify(CODEX_OAUTH_UPSTREAM)}`,
      '-c', `chatgpt_base_url=${JSON.stringify(CODEX_OFFICIAL_CHATGPT_BASE_URL)}`,
    ]);
    expect(buildOfficialCodexConfigOverrideArgs({
      externalOpenAiBaseUrl: true,
      externalChatgptBaseUrl: false,
      externalModelProvider: true,
    }, { includeModelProvider: false })).toEqual([
      '-c', `openai_base_url=${JSON.stringify(CODEX_OAUTH_UPSTREAM)}`,
    ]);
  });

  it('reports controlled diagnostics for unreadable and invalid root or profile config', async () => {
    const root = await makeTempDir();
    const warn = vi.fn();
    const diagnosticOptions = { diagnosticScope: 'test-config-inspection', warn };

    await fs.writeFile(path.join(root, 'config.toml'), 'openai_base_url = "');
    expect(await inspectCodexConfigExternalOverrides(root, diagnosticOptions)).toMatchObject({
      hasExternalOverride: false,
    });
    expect(warn).toHaveBeenCalledWith('Codex config inspection failed', {
      code: CODEX_CONFIG_PARSE_FAILED_CODE,
      scope: 'test-config-inspection',
      stage: 'root-config',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
    expect(warn).toHaveBeenCalledTimes(1);

    await inspectCodexConfigExternalOverrides(root, diagnosticOptions);
    expect(warn).toHaveBeenCalledTimes(1);

    await fs.writeFile(path.join(root, 'config.toml'), 'profile = "relay"');
    await fs.writeFile(path.join(root, 'relay.config.toml'), 'model_provider = "');
    await inspectCodexConfigExternalOverrides(root, diagnosticOptions);
    expect(warn).toHaveBeenLastCalledWith('Codex config inspection failed', {
      code: CODEX_CONFIG_PARSE_FAILED_CODE,
      scope: 'test-config-inspection',
      stage: 'profile-config',
    });

    const unreadableHome = path.join(root, 'config-home-file');
    await fs.writeFile(unreadableHome, 'not a directory');
    const asyncWarn = vi.fn();
    expect(await inspectCodexConfigExternalOverrides(unreadableHome, {
      diagnosticScope: 'test-async-config-inspection',
      warn: asyncWarn,
    })).toMatchObject({ hasExternalOverride: false });
    expect(asyncWarn).toHaveBeenCalledWith('Codex config inspection failed', {
      code: CODEX_CONFIG_READ_FAILED_CODE,
      scope: 'test-async-config-inspection',
      stage: 'root-config',
    });
    expect(JSON.stringify(asyncWarn.mock.calls)).not.toContain(unreadableHome);

    const syncWarn = vi.fn();
    expect(inspectCodexConfigExternalOverridesSync(unreadableHome, {
      diagnosticScope: 'test-sync-config-inspection',
      warn: syncWarn,
    })).toMatchObject({ hasExternalOverride: false });
    expect(syncWarn).toHaveBeenCalledWith('Codex config inspection failed', {
      code: CODEX_CONFIG_READ_FAILED_CODE,
      scope: 'test-sync-config-inspection',
      stage: 'root-config',
    });
    expect(JSON.stringify(syncWarn.mock.calls)).not.toContain(unreadableHome);
  });

  it('leaves the credential store and forced workspace to the original CLI profile', async () => {
    const home = await makeTempDir();
    const config = [
      'chatgpt_base_url = "http://localhost:3425/backend-api"',
      'cli_auth_credentials_store = "file"',
      'forced_chatgpt_workspace_id = "ws_clean"',
    ].join('\n');
    await fs.writeFile(path.join(home, 'config.toml'), config);
    const overrides = await inspectCodexConfigExternalOverrides(home);
    expect(buildOfficialCodexConfigOverrideArgs(overrides)).toEqual([
      '-c', 'chatgpt_base_url="https://chatgpt.com/backend-api"',
    ]);
    expect(await fs.readFile(path.join(home, 'config.toml'), 'utf8')).toBe(config);
  });

  it('filters third-party route-prefixed slugs while keeping native and openai/chatgpt-prefixed IDs', () => {
    expect(isRoutePrefixedThirdPartyModelId('gpt-6.2-sol')).toBe(false);
    expect(isRoutePrefixedThirdPartyModelId('openai/gpt-6.2-sol')).toBe(false);
    expect(isRoutePrefixedThirdPartyModelId('chatgpt/gpt-6.2-sol')).toBe(false);
    expect(isRoutePrefixedThirdPartyModelId('group/coding')).toBe(true);
    expect(isRoutePrefixedThirdPartyModelId('cindy/claude-opus-4-6')).toBe(true);
    expect(isRoutePrefixedThirdPartyModelId('anthropic/claude-sonnet-4-6')).toBe(true);

    const result = filterOfficialOpenAiCodexModels([
      { id: 'gpt-6.2-sol' },
      { id: 'group/coding' },
      { id: 'cindy/claude-opus-4-6' },
      { id: 'openai/second-model' },
    ]);
    expect(result).toEqual({
      models: [{ id: 'gpt-6.2-sol' }, { id: 'openai/second-model' }],
      rejectedCount: 2,
    });
  });

  it('throttles diagnostic warnings and avoids logging raw paths or URLs', () => {
    const warn = vi.fn();
    const overrides = {
      hasExternalOverride: true,
      externalOpenAiBaseUrl: true,
      externalChatgptBaseUrl: false,
      externalModelCatalog: true,
      externalModelProvider: false,
      hasProfileOverride: false,
    };
    reportCodexExternalConfigOverrideOnce('test-scope', '/Users/secret/codex-home', overrides, warn);
    reportCodexExternalConfigOverrideOnce('test-scope', '/Users/secret/codex-home', overrides, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        code: CODEX_EXTERNAL_CONFIG_OVERRIDE_CODE,
        scope: 'test-scope',
        externalOpenAiBaseUrl: true,
        externalModelCatalog: true,
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/Users/secret');

    reportCodexExternalConfigOverrideOnce(
      'test-scope',
      '/Users/secret/codex-home',
      { ...overrides, hasExternalOverride: false, externalOpenAiBaseUrl: false, externalModelCatalog: false },
      warn,
    );
    reportCodexExternalConfigOverrideOnce('test-scope', '/Users/secret/codex-home', overrides, warn);
    expect(warn).toHaveBeenCalledTimes(2);

    const filterWarn = vi.fn();
    reportCodexNonOfficialModelsFilteredOnce('test-scope', 3, filterWarn);
    reportCodexNonOfficialModelsFilteredOnce('test-scope', 3, filterWarn);
    expect(filterWarn).toHaveBeenCalledTimes(1);
    expect(filterWarn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ code: CODEX_NON_OFFICIAL_MODEL_SLUG_CODE, rejectedCount: 3 }),
    );
  });
});
