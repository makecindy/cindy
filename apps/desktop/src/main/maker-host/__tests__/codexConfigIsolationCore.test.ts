import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOfficialCodexConfigOverrideArgs,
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
  prepareSanitizedCodexProbeHome,
  reportCodexExternalConfigOverrideOnce,
  reportCodexNonOfficialModelsFilteredOnce,
  resetCodexConfigIsolationDiagnosticsForTest,
} from '../codexConfigIsolationCore.js';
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
      cliAuthCredentialsStore: 'file',
      forcedChatgptWorkspaceId: 'ws_123',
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

  it('creates a sanitized probe home copying auth.json without external config overrides or dirty cache', async () => {
    const source = await makeTempDir();
    await fs.writeFile(path.join(source, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-token' } }));
    await fs.writeFile(path.join(source, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'group/coding' }] }));
    await fs.writeFile(path.join(source, 'config.toml'), [
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      'model_catalog_json = "magpie-desktop-models.json"',
      'model_provider = "magpie"',
      'cli_auth_credentials_store = "file"',
      'forced_chatgpt_workspace_id = "ws_clean"',
    ].join('\n'));

    const probe = await prepareSanitizedCodexProbeHome(source);
    try {
      expect(probe.codexHome).not.toBe(source);
      expect(JSON.parse(await fs.readFile(path.join(probe.codexHome, 'auth.json'), 'utf8'))).toEqual({
        tokens: { access_token: 'fixture-token' },
      });
      const probeConfig = await fs.readFile(path.join(probe.codexHome, 'config.toml'), 'utf8');
      expect(probeConfig).not.toContain('openai_base_url');
      expect(probeConfig).not.toContain('model_catalog_json');
      expect(probeConfig).not.toContain('model_provider');
      expect(probeConfig).toContain('cli_auth_credentials_store = "file"');
      expect(probeConfig).toContain('forced_chatgpt_workspace_id = "ws_clean"');
      expect(await probe.readModelsCache()).toBeNull();
      await fs.writeFile(path.join(probe.codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }));
      expect(await probe.readModelsCache()).toEqual({ models: [{ slug: 'gpt-6.2-sol' }] });
    } finally {
      await probe.cleanup();
    }
    await expect(fs.stat(probe.codexHome)).rejects.toMatchObject({ code: 'ENOENT' });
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
