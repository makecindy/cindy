import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { app } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AgentRuntimeConfig } from '@cindy/maker-core';

vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [],
  cindyManagedSkillRoots: async () => [],
}));
vi.mock('../model-discovery/xai.js', () => ({ discardXaiModelsDiskCache: vi.fn(async () => {}) }));
vi.mock('../../mcp-integrations/piEnvironment.desktop.js', () => ({
  getPiExtraSpawnConfig: async () => ({ mcpBridge: null, mcpEnv: {} }),
}));
vi.mock('../auth-adapters.js', () => ({ desktopCodexAuthAdapter: {}, readClaudeApiKey: () => 'test-key' }));
vi.mock('../anthropic-compat-proxy-host.js', () => ({
  getClaudeEndpoint: () => 'http://127.0.0.1:9',
  isAnthropicCompatProxyHandleReady: () => true,
  resolveClaudeAgentEndpoint: async () => 'http://127.0.0.1:9',
}));
vi.mock('../grok-oauth-login.desktop.js', () => ({ hasGrokOAuthLogin: () => false }));
vi.mock('../custom-provider-header-secrets.js', () => ({ listCustomProvidersWithSecureHeaders: async () => [] }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: () => null }));
vi.mock('../pi-proxy-session-auth.js', () => ({ registerPiProxySession: () => undefined }));
vi.mock('../../agent-binaries/index.js', () => ({
  getReadyBinaryPath: () => '/nonexistent/parity-pi',
  getCachedBinaryStatus: () => ({ binaryReady: false }),
}));

const ALLOWED_DIFFERENCES = new Set<string>();
const PROXY_ENDPOINT = 'http://127.0.0.1:9';

type Config = AgentRuntimeConfig & Record<PropertyKey, unknown>;

const FLAG_CONTEXTS = (['local', 'remote'] as const).flatMap((spawnMode) =>
  [undefined, 'gateway-key', 'oauth-bearer', 'provider-oauth'].flatMap((credentialMode) =>
    [undefined, 'xd', 'anthropic', 'openai', 'custom-fixture'].map((sessionProviderId) => ({
      spawnMode,
      credentialMode,
      sessionProviderId,
    })),
  ),
);
const SUBAGENT_ROUTES = [undefined, null, 'xd', 'anthropic', 'openai'].flatMap((providerId) =>
  [undefined, 'gateway-key', 'oauth-bearer'].map((credentialMode) => [providerId, credentialMode] as const),
);
const CONTEXT_ASSESSMENTS = [[1_000, 200_000], [180_000, 200_000], [250_000, 200_000], [90_000, 128_000]] as const;

async function observe(config: Config): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(config)) {
    const name = String(key);
    const value = config[key];
    if (typeof value !== 'function') {
      out[name] = value;
      continue;
    }
    switch (name) {
      case 'readNativeMemoryEnabled':
        out[name] = (value as () => boolean | undefined)();
        break;
      case 'resolveLocalEndpoint':
        out[name] = await (value as () => Promise<string>)();
        break;
      case 'behaviorFlags':
      case 'resolveClaudeToolSearch':
      case 'resolveClaudeArtifact':
        out[name] = await Promise.all(FLAG_CONTEXTS.map((ctx) => (value as (c: unknown) => unknown)(ctx)));
        break;
      case 'taskShellEnv':
        out[name] = (value as (c: unknown) => unknown)({ sessionId: 'parity-task' });
        break;
      case 'shouldHandoffAfterContextAssessment':
        out[name] = CONTEXT_ASSESSMENTS.map(([tokens, window]) => (value as (a: number, b: number) => unknown)(tokens, window));
        break;
      case 'subagentModelForRoute':
        out[name] = SUBAGENT_ROUTES.map(([providerId, mode]) => (value as (p: unknown, m: unknown) => unknown)(providerId, mode));
        break;
      default:
        throw new Error(`runtimeConfig function "${name}" has no comparison inputs; add them here`);
    }
  }
  return out;
}

async function compare(kind: string, desktop: Config, host: Config): Promise<void> {
  const d = await observe(desktop);
  const { readNativeMemoryEnabled, ...h } = await observe(host);
  expect(readNativeMemoryEnabled, kind + '.readNativeMemoryEnabled').toBe(
    Boolean(d.memoryEnabled && (kind === 'pi' || !d.makerMemoryEnabled)),
  );
  expect(Object.keys(h).sort(), `${kind}: field set`).toEqual(Object.keys(d).sort());
  const differing = Object.keys(d).filter((key) => JSON.stringify(d[key]) !== JSON.stringify(h[key]));
  expect(differing.filter((key) => !ALLOWED_DIFFERENCES.has(key)), `${kind}: unexpected differences`).toEqual([]);
  for (const key of Object.keys(d)) {
    if (!ALLOWED_DIFFERENCES.has(key)) expect(h[key], `${kind}.${key}`).toEqual(d[key]);
  }
}

