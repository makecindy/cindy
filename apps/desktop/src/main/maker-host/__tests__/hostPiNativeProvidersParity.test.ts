import { configureOwnerContext } from '../../ownerContext.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentDeps } from '@cindy/maker-core';
import { mergeDiscoveredRuntimeModels, piSupportedEfforts } from '@cindy/model-providers';
import { getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  userDataDir: '', home: '', dataOwnerId: 'owner-a' as string | null,
  gatewayKey: 'sk-xd-gateway' as string | null,
  proxyReady: true,
  piBinary: '',
  grok: new Set<string>(['xai']),
  customs: [] as unknown[],
  keys: new Map<string, string>(),
  globalSkillRefreshes: 0,
  localRuntimeStarts: 0,
}));

vi.mock('../../userDataPath.js', async (original) => ({
  ...(await original<typeof import('../../userDataPath.js')>()),
  getUserDataDir: () => h.userDataDir,
  userDataPath: (...parts: string[]) => path.join(h.userDataDir, ...parts),
  configureUserDataDir: () => {},
}));
configureOwnerContext({
  read: () => ({ dataOwnerId: h.dataOwnerId, generation: 1, boundaryPending: false }),
  fallbackBaseDir: () => h.userDataDir,
});
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, getAppPath: () => h.userDataDir, isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../managed-skills.js', () => ({ listCindyManagedSkills: async () => [], cindyManagedSkillRoots: async () => [] }));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    getActiveAppSession: () => ({ mode: 'cloud' as const, dataOwnerId: h.dataOwnerId, generation: 1 }),
    activeOwnerScopeKey: () => `cloud:${h.dataOwnerId}:1`,
    isAppSessionBoundaryPending: () => false,
  };
});
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../../secrets/providerSecretStore.js', async (original) => ({
  ...(await original<typeof import('../../secrets/providerSecretStore.js')>()),
  getProviderSecretStore: () => ({ get: () => h.gatewayKey, remove: () => ({ success: true }) }),
  readCustomProviderKey: (id: string) => h.keys.get(id) ?? null,
}));
vi.mock('../grok-oauth-login.desktop.js', async (original) => ({
  ...(await original<typeof import('../grok-oauth-login.desktop.js')>()),
  hasGrokOAuthLogin: (id = 'xai') => h.grok.has(id),
  grokAccountIdentity: (id = 'xai') => (h.grok.has(id) ? `${id}@example.test` : undefined),
}));
vi.mock('../custom-provider-header-secrets.js', async (original) => ({
  ...(await original<typeof import('../custom-provider-header-secrets.js')>()),
  listCustomProvidersWithSecureHeaders: async () => h.customs,
}));
vi.mock('../anthropic-compat-proxy-host.js', async (original) => ({
  ...(await original<typeof import('../anthropic-compat-proxy-host.js')>()),
  getClaudeEndpoint: () => 'http://127.0.0.1:18765',
  isAnthropicCompatProxyHandleReady: () => h.proxyReady,
  ensureAnthropicCompatProxyReady: async () => {},
}));
vi.mock('../../agent-binaries/index.js', async (original) => ({
  ...(await original<typeof import('../../agent-binaries/index.js')>()),
  getReadyBinaryPath: (kind: string) => (kind === 'pi' ? h.piBinary : null),
}));
vi.mock('../../local-model-runtime/preflight.js', () => ({
  ensureManagedOllamaReadyForSession: async () => { h.localRuntimeStarts += 1; },
}));

import { desktopClaudeAuthAdapter } from '../auth-adapters.js';
import { resolvePiNativeProviders, resolvePiCindyGatewayModelApi, resolvePiCindyGatewayModelSpec } from '../pi-host.js';
import { getActiveCatalog, getBaseOfficialCatalog, setActiveCatalog, setCustomProviderConfigs, setLocalCatalogOverrides } from '../active-catalog.js';
import { EMPTY_MODEL_CATALOG_OVERRIDES, sanitizeModelCatalogOverrides } from '../model-plane/localCatalogOverrides.js';
import { configureSessionModelInterfaceStorage, sessionModelInterface } from '../session-model-interface.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp.js';
import { canSetReasoning, type ReasoningOverride } from '../../../shared/modelReasoningOverride.js';

type Resolve = NonNullable<AgentDeps['resolvePiNativeProviders']>;
type HostPiDeps = Pick<AgentDeps, 'resolvePiNativeProviders' | 'resolvePiGatewayModelApi' | 'resolvePiGatewayModelSpec'>;
let host: HostPiDeps;
let restoreCatalog: (() => void) | undefined;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-pi-native-parity-'));
const probeLog = path.join(root, 'probe.log');
const probeFail = path.join(root, 'probe-fail');