describe('Host runtime config parity with the desktop assembly', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'host-runtime-config-parity-'));
  let desktop: { claude: Config; codex: Config; pi: Config };
  let host: { claude: Config; codex: Config; pi: Config };

  beforeAll(async () => {
    const { commitVolatileAppSession } = await import('../../appSessionState.js');
    commitVolatileAppSession('local');
    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import('../runtime-configs.js');
    const { getClaudeEndpoint, resolveClaudeAgentEndpoint } = await import('../anthropic-compat-proxy-host.js');
    const { buildPiAgent } = await import('../pi-host.js');
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const piAgent = buildPiAgent({ logger } as never) as unknown as { deps: { runtimeConfig: Config } } | null;
    if (!piAgent) throw new Error('desktop PiAgent was not built');
    desktop = {
      claude: buildDesktopClaudeRuntimeConfig(getClaudeEndpoint, resolveClaudeAgentEndpoint) as Config,
      codex: desktopCodexRuntimeConfig as Config,
      pi: piAgent.deps.runtimeConfig,
    };

    const hostRuntime = '../../../../../host/src/agent/runtime.ts';
    const { createHostAgentGraph } = (await import(/* @vite-ignore */ hostRuntime)) as {
      createHostAgentGraph(options: Record<string, unknown>): Record<'agent' | 'codex' | 'pi', unknown>;
    };
    const graph = createHostAgentGraph({
      userDataDir: app.getPath('userData'),
      gateway: { endpoint: 'https://gateway.test/v1', credential: 'fixture-key' },
      binaryPath: () => path.join(root, 'claude'),
      codexBinaryPath: () => path.join(root, 'codex'),
      piBinaryPath: path.join(root, 'pi'),
      claudeProxy: { endpoint: () => PROXY_ENDPOINT, isReady: () => true, inboundSecret: () => 'fixture-secret',
        resolveAgentEndpoint: async () => PROXY_ENDPOINT,
        registerPiProxySession: () => () => {}, closeSession() {} },
      mcpRuntime: { codexDeps: {}, piDeps: {}, getActiveCodexBridgeServerNames: () => [] } as never,
      mcpProviders: [],
      storage: {} as never,
      providerConfig: {
        grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
        list: async () => [],
        readKey: () => null,
        oauth: { readCachedGenericOAuthAccessToken: () => null },
        codexAccounts: {
          setCodexAccountRetirement: () => {},
          isCodexAccountProvider: () => false,
          codexAccountState: () => ({ authenticated: false }),
        },
      } as never,
    });
    host = {
      claude: (graph.agent as unknown as { deps: { runtimeConfig: Config } }).deps.runtimeConfig,
      codex: (graph.codex as unknown as { deps: { runtimeConfig: Config } }).deps.runtimeConfig,
      pi: (graph.pi as unknown as { deps: { runtimeConfig: Config } }).deps.runtimeConfig,
    };
  }, 120_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('the product prompts are identical, character for character', () => {
    for (const kind of ['claude', 'codex', 'pi'] as const) {
      expect(typeof host[kind].systemPrompt).toBe('string');
      expect(host[kind].systemPrompt, `${kind} systemPrompt`).toBe(desktop[kind].systemPrompt);
      expect(host[kind].answerDeliveryPrompt, `${kind} answerDeliveryPrompt`).toBe(desktop[kind].answerDeliveryPrompt);
    }
    expect(host.claude.systemPrompt).toContain('You are Cindy');
  });

  it('every field matches under the default settings; only the listed fields may differ', async () => {
    await compare('claude', desktop.claude, host.claude);
    await compare('codex', desktop.codex, host.codex);
    await compare('pi', desktop.pi, host.pi);
  });

  it('both read the same user settings at the moment of use', async () => {
    const { writeMemorySetting } = await import('../memory-settings-store.js');
    const { writeSubagentModelSettingsPatch } = await import('../subagent-model-settings-store.js');
    const { writeAgentResourceSetting } = await import('../agent-resource-settings-store.js');
    writeMemorySetting('maker', true);
    writeMemorySetting('claudeCode', false);
    writeMemorySetting('codex', false);
    writeSubagentModelSettingsPatch({ claudeCode: 'claude-sonnet-4-5' });
    writeAgentResourceSetting('capToolchainThreads', false);
    await compare('claude', desktop.claude, host.claude);
    await compare('codex', desktop.codex, host.codex);
    await compare('pi', desktop.pi, host.pi);
    writeAgentResourceSetting('capToolchainThreads', true);
    writeMemorySetting('maker', false);
    writeMemorySetting('codex', false);
    await compare('claude', desktop.claude, host.claude);
    await compare('codex', desktop.codex, host.codex);
    await compare('pi', desktop.pi, host.pi);
  });

  it('Claude and Pi reach the loopback proxy on both sides, never the gateway directly', () => {
    for (const config of [desktop.claude, host.claude, desktop.pi, host.pi]) {
      expect(config.endpoint).toBe(PROXY_ENDPOINT);
      expect(new URL(String(config.endpoint)).hostname).toBe('127.0.0.1');
    }
    expect('endpoint' in desktop.codex).toBe(false);
    expect('endpoint' in host.codex).toBe(false);
  });
});