function writeFakePi(file: string): void {
  const models = [
    { provider: 'openai-codex', id: 'gpt-5.6-sol', api: 'openai-codex-responses', contextWindow: 272000, maxTokens: 128000, compat: { supportsStrictTools: true } },
    { provider: 'xai', id: 'grok-4.6', api: 'openai-responses', reasoning: true, contextWindow: 256000 },
    { provider: 'anthropic', id: 'claude-sonnet-4-5', api: 'anthropic-messages', compat: { supportsStrictTools: true, supportsMidConvoSystemMessages: true } },
  ];
  fs.writeFileSync(file, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(`${file}.cjs`, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(probeLog)}, process.argv.slice(2).join(' ') + '\\n');
if (fs.existsSync(${JSON.stringify(probeFail)})) process.exit(3);
const models = ${JSON.stringify(models)};
if (process.argv.includes('--list-models')) {
  process.stdout.write('provider model\\n' + models.map(m => m.provider + ' ' + m.id).join('\\n') + '\\n');
  process.exit(0);
}
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({ type: 'response', command: 'get_available_models', success: true, data: { models } }) + '\\n');
});
`);
}
const probes = () => (fs.existsSync(probeLog) ? fs.readFileSync(probeLog, 'utf8').split('\n').filter(Boolean) : []);

beforeAll(async () => {
  h.home = path.join(root, 'home');
  fs.mkdirSync(h.home);
  vi.spyOn(os, 'homedir').mockReturnValue(h.home);
  h.userDataDir = path.join(root, 'user-data');
  fs.mkdirSync(path.join(h.userDataDir, 'codex-home'), { recursive: true });
  h.piBinary = path.join(root, 'pi-bin', 'pi');
  fs.mkdirSync(path.dirname(h.piBinary));
  writeFakePi(h.piBinary);
  configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
  vi.spyOn(desktopClaudeAuthAdapter, 'ensureSharedGlobalSkills').mockImplementation(async () => { h.globalSkillRefreshes += 1; });
  const previous = getActiveCatalog();
  setActiveCatalog(previous);
  restoreCatalog = () => setActiveCatalog(previous);
  const piRuntime = (models: Array<Record<string, unknown>>) => ({ baseUrl: 'https://byom.example.test/v1', wireProtocol: 'openai-chat', models });
  h.customs = [
    { id: 'cprov-key', name: 'Keyed', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime([{ id: 'm', contextWindow: 8192 }]) } },
    { id: 'cprov-nokey', name: 'Unkeyed', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime([{ id: 'm' }]) } },
    { id: 'cprov-none', name: 'Keyless', auth: { method: 'none' }, runtimes: { pi: piRuntime([{ id: 'm' }]) } },
    { id: 'cprov-routes', name: 'Routes', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime([
      { id: 'r', route: { baseUrl: 'https://alt.example.test/v1', wireProtocol: 'anthropic-messages' } },
    ]) } },
    { id: 'openai-codex', name: 'Same id as a Pi bundled provider', auth: { method: 'apiKey' }, runtimes: { pi: piRuntime([{ id: 'm' }]) } },
  ];
  h.keys.set('cprov-key', 'fixture-byom-key');
  h.keys.set('cprov-routes', 'fixture-routes-key');
  h.keys.set('openai-codex', 'fixture-collision-key');

  const providerConfigModule = '../../../../../host/src/agent/provider-config.ts';
  const runtimeModule = '../../../../../host/src/agent/runtime.ts';
  const mcpModule = '../../../../../host/src/agent/mcp-runtime.ts';
  const claudeAuthModule = '../../../../../host/src/agent/claude-auth.mjs';
  const { createHostCodexAccounts } = (await import(/* @vite-ignore */ providerConfigModule)) as {
    createHostCodexAccounts(options: Record<string, unknown>, scope: Record<string, unknown>): unknown;
  };
  const { createHostAgentGraph } = (await import(/* @vite-ignore */ runtimeModule)) as {
    createHostAgentGraph(options: Record<string, unknown>): { pi: { deps: HostPiDeps } };
  };
  const { createHostMcpRuntime } = (await import(/* @vite-ignore */ mcpModule)) as {
    createHostMcpRuntime(ports: Record<string, unknown>): unknown;
  };
  const { configureHostOwner } = (await import(/* @vite-ignore */ claudeAuthModule)) as {
    configureHostOwner(input: Record<string, unknown>): void;
  };
  configureHostOwner({ userDataDir: h.userDataDir, ownerId: 'owner-a' });
  const harnessRoot = path.join(root, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const graph = createHostAgentGraph({
    userDataDir: h.userDataDir, harnessRoot,
    gateway: { endpoint: 'https://gateway.test', get credential() { return h.gatewayKey; } },
    binaryPath: () => path.join(root, 'claude'), codexBinaryPath: () => path.join(root, 'codex'), piBinaryPath: h.piBinary,
    mcpRuntime: createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null }), mcpProviders: [], storage: {},
    claudeProxy: {
      endpoint: () => 'http://127.0.0.1:18765', isReady: () => h.proxyReady, inboundSecret: () => 'fixture-inbound',
      registerPiProxySession: () => {}, closeSession: () => {},
    },
    providerConfig: {
      grok: { hasGrokOAuthLogin: (id = 'xai') => h.grok.has(id), grokAccountIdentity: (id = 'xai') => (h.grok.has(id) ? `${id}@example.test` : undefined) },
      list: async () => h.customs,
      readKey: (id: string) => h.keys.get(id) ?? null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: createHostCodexAccounts({ profileDir: h.userDataDir, getCodexBinary: () => null },
        { owner: 'cloud:owner-a:1', check: () => {}, closed: () => false }),
      publicViews: async () => [],
    },
  });
  host = graph.pi.deps;
});

afterAll(() => {
  restoreCatalog?.();
  vi.restoreAllMocks();
  expect(fs.readdirSync(h.home)).toEqual([]);
  fs.rmSync(root, { recursive: true, force: true });
});

const settle = (promise: Promise<unknown>) => promise.then(
  value => ({ result: value }),
  (error: Error) => ({ thrown: `${error.constructor.name}: ${error.message}` }),
);

type Input = Parameters<Resolve>[0];
const workingDir = () => path.join(root, 'work');
const inputs: Array<{ name: string; ctx: () => Input; proxyReady?: boolean }> = [
  { name: 'gateway', ctx: () => ({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' }) },
  { name: 'gateway, no provider', ctx: () => ({ workingDir: workingDir(), model: 'claude-sonnet-4-5' }) },
  { name: 'ChatGPT subscription', ctx: () => ({ workingDir: workingDir(), providerId: 'openai', model: 'chatgpt/gpt-5.6-sol' }) },
  { name: 'ChatGPT subscription, resumed retired profile', ctx: () => ({
    workingDir: workingDir(), sessionId: 'session-resume', resumeSessionId: 'native-resume', providerId: 'openai', model: 'chatgpt/gpt-5.6-sol[1m]',
  }) },
  { name: 'SuperGrok', ctx: () => ({ workingDir: workingDir(), providerId: 'xai', model: 'grok-4.6' }) },
  { name: 'SuperGrok, resumed historical model', ctx: () => ({ workingDir: workingDir(), providerId: 'xai', model: 'xai/grok-legacy', resumeSessionId: 'native-resume' }) },
  { name: 'custom provider, session-pinned interface', ctx: () => ({ workingDir: workingDir(), sessionId: 'session-custom', providerId: 'cprov-routes', model: 'r' }) },
  { name: 'custom provider, preview', ctx: () => ({ workingDir: workingDir(), sessionId: 'session-custom', providerId: 'cprov-key', model: 'm', purpose: 'preview' }) },
  { name: 'remote session', ctx: () => ({ workingDir: workingDir(), remoteHostId: 'ssh-host', providerId: 'cprov-key', model: 'm' }) },
  { name: 'managed Ollama', ctx: () => ({ workingDir: workingDir(), providerId: MANAGED_OLLAMA_PROVIDER_ID, model: 'qwen3:8b' }) },
  { name: 'managed llama.cpp', ctx: () => ({ workingDir: workingDir(), providerId: MANAGED_LLAMACPP_PROVIDER_ID, model: 'local' }) },
  { name: 'gateway, proxy not ready', proxyReady: false, ctx: () => ({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' }) },
  { name: 'SuperGrok, proxy not ready', proxyReady: false, ctx: () => ({ workingDir: workingDir(), providerId: 'xai', model: 'grok-4.6' }) },
];

const local = ['openai-codex:12', 'xai:5', 'cprov-key:1', 'cprov-none:1', 'cprov-routes:1', 'cindy-byom-openai-codex:1'];
const EXPECTED_SHAPES: Record<string, string[] | string> = {
  gateway: local, 'gateway, no provider': local, 'ChatGPT subscription': local,
  'ChatGPT subscription, resumed retired profile': local, SuperGrok: local, 'SuperGrok, resumed historical model': local,
  'custom provider, session-pinned interface': local, 'custom provider, preview': local,
  'remote session': ['cprov-key:1', 'cprov-none:1', 'cprov-routes:1', 'cindy-byom-openai-codex:1', 'cindy-byom-xai:5'],
  'managed Ollama': local, 'managed llama.cpp': local,
  'gateway, proxy not ready': 'PiNativeProviderProxyNotReadyError: Pi model route requires the local compatibility proxy, but it is not ready',
  'SuperGrok, proxy not ready': 'PiNativeProviderProxyNotReadyError: SuperGrok Pi provider unavailable: local compatibility proxy is not ready',
};
const shape = (outcome: { result: unknown } | { thrown: string }) => ('result' in outcome
  ? (outcome.result as { providers: Array<{ id: string; models: unknown[] }> }).providers.map(p => `${p.id}:${p.models.length}`)
  : outcome.thrown);

const ALLOWED_DIFFERENCES: Record<string, { desktop: 'result'; host: string }> = {
  'managed Ollama': { desktop: 'result', host: 'Error: [LOCAL_OLLAMA_NOT_READY] Local model service is not ready (absent). Open Settings → Model Providers → Ollama.' },
  'managed llama.cpp': { desktop: 'result', host: 'Error: [LOCAL_LLAMACPP_NOT_READY] Reconnect llama.cpp in Settings → Model Providers.' },
};

const fakePiRuns = process.platform !== 'win32';

describe('Host and desktop Pi native providers', () => {
  it.skipIf(!fakePiRuns)('report a failed probe as null without caching it, then probe again', async () => {
    fs.writeFileSync(probeFail, '');
    const first = await settle(host.resolvePiNativeProviders!({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' }));
    expect(first).toHaveProperty('result');
    expect(probes()).toEqual(['--list-models']);
    expect(resolvePiCindyGatewayModelSpec('xd', 'grok-4.6', { remote: false, runtimeBinaryPath: h.piBinary })).toBeUndefined();
    fs.rmSync(probeFail);
    await host.resolvePiNativeProviders!({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' });
    expect(probes()).toEqual(['--list-models', '--list-models', expect.stringContaining('--mode rpc')]);
  });

  it('give the same providers and env for the same inputs, differing only where allowed', async () => {
    const differences: Record<string, unknown> = {};
    const shapes: Record<string, unknown> = {};
    let compared = 0;
    for (const input of inputs) {
      h.proxyReady = input.proxyReady ?? true;
      const desktop = await settle(resolvePiNativeProviders(input.ctx()));
      const hostResult = await settle(host.resolvePiNativeProviders!(input.ctx()));
      compared += 1;
      shapes[input.name] = shape(desktop);
      if (JSON.stringify(desktop) === JSON.stringify(hostResult)) continue;
      differences[input.name] = {
        desktop: 'result' in desktop ? 'result' : desktop.thrown,
        host: 'result' in hostResult ? 'result' : hostResult.thrown,
      };
    }
    h.proxyReady = true;
    expect(compared).toBe(inputs.length);
    expect(differences).toEqual(ALLOWED_DIFFERENCES);
    expect(shapes).toEqual(EXPECTED_SHAPES);
    if (fakePiRuns) expect(probes().filter(line => line === '--list-models')).toHaveLength(2);
  });

  it.each([undefined, 'vllm'])('applies a fixed thinking budget per custom chat model (preset %s)', async catalogPresetId => {
    const cfg = {
      id: 'local-reasoner', name: 'Local', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId, wireProtocol: 'openai-chat' as const, baseUrl: 'http://127.0.0.1/v1',
        models: [
          ...['qwen/test', 'sibling', 'responses', 'omit'].map(id => ({
            id, name: id, ...(id === 'responses' ? { piApi: 'openai-responses' as const } : {}),
            reasoning: true, reasoningEfforts: ['low' as const, 'medium' as const, 'high' as const],
          })),
          { id: 'disabled', name: 'disabled', reasoning: false },
          { id: 'unknown', name: 'unknown' },
          { id: 'no-levels', name: 'no-levels', reasoning: true },
        ],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (resumeSessionId?: string) => {
      const ctx = { workingDir: workingDir(), providerId: cfg.id, model: 'qwen/test', resumeSessionId };
      const desktop = (await resolvePiNativeProviders(ctx)).providers.find(p => p.id === cfg.id)!;
      const remote = await host.resolvePiNativeProviders!(ctx);
      expect(remote?.providers.find(p => p.id === cfg.id)).toEqual(desktop);
      return desktop;
    };
    const request = async (provider: Awaited<ReturnType<typeof resolve>>, reasoning?: 'low' | 'medium' | 'high', id = 'qwen/test') => {
      const spec = provider.models.find(model => model.id === id)!;
      expect(spec.api ?? provider.api).toBe('openai-completions');
      const model: Model<'openai-completions'> = {
        ...spec, api: 'openai-completions', provider: provider.id, name: spec.id, baseUrl: provider.baseUrl,
        reasoning: spec.reasoning!, contextWindow: spec.contextWindow!, input: ['text'], maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const requests: Request[] = [];
      const reply = await streamSimple(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
        reasoning, apiKey: 'fixture', fetch: async (input, init) => {
          requests.push(new Request(input, init));
          return new Response('data: {"choices":[{"index":0,"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } });
        },
      }).result();
      expect(reply.content).toMatchObject([{ type: 'text', text: 'answer' }]);
      expect(requests).toHaveLength(1);
      expect(new URL(requests[0]!.url).pathname).toBe('/v1/chat/completions');
      const body = await requests[0]!.json();
      expect(body.reasoning_effort).toBe(reasoning);
      return body;
    };
    try {
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
      const patch = { perAgent: { pi: { thinkingTokenBudget: 512 } } };
      setLocalCatalogOverrides(sanitizeModelCatalogOverrides({ version: 1, patches: {
        'local-reasoner:qwen/test': patch, 'local-reasoner:disabled': patch, 'local-reasoner:responses': patch,
        'local-reasoner:unknown': patch, 'local-reasoner:no-levels': patch,
        'local-reasoner:omit': { perAgent: { pi: { thinkingTokenBudget: 512, reasoningOverride: 'omit' } } },
      } }).overrides);
      const provider = await resolve();
      for (const reasoning of ['low', 'medium', 'high'] as const) {
        expect(await request(provider, reasoning)).toHaveProperty('thinking_token_budget', 512);
      }
      for (const id of ['sibling', 'disabled', 'responses']) {
        const other = provider.models.find(model => model.id === id)!;
        expect(other.samplingParams ?? {}).not.toHaveProperty('thinking_token_budget');
      }
      for (const id of ['unknown', 'no-levels', 'omit']) {
        expect.soft(await request(provider, undefined, id), id).toHaveProperty('thinking_token_budget', 512);
      }
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      const resumed = await resolve('native-resume');
      const reset = await request(resumed, 'medium');
      if (catalogPresetId) expect(reset.thinking_token_budget).toBe(8192);
      else expect(reset).not.toHaveProperty('thinking_token_budget');
      for (const id of ['unknown', 'no-levels']) {
        expect(await request(resumed, undefined, id)).not.toHaveProperty('thinking_token_budget');
      }
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('applies current reasoning settings to new and resumed Pi sessions on both launchers', async () => {
    const model = 'fixture-unknown';
    const cfg = {
      id: 'token-plan', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: model, name: model, discoveredMetadata: {} }],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (sessionId: string, resumeSessionId?: string, remoteHostId?: string) => {
      const ctx = { workingDir: workingDir(), sessionId, resumeSessionId, remoteHostId, providerId: cfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === cfg.id)!.models[0];
      expect(hostResult?.providers.find(p => p.id === cfg.id)?.models[0]).toEqual(native);
      return native;
    };
    const override = (reasoningOverride: ReasoningOverride) =>
      setLocalCatalogOverrides({ ...EMPTY_MODEL_CATALOG_OVERRIDES, patches: {
        [cfg.id + ':' + model]: { perAgent: { pi: { reasoningOverride } } },
      } });
    try {
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
      const automatic = await resolve('existing');
      expect(automatic.reasoning).toBe(false);
      override('low-medium-high');
      const catalog = getActiveCatalog().providers.find(p => p.id === cfg.id)!.models.pi![0];
      expect(catalog.selectedInterface?.defaults.efforts).toEqual([]);
      expect(catalog).toMatchObject({ efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      const resumed = await resolve('existing', 'native-resume');
      expect(await resolve('new')).toEqual(resumed);
      expect(await resolve('remote', undefined, 'ssh-host')).toEqual(resumed);
      const piModel: Model<'openai-completions'> = {
        ...resumed, api: 'openai-completions', provider: cfg.id, name: model, baseUrl: cfg.runtimes.pi.baseUrl,
        reasoning: resumed.reasoning!, contextWindow: resumed.contextWindow!, input: ['text'], maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      expect(getSupportedThinkingLevels(piModel)).toEqual(['off', ...catalog.efforts]);
      const requests: unknown[] = [];
      await streamSimple(piModel, { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] }, {
        reasoning: 'medium', apiKey: 'fixture', fetch: async (input, init) => {
          requests.push(await new Request(input, init).json());
          return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        },
      }).result();
      expect(requests).toMatchObject([{ model, reasoning_effort: 'medium' }]);
      override('low-high');
      expect(await resolve('existing', 'native-resume')).toMatchObject({
        reasoning: true, thinkingLevelMap: { low: 'low', medium: null, high: 'high' },
      });
      override('omit');
      expect((await resolve('existing', 'native-resume')).reasoning).toBe(false);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      expect(await resolve('new', 'native-resume')).toEqual(automatic);
      override('low-medium-high');
      setCustomProviderConfigs([{ ...cfg, runtimes: { pi: { ...cfg.runtimes.pi, models: [
        { id: model, name: model, discoveredMetadata: { supportsReasoning: false, efforts: [] } },
      ] } } }]);
      expect((await resolve('existing', 'native-resume')).reasoning).toBe(false);
      const registry = structuredClone(base.modelRegistry!);
      registry.interfaceProfiles!.find(p => p.id === catalog.selectedInterface!.profileId)!.retired = true;
      setActiveCatalog({ ...base, modelRegistry: registry });
      const ctx = { workingDir: workingDir(), providerId: cfg.id, model, sessionId: 'existing', resumeSessionId: 'native-resume' };
      await expect(resolvePiNativeProviders(ctx)).rejects.toThrow('MODEL_INTERFACE_RETIRED');
      await expect(host.resolvePiNativeProviders!(ctx)).rejects.toThrow('MODEL_INTERFACE_RETIRED');
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('ignores stale pinned supportsReasoning=false once discovery clears it and manual efforts are set', async () => {
    const model = 'unlisted-bailian-reasoning-model';
    const initialCfg = {
      id: 'token-plan-stale-pin', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: model, name: model, discoveredMetadata: { supportsReasoning: false, efforts: [] } }],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (
      sessionId: string,
      resumeSessionId?: string,
      purpose?: 'preview' | 'live-refresh',
    ) => {
      const ctx = { workingDir: workingDir(), sessionId, resumeSessionId, purpose, providerId: initialCfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === initialCfg.id)!.models[0];
      expect(hostResult?.providers.find(p => p.id === initialCfg.id)?.models[0]).toEqual(native);
      return native;
    };
    const override = (reasoningOverride: ReasoningOverride) =>
      setLocalCatalogOverrides({ ...EMPTY_MODEL_CATALOG_OVERRIDES, patches: {
        [initialCfg.id + ':' + model]: { perAgent: { pi: { reasoningOverride } } },
      } });
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      h.customs = [initialCfg];
      setCustomProviderConfigs([initialCfg]);
      const pinned = await resolve('stale-existing');
      expect(pinned.reasoning).toBe(false);
      expect(piSupportedEfforts(pinned)).toEqual([]);

      const refreshedModels = mergeDiscoveredRuntimeModels(
        initialCfg.runtimes.pi.models,
        [{ id: model, name: model, discoveredMetadata: {} }],
      );
      const refreshedCfg = { ...initialCfg, runtimes: { pi: { ...initialCfg.runtimes.pi, models: refreshedModels } } };
      h.customs = [refreshedCfg];
      setCustomProviderConfigs([refreshedCfg]);
      const beforeOverride = getActiveCatalog().providers.find(p => p.id === initialCfg.id)!.models.pi![0];
      expect(canSetReasoning(beforeOverride, 'low-medium-high')).toBe(true);

      override('low-medium-high');
      const catalog = getActiveCatalog().providers.find(p => p.id === initialCfg.id)!.models.pi![0];
      expect(catalog).toMatchObject({ efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });

      const preview = await resolve('stale-existing', 'native-resume', 'preview');
      const liveRefresh = await resolve('stale-existing', 'native-resume', 'live-refresh');
      const resumed = await resolve('stale-existing', 'native-resume');
      const fresh = await resolve('stale-new');
      for (const native of [preview, liveRefresh, resumed, fresh]) {
        expect(native).toMatchObject({
          reasoning: true,
          thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' },
        });
        expect(piSupportedEfforts(native)).toEqual(['low', 'medium', 'high']);
      }

      override('low-high');
      const twoLevels = await resolve('stale-existing', 'native-resume', 'live-refresh');
      expect(twoLevels).toMatchObject({
        reasoning: true,
        thinkingLevelMap: { low: 'low', medium: null, high: 'high' },
      });
      expect(piSupportedEfforts(twoLevels)).toEqual(['low', 'high']);

      h.customs = [initialCfg];
      setCustomProviderConfigs([initialCfg]);
      const disabledAgain = await resolve('stale-existing', 'native-resume', 'live-refresh');
      expect(disabledAgain.reasoning).toBe(false);
      expect(piSupportedEfforts(disabledAgain)).toEqual([]);

      h.customs = [refreshedCfg];
      setCustomProviderConfigs([refreshedCfg]);
      override('low-medium-high');
      const registry = structuredClone(base.modelRegistry!);
      const profileId = catalog.selectedInterface!.profileId;
      const profile = registry.interfaceProfiles!.find(p => p.id === profileId)!;
      profile.defaults = { ...profile.defaults, supportsReasoning: false };
      const restrictedPin = sessionModelInterface(
        'stale-existing', initialCfg.id, 'pi', catalog, registry, undefined, { pinnedOnly: true },
      );
      expect(restrictedPin?.defaults.supportsReasoning).toBe(false);
      setActiveCatalog({ ...base, modelRegistry: registry });
      const restricted = await resolve('stale-existing', 'native-resume', 'live-refresh');
      expect(restricted.reasoning).toBe(false);
      expect(piSupportedEfforts(restricted)).toEqual([]);

      setActiveCatalog(base);
      const pinAfter = sessionModelInterface(
        'stale-existing', initialCfg.id, 'pi',
        getActiveCatalog().providers.find(p => p.id === initialCfg.id)!.models.pi![0],
        base.modelRegistry, undefined, { pinnedOnly: true },
      );
      expect(pinAfter?.defaults.supportsReasoning).toBeUndefined();
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      const reset = await resolve('stale-existing', 'native-resume', 'live-refresh');
      expect(reset.reasoning).toBe(false);
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('ignores stale pinned reasoning metadata without reasoningOverride on discovery refresh and user config edits', async () => {
    const model = 'unlisted-bailian-reasoning-model';
    const baseCfg = {
      id: 'token-plan-stale-auto', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: model, name: model, discoveredMetadata: {} }],
      } },
    };
    const withModel = (modelConfig: Record<string, unknown>) => ({
      ...baseCfg,
      runtimes: { pi: { ...baseCfg.runtimes.pi, models: [{ id: model, name: model, ...modelConfig }] } },
    });
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (
      sessionId: string,
      resumeSessionId?: string,
      purpose?: 'preview' | 'live-refresh',
    ) => {
      const ctx = { workingDir: workingDir(), sessionId, resumeSessionId, purpose, providerId: baseCfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === baseCfg.id)!.models[0];
      expect(hostResult?.providers.find(p => p.id === baseCfg.id)?.models[0]).toEqual(native);
      return native;
    };
    const applyCfg = (cfg: Parameters<typeof setCustomProviderConfigs>[0][number]) => {
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
    };
    const expectThreeLevels = async (sessionId: string, label: string) => {
      const catalog = getActiveCatalog().providers.find(p => p.id === baseCfg.id)!.models.pi![0];
      expect(catalog, label).toMatchObject({ efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
      const resumed = await resolve(sessionId, 'native-resume');
      const liveRefresh = await resolve(sessionId, 'native-resume', 'live-refresh');
      const fresh = await resolve(`${sessionId}-new`);
      for (const native of [resumed, liveRefresh, fresh]) {
        expect(native, label).toMatchObject({
          reasoning: true,
          thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' },
        });
        expect(piSupportedEfforts(native), label).toEqual(['low', 'medium', 'high']);
      }
    };
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);

      applyCfg(withModel({ discoveredMetadata: {} }));
      expect(piSupportedEfforts(await resolve('auto-a'))).toEqual([]);
      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      }));
      await expectThreeLevels('auto-a', 'case A: empty snapshot -> discovered 3 levels');

      applyCfg(withModel({ discoveredMetadata: { supportsReasoning: false, efforts: [] } }));
      expect(piSupportedEfforts(await resolve('auto-b'))).toEqual([]);
      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      }));
      await expectThreeLevels('auto-b', 'case B: false snapshot -> discovered 3 levels');

      applyCfg(withModel({ discoveredMetadata: { supportsReasoning: false, efforts: [] } }));
      expect(piSupportedEfforts(await resolve('auto-c-false'))).toEqual([]);
      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: false, efforts: [] },
        reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high'],
        reasoningDefaultEffort: 'medium',
      }));
      await expectThreeLevels('auto-c-false', 'case C1: false snapshot -> user reasoning config');

      applyCfg(withModel({ discoveredMetadata: {} }));
      expect(piSupportedEfforts(await resolve('auto-c-empty'))).toEqual([]);
      applyCfg(withModel({
        discoveredMetadata: {},
        reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high'],
        reasoningDefaultEffort: 'medium',
      }));
      await expectThreeLevels('auto-c-empty', 'case C2: empty snapshot -> user reasoning config');

      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      }));
      expect(piSupportedEfforts(await resolve('auto-narrow'))).toEqual(['low', 'medium', 'high']);
      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: true, efforts: ['low', 'high'], defaultEffort: 'low' },
      }));
      expect(piSupportedEfforts(await resolve('auto-narrow', 'native-resume'))).toEqual(['low', 'high']);
      applyCfg(withModel({ discoveredMetadata: { supportsReasoning: false, efforts: [] } }));
      const disabled = await resolve('auto-narrow', 'native-resume');
      expect(disabled.reasoning).toBe(false);
      expect(piSupportedEfforts(disabled)).toEqual([]);

      applyCfg(withModel({ discoveredMetadata: { supportsReasoning: false, efforts: [] } }));
      expect(piSupportedEfforts(await resolve('auto-restricted'))).toEqual([]);
      applyCfg(withModel({
        discoveredMetadata: { supportsReasoning: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      }));
      const catalog = getActiveCatalog().providers.find(p => p.id === baseCfg.id)!.models.pi![0];
      const registry = structuredClone(base.modelRegistry!);
      const profile = registry.interfaceProfiles!.find(p => p.id === catalog.selectedInterface!.profileId)!;
      profile.defaults = { ...profile.defaults, supportsReasoning: false };
      setActiveCatalog({ ...base, modelRegistry: registry });
      const restricted = await resolve('auto-restricted', 'native-resume');
      expect(restricted.reasoning).toBe(false);
      expect(piSupportedEfforts(restricted)).toEqual([]);
      setActiveCatalog(base);

      const legacyPin = sessionModelInterface(
        'auto-restricted', baseCfg.id, 'pi', catalog, undefined, undefined, { pinnedOnly: true },
      );
      expect(legacyPin?.defaults.supportsReasoning).toBe(false);
      const refreshedPin = sessionModelInterface(
        'auto-restricted', baseCfg.id, 'pi', catalog, base.modelRegistry, undefined, { pinnedOnly: true },
      );
      expect(refreshedPin?.defaults.supportsReasoning).toBeUndefined();
      expect(refreshedPin?.defaults.efforts).toBeUndefined();
      expect(refreshedPin?.defaults.defaultEffort).toBeUndefined();

      const otherProfileRegistry = structuredClone(base.modelRegistry!);
      const pinnedProfile = otherProfileRegistry.interfaceProfiles!.find(p => p.id === catalog.selectedInterface!.profileId)!;
      pinnedProfile.defaults = { ...pinnedProfile.defaults, efforts: ['low', 'high'], defaultEffort: 'low' };
      const differentProfileModel = {
        ...catalog,
        selectedInterface: { ...catalog.selectedInterface!, profileId: 'different-profile-id' },
      };
      const pinnedWithExplicitEfforts = sessionModelInterface(
        'auto-b', baseCfg.id, 'pi', differentProfileModel, otherProfileRegistry, undefined, { pinnedOnly: true },
      );
      expect(pinnedWithExplicitEfforts?.defaults.efforts).toEqual([]);
      expect(pinnedWithExplicitEfforts?.defaults.defaultEffort).toBeNull();
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('resolves Bailian Token Plan deepseek-v4.1-flash-1201 native thinking efforts on Pi and ignores stale low-medium-high override', async () => {
    const model = 'deepseek-v4.1-flash-1201';
    const cfg = {
      id: 'token-plan-deepseek-1201', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: model, name: model, discoveredMetadata: {} }],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (sessionId: string) => {
      const ctx = { workingDir: workingDir(), sessionId, providerId: cfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === cfg.id)!.models[0];
      expect(hostResult?.providers.find(p => p.id === cfg.id)?.models[0]).toEqual(native);
      return native;
    };
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);

      const autoCatalog = getActiveCatalog().providers.find(p => p.id === cfg.id)!.models.pi![0];
      expect(autoCatalog).toMatchObject({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
      expect(canSetReasoning(autoCatalog, 'low-medium-high')).toBe(false);
      expect(canSetReasoning(autoCatalog, 'omit')).toBe(true);

      const autoNative = await resolve('bailian-1201-auto');
      expect(autoNative).toMatchObject({
        reasoning: true,
        compat: { thinkingFormat: 'qwen', supportsReasoningEffort: true },
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
      });
      expect(piSupportedEfforts(autoNative)).toEqual(['low', 'high', 'max']);

      setLocalCatalogOverrides({
        ...EMPTY_MODEL_CATALOG_OVERRIDES,
        patches: { [`${cfg.id}:${model}`]: { perAgent: { pi: { reasoningOverride: 'low-medium-high' } } } },
      });
      expect(getActiveCatalog().providers.find(p => p.id === cfg.id)!.models.pi![0]).toMatchObject({
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
      });
      expect(piSupportedEfforts(await resolve('bailian-1201-stale-manual'))).toEqual(['low', 'high', 'max']);

      setLocalCatalogOverrides({
        ...EMPTY_MODEL_CATALOG_OVERRIDES,
        patches: { [`${cfg.id}:${model}`]: { perAgent: { pi: { reasoningOverride: 'omit' } } } },
      });
      const omitted = await resolve('bailian-1201-omit');
      expect(omitted.reasoning).toBe(false);
      expect(piSupportedEfforts(omitted)).toEqual([]);

      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      const disabledCfg = {
        ...cfg,
        runtimes: { pi: { ...cfg.runtimes.pi, models: [{ id: model, name: model, discoveredMetadata: { supportsReasoning: false, efforts: [] } }] } },
      };
      h.customs = [disabledCfg];
      setCustomProviderConfigs([disabledCfg]);
      const disabled = await resolve('bailian-1201-disabled');
      expect(disabled.reasoning).toBe(false);
      expect(piSupportedEfforts(disabled)).toEqual([]);
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('uses published catalog model identity for native Pi generation and adapter lookups', async () => {
    const model = 'deepseek-v4.1-flash-1201';
    const cfg = {
      id: 'token-plan-exact-1201', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: model, name: 'DeepSeek V4.1 Flash 1201', contextWindow: 128_000 }],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const published = {
      ...base,
      modelRegistry: {
        ...base.modelRegistry!,
        modelIdentity: {
          ...base.modelRegistry!.modelIdentity,
          families: [
            ...(base.modelRegistry!.modelIdentity?.families ?? []),
            { id: model, label: 'DeepSeek V4.1 Flash 1201', ids: [model] },
          ],
        },
      },
    };
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setActiveCatalog(published);

      const ctx = { workingDir: workingDir(), sessionId: 'bailian-1201-exact-published', providerId: cfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const provider = desktop.providers.find(p => p.id === cfg.id)!;
      expect(hostResult?.providers.find(p => p.id === cfg.id)).toEqual(provider);
      expect(provider.adapterProvider).toBeUndefined();
      const native = provider.models[0]!;
      expect(native.contextWindow).toBe(128_000);
      expect(native.maxTokens).toBeUndefined();
      expect(native.input).toBeUndefined();
      expect(native.compat).not.toMatchObject({ thinkingFormat: 'qwen' });
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('preserves Hugging Face DeepSeek-V4.1-Flash thinkingLevelMap off support in native Pi projection', async () => {
    const model = 'deepseek-ai/DeepSeek-V4.1-Flash';
    const cfg = {
      id: 'huggingface-deepseek-off', name: 'Hugging Face', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'huggingface', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://router.huggingface.co/v1',
        models: [{ id: model, name: 'DeepSeek V4.1 Flash' }],
      } },
    };
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);

      const ctx = { workingDir: workingDir(), sessionId: 'hf-deepseek-off', providerId: cfg.id, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === cfg.id)!.models[0];
      expect(hostResult?.providers.find(p => p.id === cfg.id)?.models[0]).toEqual(native);
      expect(native.thinkingLevelMap?.off).toBeUndefined();
      expect(native.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' });
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('preserves pinned interface reasoning metadata when switching to another real preset interface', async () => {
    const previous = h.customs;
    const base = getBaseOfficialCatalog();
    const resolve = async (
      providerId: string,
      model: string,
      sessionId: string,
      resumeSessionId?: string,
      purpose?: 'preview' | 'live-refresh',
    ) => {
      const ctx = { workingDir: workingDir(), sessionId, resumeSessionId, purpose, providerId, model };
      const desktop = await resolvePiNativeProviders(ctx);
      const hostResult = await host.resolvePiNativeProviders!(ctx);
      const native = desktop.providers.find(p => p.id === providerId)!.models[0];
      expect(hostResult?.providers.find(p => p.id === providerId)?.models[0]).toEqual(native);
      return native;
    };
    const applyCfg = (cfg: Parameters<typeof setCustomProviderConfigs>[0][number]) => {
      h.customs = [cfg];
      setCustomProviderConfigs([cfg]);
    };
    const openRouterCfg = (interfaceId: string) => ({
      id: 'openrouter-switch-pin', name: 'OpenRouter', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'openrouter', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://openrouter.ai/api/v1',
        models: [{ id: 'z-ai/glm-5.4', name: 'GLM-5.4', interfaceId }],
      } },
    });
    const tokenPlanCfg = (interfaceId: string) => ({
      id: 'token-plan-switch-pin', name: 'Token Plan', auth: { method: 'none' as const },
      runtimes: { pi: {
        catalogPresetId: 'aliyun-bailian-token-plan-cn', wireProtocol: 'openai-chat' as const,
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        models: [{ id: 'glm-5.4', name: 'GLM-5.4', interfaceId }],
      } },
    });
    try {
      configureSessionModelInterfaceStorage(() => path.join(h.userDataDir, 'model-interface-snapshots'));
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);

      applyCfg(openRouterCfg('openrouter-openai-completions'));
      const orCreated = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-a-to-b');
      expect(orCreated.api).toBe('openai-completions');
      expect(orCreated.reasoning).toBe(true);
      const orCreatedEfforts = piSupportedEfforts(orCreated);
      expect(orCreatedEfforts).toEqual(['low', 'high', 'max']);

      applyCfg(openRouterCfg('openrouter-anthropic-messages'));
      const orFreshB = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-b-fresh');
      expect(orFreshB.api).toBe('anthropic-messages');
      expect(orFreshB.reasoning).toBe(false);
      expect(piSupportedEfforts(orFreshB)).toEqual([]);

      const orResumed = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-a-to-b', 'native-resume');
      const orLive = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-a-to-b', 'native-resume', 'live-refresh');
      for (const native of [orResumed, orLive]) {
        expect(native.api).toBe('openai-completions');
        expect(native.reasoning).toBe(true);
        expect(piSupportedEfforts(native)).toEqual(orCreatedEfforts);
      }

      const orResumedReverse = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-b-to-a');
      expect(orResumedReverse.api).toBe('anthropic-messages');
      expect(orResumedReverse.reasoning).toBe(false);
      expect(piSupportedEfforts(orResumedReverse)).toEqual([]);

      applyCfg(openRouterCfg('openrouter-openai-completions'));
      const orReverseAfterSwitch = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-b-to-a', 'native-resume');
      expect(orReverseAfterSwitch.api).toBe('anthropic-messages');
      expect(orReverseAfterSwitch.reasoning).toBe(false);
      expect(piSupportedEfforts(orReverseAfterSwitch)).toEqual([]);

      setLocalCatalogOverrides({ ...EMPTY_MODEL_CATALOG_OVERRIDES, patches: {
        'openrouter-switch-pin:z-ai/glm-5.4': { perAgent: { pi: { reasoningOverride: 'low-medium-high' } } },
      } });
      const orReverseWithOverride = await resolve('openrouter-switch-pin', 'z-ai/glm-5.4', 'or-b-to-a', 'native-resume');
      expect(orReverseWithOverride.api).toBe('anthropic-messages');
      expect(orReverseWithOverride.reasoning).toBe(false);
      expect(piSupportedEfforts(orReverseWithOverride)).toEqual([]);
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);

      applyCfg(tokenPlanCfg('aliyun-bailian-token-plan-cn-openai-completions'));
      const tpCreated = await resolve('token-plan-switch-pin', 'glm-5.4', 'tp-a-to-b');
      const tpCreatedEfforts = piSupportedEfforts(tpCreated);
      expect(tpCreated.api).toBe('openai-completions');
      expect(tpCreated.reasoning).toBe(true);
      expect(tpCreatedEfforts.length).toBeGreaterThan(0);

      applyCfg(tokenPlanCfg('aliyun-bailian-token-plan-cn-anthropic-messages'));
      const tpFreshB = await resolve('token-plan-switch-pin', 'glm-5.4', 'tp-b-fresh');
      expect(tpFreshB.api).toBe('anthropic-messages');
      expect(piSupportedEfforts(tpFreshB)).not.toEqual(tpCreatedEfforts);

      const tpResumed = await resolve('token-plan-switch-pin', 'glm-5.4', 'tp-a-to-b', 'native-resume');
      expect(tpResumed.api).toBe('openai-completions');
      expect(tpResumed.reasoning).toBe(tpCreated.reasoning);
      expect(piSupportedEfforts(tpResumed)).toEqual(tpCreatedEfforts);
    } finally {
      h.customs = previous;
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      setCustomProviderConfigs([]);
      setActiveCatalog(base);
    }
  });

  it('refuse SuperGrok without the proxy before probing, on both sides', async () => {
    h.proxyReady = false;
    const unprobed = path.join(root, 'pi-bin-unprobed', 'pi');
    fs.mkdirSync(path.dirname(unprobed));
    writeFakePi(unprobed);
    const before = probes().length;
    const ctx = { workingDir: workingDir(), providerId: 'xai', model: 'grok-4.6', runtimeBinaryPath: unprobed };
    const desktop = await settle(resolvePiNativeProviders(ctx));
    const hostResult = await settle(host.resolvePiNativeProviders!(ctx));
    h.proxyReady = true;
    expect(desktop).toEqual({ thrown: expect.stringMatching(/^PiNativeProviderProxyNotReadyError/) });
    expect(hostResult).toEqual(desktop);
    expect(probes()).toHaveLength(before);
  });

  it('refresh the global Skill projection only on the desktop (row 25)', async () => {
    const before = h.globalSkillRefreshes;
    await resolvePiNativeProviders({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' });
    expect(h.globalSkillRefreshes).toBe(before + 1);
    await host.resolvePiNativeProviders!({ workingDir: workingDir(), providerId: 'xd', model: 'claude-sonnet-4-5' });
    expect(h.globalSkillRefreshes).toBe(before + 1);
  });

  it('give Pi the gateway block API and compat from the same functions (P8, P9)', () => {
    expect(host.resolvePiGatewayModelApi).toBe(resolvePiCindyGatewayModelApi);
    expect(host.resolvePiGatewayModelSpec).toBe(resolvePiCindyGatewayModelSpec);
  });
});
