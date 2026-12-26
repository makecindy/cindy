import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ByokProvider, Provider } from '@cindy/model-providers';
import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import type { createPluginHarnessRegistry, PluginHarness } from '../../cindy-brain/pluginHarnesses.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import type { openByokModelRelay } from '../byokModelRelay.js';
import type { NodeWorkerProcess } from '../../cindy-brain/nodeRuntimeBroker.js';
import { buildAcpAgentCore } from '../acpHostCore.js';

type Relay = Parameters<typeof openByokModelRelay>[0];
const modelId = 'byok-fixture/sonnet';
const providerId = 'byok-fixture';
const harnessKey = 'fixture-plugin:droid';
const state = vi.hoisted(() => ({
  providers: [] as Provider[],
  generations: new Map<string, number>(),
  catalogListeners: new Set<() => void>(),
  byokRelayApproval: true,
  boundByokModels: undefined as Record<string, string[]> | undefined,
  pluginEnabled: true,
  runtimeMessages: true,
  registry: undefined as ReturnType<typeof createPluginHarnessRegistry> | undefined,
  accounts: undefined as PluginHarness['accounts'],
  suspended: false,
  disabledModels: undefined as string[] | undefined,
  providersAllowed: undefined as string[] | undefined,
  installedInstanceId: 'fixture-plugin',
  organization: 'org-fixture' as string | null,
  beforeWatch: undefined as (() => void) | undefined,
  fetch: vi.fn(),
  send: vi.fn(),
  opened: vi.fn<(...args: [Relay]) => Promise<Awaited<ReturnType<typeof openByokModelRelay>>>>(),
  record: vi.fn(async (_data: unknown) => {}),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'fixture-owner',
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));
vi.mock('../../authManager.js', () => ({ onAuthStateChange: () => () => {} }));
vi.mock('../../cindy-brain/index.js', () => ({
  findGhostForInstanceId: (id: string) => id === 'fixture-plugin' ? ({
    instanceKey: state.installedInstanceId, manifest: { id: 'fixture-plugin' },
    enabled: state.pluginEnabled, dir: '/fixtures/enterprise-plugin', approval: { state: 'approved', revision: '1' },
    approvedByokModelRelay: state.byokRelayApproval ? ['droid'] : [],
  }) : null,
  readByokModelRelayOrganization: () => state.organization,
  readBoundByokModels: () => state.boundByokModels,
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => {
  const harness = (): PluginHarness => ({
    key: harnessKey, ghostId: 'fixture-plugin', harnessId: 'droid', name: 'Factory Droid',
    protocol: 'acp', availability: { state: 'available' }, hostModelRoutingDeclared: true,
    byokModelRelay: true, accounts: state.accounts, boundByokModels: state.boundByokModels,
    hostModelRouting: { protocols: state.runtimeMessages ? ['anthropic-messages'] : ['openai-responses'], providers: state.providersAllowed },
  });
  return {
    notifyPluginEngineTurnActivity: () => {},
    recordPluginHarnessActivity: () => {},
    trackPluginEngineSession: () => () => {},
    trackRevokedByokEngineStop: (_id: string, stop: Promise<void>) => { void stop.catch(() => {}); },
    reconcilePluginHarnesses: () => state.registry?.reconcile(),
    readPublishedPluginHarness: (key: string) => state.registry
      ? state.registry.readPublished(key)
      : state.pluginEnabled && state.runtimeMessages ? harness() : undefined,
    getPluginHarnessRegistry: () => state.registry ?? ({
      list: () => state.pluginEnabled ? [harness()] : [],
      onChange: () => { state.beforeWatch?.(); return () => {}; },
    }),
  };
});
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: vi.fn() }));
vi.mock('../../usageBroadcaster.js', () => ({ recordModelTurnUsage: state.record, rebroadcastTodaySpend: vi.fn() }));
vi.mock('../../usage/turnUsageAdmission.js', () => ({
  turnUsageAdmission: { run: async (allowed: () => boolean, write: () => Promise<void>) => { if (allowed()) await write(); } },
}));
vi.mock('../active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: state.providers }),
  setManagedProviders: (providers: Provider[]) => {
    state.providers = providers;
    for (const listener of state.catalogListeners) listener();
  },
  onActiveCatalogChanged: (listener: () => void) => {
    state.catalogListeners.add(listener);
    return () => { state.catalogListeners.delete(listener); };
  },
}));
vi.mock('../provider-route.js', () => ({
  beginProviderRouteMutation: (id: string) => Object.assign(() => {}, {
    commit: () => state.generations.set(id, (state.generations.get(id) ?? 0) + 1),
  }),
  getProviderRouteCredentialRevision: (id: string) => state.generations.get(id) ?? 0,
}));
vi.mock('../byokModelRelay.js', async importOriginal => ({
  ...await importOriginal<typeof import('../byokModelRelay.js')>(),
  openByokModelRelay: state.opened,
}));
vi.mock('../model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({}),
  getHostModelAccessStore: () => ({ onChanged: () => () => {} }),
}));
vi.mock('../pluginEngineModelCache.js', () => ({
  getCachedPluginHarnessModels: () => [],
  rememberPluginHarnessModels: () => {},
  rememberPluginHarnessResumeSupport: () => {},
  observePluginEngineModelDetails: () => {},
  observePluginEngineContextWindow: () => {},
}));
vi.mock('../plugin-engine-prefs-store.js', () => ({ readPluginEnginePrefs: () => ({ suspended: state.suspended, disabledModels: state.disabledModels }), onPluginEnginePrefsChanged: () => () => {} }));
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: state.send }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.fetch }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://fixture.invalid' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));
import { installCompanyUsageCapture, installExecutionReporting } from '../../usage/companyTokenFacts.js';
import { directCompanyTokenRoute } from '../../usage/companyTokenRoute.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { AgentStartupStoppedError, type AgentEvent, type Logger } from '@cindy/maker-core';
import { matchingHostRoutedPluginHarnesses, pluginEngineHostProviderIdFromProviderId, pluginEngineHostRoutedProviderId, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';
import { ACP_BYOK_MODEL_RELAY_REVOKED_REASON, ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON } from '@cindy/maker-shared/error-redaction';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionSession } from '../../maker-ipc/makerSendTransaction.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { admitPluginEngineSession } from '../../maker-ipc/pluginEngineSessionAdmission.js';
import { createByokRuntime } from '../../model-access/byokRuntime.js';
import { openDesktopByokModelRelay } from '../byokModelRelay.desktop.js';
import { openPluginHarnessModelProxy } from '../pluginHarnessModelProxy.js';

const selectedModel: ByokProvider['models'][number] = {
  id: modelId, name: 'Sonnet', mode: 'chat', contextWindow: 128000, agents: ['claude-code'],
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
};
const initial = {
  id: providerId, name: 'Enterprise fixture', connectionRevision: 1,
  models: [selectedModel],
};
type ProviderFixture = typeof initial & Pick<ByokProvider, 'imageBinding' | 'pluginEngine' | 'upstreamAccess'>;

async function setupAuthority() {
  const runtime = createByokRuntime();
  const owner = { scope: 'fixture-owner', organizationId: 'org-fixture' };
  runtime.setOwner(owner);
  let revision = 0;
  async function sync(provider: ProviderFixture | ProviderFixture[] | null = initial, apiKey = 'invalid-fixture-key') {
    const providers = Array.isArray(provider) ? provider : provider ? [provider] : [];
    state.fetch.mockResolvedValueOnce({ schemaVersion: 3, capabilities: ['byok_plugin_engines'], organizationId: 'org-fixture', revision: String(++revision), providers });
    if (providers.length) state.fetch.mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'org-fixture', credentials: providers.map(row => ({
        providerId: row.id, connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.fixture.example/v1', apiKey,
      })) });
    await runtime.sync();
    expect(runtime.getStatus().state).toBe('ready');
  }
  await sync();
  return {
    sync,
    revoke: () => runtime.setOwner(null),
    restore: async () => { runtime.setOwner(owner); await sync(); },
  };
}
async function setup() {
  const { sync } = await setupAuthority();
  await openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
  const relay = state.opened.mock.lastCall![0];
  expect(relay.current()).toBe(true);
  return { sync, relay };
}

describe('Desktop BYOK relay authority and accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.generations.clear();
    state.catalogListeners.clear();
    state.providers = [];
    state.byokRelayApproval = true;
    state.boundByokModels = undefined;
    state.pluginEnabled = true;
    state.runtimeMessages = true;
    state.registry = undefined;
    state.accounts = undefined;
    state.suspended = false;
    state.disabledModels = undefined;
    state.providersAllowed = undefined;
    state.installedInstanceId = 'fixture-plugin';
    state.organization = 'org-fixture';
    state.beforeWatch = undefined;
  });

  it.each([
    { name: 'a legacy ACP engine on the bound BYOK route', bound: true, configured: true },
    { name: 'a bound BYOK model without catalog levels', bound: true, configured: false },
    { name: 'a non-BYOK ACP engine on the Cindy AI route', bound: false, configured: false },
  ])('uses the correct effort contract for $name', async ({ bound, configured }) => {
    const workingDir = String.raw`D:\fixture\workspace`;
    const { sync } = await setupAuthority();
    state.boundByokModels = { [providerId]: [modelId] };
    const pluginEngine = { market: 'organization' as const, pluginId: 'c' + 'a'.repeat(24), ghostId: 'fixture-plugin', name: 'Droid' };
    await sync({ ...initial, pluginEngine, models: [{
      ...selectedModel, agents: [], perAgent: {}, pluginEngine: { wireProtocol: 'anthropic-messages' },
      efforts: configured ? ['low', 'high', 'max'] : [],
      ...(configured ? { defaultEffort: 'high' as const } : {}),
    }] });
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    state.opened.mockImplementationOnce(actual.openByokModelRelay);
    const requests: Array<{ method: string; params: unknown }> = [];
    const upstream: unknown[] = [];
    const gateway = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        upstream.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ content: [] }));
      });
    });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture gateway address');
    const gatewayUrl = `http://127.0.0.1:${address.port}`;
    state.send.mockImplementation(async (_url, init: RequestInit, beforeDispatch: () => void) => {
      beforeDispatch();
      return fetch(gatewayUrl + '/v1/messages', init);
    });
    const modelOption = {
      id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: modelId, options: [{ value: modelId, name: 'Fixture model' }],
    };
    const reasoningOption = {
      id: 'reasoning_effort', name: 'Reasoning', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'max', name: 'Maximum' }],
    };
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const spawnHarness = vi.fn(async (_key, options) => Object.assign(child, {
      stdout, stderr: new PassThrough(),
      stdin: { write(encoded: string) {
        const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        requests.push(request);
        void (async () => {
          if (request.id == null) return;
          let result: unknown;
          if (request.method === 'initialize') {
            result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
          } else if (request.method === 'session/new') {
            result = { sessionId: 'fixture-native', configOptions: bound ? [modelOption] : [modelOption, reasoningOption] };
          } else if (request.method === 'session/set_config_option') {
            result = { configOptions: [modelOption, { ...reasoningOption, currentValue: request.params.value }] };
          } else {
            const proxy = options.hostModelProxy;
            const round = requests.filter(item => item.method === 'session/prompt').length;
            const format = { type: 'fixture' };
            const output_config = round === 2 ? { effort: 'low', format } : round === 3 ? { format } : undefined;
            const response = await fetch(proxy.url + '/messages', {
              method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': proxy.token },
              body: JSON.stringify({ model: 'plugin/model', messages: [], output_config }),
            });
            const body = await response.text();
            if (!response.ok) throw new Error(body);
            result = { stopReason: 'end_turn' };
          }
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
        })().catch(error => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: String(error) } }) + '\n');
        });
        return true;
      } },
      sendControl() { child.emit('exit', 0, null); },
    }) as unknown as NodeWorkerProcess);
    const logger: Logger = { child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
    const agent = buildAcpAgentCore({
      logger, appVersion: '0.0.0', preparePiExtraSpawnConfig: async () => ({}), supportsByokModelRelay: true,
      openHostModelProxy: bound ? openDesktopByokModelRelay : () => openPluginHarnessModelProxy({
        providerId: 'cindy', protocol: 'anthropic-messages', upstreamModelId: modelId,
        upstreamBaseUrl: gatewayUrl, resolveUpstreamHeaders: async () => ({}),
      }, { outboundFetch: fetch }),
      spawnHarness,
    });
    try {
      const handle = await agent.startSession({
        sessionId: 'fixture-effort-task', workingDir, model: modelId, effort: 'low',
        providerId: pluginEngineHostRoutedProviderId(harnessKey, bound ? providerId : 'cindy'),
      });
      try {
        const events = handle.events()[Symbol.asyncIterator]();
        const prompt = async () => {
          await handle.send({ type: 'user', content: [{ type: 'text', text: 'hello' }] });
          for (;;) {
            const event = await events.next();
            if (event.done || event.value.type === 'done') break;
            if (event.value.type === 'error') throw new Error(JSON.stringify(event.value.data));
          }
        };
        await prompt();
        if (configured) {
          expect(upstream[0]).toEqual({ model: modelId, messages: [], output_config: { effort: 'low' } });
          await handle.setModel!(modelId, { effort: 'max' });
        }
        if (!bound) await handle.setEffort!('max');
        await prompt();
        await prompt();
        if (!configured) {
          expect(handle.negotiatedCapabilities?.effortLevels.map(level => level.id)).toEqual(bound ? [] : ['low', 'max']);
          expect(requests.find(item => item.method === 'session/new')?.params).toEqual({
            cwd: 'D:/fixture/workspace', mcpServers: [],
          });
          const prompts = requests.filter(item => item.method === 'session/prompt');
          expect(prompts).toHaveLength(3);
          expect(prompts.every(item => !Object.hasOwn((item.params as { _meta?: object })._meta ?? {}, 'cindy'))).toBe(true);
          expect(requests.filter(item => item.method === 'session/set_config_option')).toEqual(bound ? [] : [
            expect.objectContaining({ params: { sessionId: 'fixture-native', configId: 'reasoning_effort', value: 'max' } }),
          ]);
          expect(upstream).toEqual([
            { model: modelId, messages: [] },
            { model: modelId, messages: [], output_config: { effort: 'low', format: { type: 'fixture' } } },
            { model: modelId, messages: [], output_config: { format: { type: 'fixture' } } },
          ]);
          return;
        }
        expect(upstream).toEqual([
          { model: modelId, messages: [], output_config: { effort: 'low' } },
          { model: modelId, messages: [], output_config: { effort: 'low', format: { type: 'fixture' } } },
          { model: modelId, messages: [], output_config: { effort: 'max', format: { type: 'fixture' } } },
        ]);
        expect(requests.find(item => item.method === 'session/new')?.params).toMatchObject({
          _meta: { cindy: { byokModelEffort: { efforts: ['low', 'high', 'max'], effort: 'low' } } },
        });
        expect(requests.filter(item => item.method === 'session/prompt').at(-1)?.params).toMatchObject({
          _meta: { cindy: { byokModelEffort: { efforts: ['low', 'high', 'max'], effort: 'max' } } },
        });
        expect(requests.some(item => item.method === 'session/set_config_option')).toBe(false);
      } finally {
        await handle.close();
      }
    } finally {
      state.send.mockReset();
      gateway.closeAllConnections();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
    }
  });

  it('opens a bound plugin-only Messages model without borrowing Claude Code and revokes a running binding even with member approval', async () => {
    const { sync } = await setupAuthority();
    const pluginEngine = { market: 'organization' as const, pluginId: 'c' + 'a'.repeat(24), ghostId: 'fixture-plugin', name: 'Droid' };
    state.boundByokModels = { [providerId]: [modelId] };
    state.byokRelayApproval = false;
    await sync({ ...initial, pluginEngine, models: [{
      ...selectedModel, agents: [], perAgent: {}, pluginEngine: { wireProtocol: 'anthropic-messages' },
    }] });
    const provider = state.providers[0]!;
    expect(provider.models['claude-code']).toBeUndefined();
    expect(matchingHostRoutedPluginHarnesses(state.registry?.list() ?? [{
      key: harnessKey, ghostId: 'fixture-plugin', harnessId: 'droid', name: 'Droid', protocol: 'acp',
      availability: { state: 'available' }, byokModelRelay: true,
      hostModelRouting: { protocols: ['anthropic-messages'] }, boundByokModels: state.boundByokModels,
    }], { providerId, modelId, capabilities: {} }, null, provider)).toHaveLength(1);
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    state.opened.mockImplementationOnce(actual.openByokModelRelay);
    const opened = await openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
    const relay = state.opened.mock.lastCall![0];
    expect(relay.current()).toBe(true);
    expect(relay.resolveUpstream()).toMatchObject({ key: 'invalid-fixture-key' });
    state.byokRelayApproval = true;
    state.boundByokModels = undefined;
    await sync(initial);
    expect(relay.current()).toBe(false);
    await opened.close();
  });

  it.each([
    ['unbound', true], ['model deselected', true], ['model deselected with delivery alias', true],
    ['model no longer visible with another bound model', false],
    ['model no longer visible with only ordinary models', false],
    ['supplier no longer visible', false], ['credentials rotated', false], ['upstream access revoked', false], ['upstream revoked with sibling', false],
  ] as const)(
    'reports the reason for stopping a running Desktop ACP task when %s',
    async (scenario, bindingRemoved) => {
      const { sync } = await setupAuthority();
      const pluginEngine = { market: 'organization' as const, pluginId: 'c' + 'a'.repeat(24), ghostId: 'fixture-plugin', name: 'Droid' };
      const bound = { ...initial, pluginEngine, models: [{
        ...selectedModel, pluginEngine: { wireProtocol: 'anthropic-messages' as const },
      }] };
      const sibling = { ...bound, id: 'byok-sibling' };
      const withSibling = scenario === 'upstream revoked with sibling';
      const both = (target: ProviderFixture) => withSibling ? [target, sibling] : [target];
      state.boundByokModels = { [providerId]: [modelId], ...(withSibling ? { [sibling.id]: [modelId] } : {}) };
      state.byokRelayApproval = false;
      await sync(both(bound));
      const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
      state.opened.mockImplementationOnce(actual.openByokModelRelay);
      if (withSibling) state.opened.mockImplementationOnce(actual.openByokModelRelay);

      const { promise: prompting, resolve: markPrompting } = Promise.withResolvers<void>();
      const stopped = vi.fn();
      const spawn = vi.fn(async () => {
        const processIndex = spawn.mock.calls.length;
        const child = new EventEmitter();
        const stdout = new PassThrough();
        return Object.assign(child, {
          stdout, stderr: new PassThrough(),
          stdin: { write(encoded: string) {
            const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
            queueMicrotask(() => {
              if (request.method === 'session/prompt') markPrompting();
              else if (request.id != null) {
                const result = request.method === 'initialize'
                  ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
                  : { sessionId: 'fixture-native', configOptions: [{
                      id: 'model', name: 'Model', category: 'model', type: 'select',
                      currentValue: modelId, options: [{ value: modelId, name: 'Fixture model' }],
                    }] };
                stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
              }
            });
            return true;
          } },
          sendControl() { stopped(processIndex); child.emit('exit', 0, null); },
        }) as unknown as NodeWorkerProcess;
      });
      const logger: Logger = { child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
      const agent = buildAcpAgentCore({
        logger, appVersion: '0.0.0', preparePiExtraSpawnConfig: async () => ({}), supportsByokModelRelay: true,
        openHostModelProxy: openDesktopByokModelRelay, spawnHarness: spawn,
      });
      const handle = await agent.startSession({
        sessionId: 'fixture-task', workingDir: process.cwd(), model: modelId,
        providerId: pluginEngineHostRoutedProviderId(harnessKey, providerId),
      });
      const siblingHandle = withSibling ? await agent.startSession({
        sessionId: 'fixture-sibling-task', workingDir: process.cwd(), model: modelId,
        providerId: pluginEngineHostRoutedProviderId(harnessKey, sibling.id),
      }) : undefined;
      try {
        const received: AgentEvent[] = [];
        const ended = (async () => { for await (const event of handle.events()) received.push(event); })();
        await handle.send({ type: 'user', content: [{ type: 'text', text: 'test' }] });
        await prompting;
        const otherModel = { ...selectedModel, id: 'byok-fixture/other' };
        const otherBoundModel = { ...otherModel, pluginEngine: { wireProtocol: 'anthropic-messages' as const } };
        if (scenario === 'unbound') await sync(initial);
        else if (scenario === 'model deselected') await sync({ ...initial, pluginEngine });
        else if (scenario === 'model deselected with delivery alias') await sync({
          ...initial, pluginEngine: { ...pluginEngine, pluginId: 'c' + 'b'.repeat(24) },
          models: [selectedModel, otherBoundModel],
        });
        else if (scenario === 'model no longer visible with another bound model') await sync({
          ...initial, pluginEngine, models: [otherBoundModel],
        });
        else if (scenario === 'model no longer visible with only ordinary models') await sync({
          ...initial, models: [otherModel],
        });
        else if (scenario === 'upstream access revoked' || withSibling) await sync(both({
          ...bound, upstreamAccess: { state: 'requires_application', reason: 'revoked' },
        }));
        else if (scenario === 'supplier no longer visible') await sync(null);
        else await sync(bound, 'invalid-rotated-fixture-key');

        await ended;
        if (withSibling) {
          expect(stopped).toHaveBeenCalledExactlyOnceWith(1);
          expect(state.opened.mock.calls[1]?.[0].current()).toBe(true);
          await siblingHandle?.send({ type: 'user', content: [{ type: 'text', text: 'still available' }] });
          expect(stopped).toHaveBeenCalledTimes(1);
        }
        if (scenario === 'upstream access revoked') {
          expect(state.pluginEnabled).toBe(true);
          expect(state.boundByokModels).toEqual({ [providerId]: [modelId] });
          await sync(bound);
          expect(spawn).toHaveBeenCalledOnce();
        }
        const failures = received.filter(event => event.type === 'error');
        expect(failures).toHaveLength(1);
        expect(failures[0]?.data).toMatchObject({
          reason: bindingRemoved
            ? ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON : ACP_BYOK_MODEL_RELAY_REVOKED_REASON,
          isTerminal: true,
        });
      } finally { await Promise.all([handle.close(), siblingHandle?.close()]); }
    },
  );

  it.each([
    { cause: 'an unrelated Codex model', next: { ...initial, models: [...initial.models, {
      id: 'byok-fixture/codex', name: 'Codex', mode: 'chat', contextWindow: 128000, agents: ['codex'],
      perAgent: { codex: { wireProtocol: 'openai-responses' } },
    }] } },
    { cause: 'an image binding change', next: { ...initial, imageBinding: {
      enabled: true, modelId: 'image', wireModel: 'image', litellmModel: 'byok-fixture/image', supportsEdit: true,
    } } },
  ] satisfies { cause: string; next: ProviderFixture }[])('keeps a running relay for $cause but revokes it on real key rotation', async ({ next }) => {
    const { relay, sync } = await setup();
    const before = state.generations.get(providerId);
    await sync(next);
    expect(state.generations.get(providerId)).not.toBe(before);
    expect(relay.current()).toBe(true);
    await sync(next, 'invalid-rotated-fixture-key');
    expect(relay.current()).toBe(false);
  });

  it.each([
    { scenario: 'credentials remain revoked', disabled: false, withdrawn: false },
    { scenario: 'the approved plugin is disabled', disabled: true, withdrawn: false },
    { scenario: 'Messages is withdrawn after the listener opens, before spawn', disabled: false, withdrawn: true },
    { scenario: 'the admin removes a binding after the listener opens, before spawn', disabled: false, withdrawn: false, removed: true },
  ])('retains a revoked input across Desktop relay retries when $scenario', async ({ disabled, withdrawn, removed }) => {
    const authority = await setupAuthority();
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    state.opened.mockImplementationOnce(actual.openByokModelRelay)
      .mockImplementationOnce(actual.openByokModelRelay);
    const otherModelId = 'byok-fixture/other';
    const otherModel = { ...selectedModel, id: otherModelId };
    const pluginEngine = { market: 'organization' as const, pluginId: 'c' + 'a'.repeat(24), ghostId: 'fixture-plugin', name: 'Droid' };
    const route = { wireProtocol: 'anthropic-messages' as const };
    if (removed) {
      await authority.sync({ ...initial, pluginEngine, models: [{ ...selectedModel, pluginEngine: route }, { ...otherModel, pluginEngine: route }] });
      state.boundByokModels = { [providerId]: [modelId, otherModelId] };
      state.byokRelayApproval = false;
    }
    if (!withdrawn && !removed) state.beforeWatch = () => {
      state.beforeWatch = undefined;
      authority.revoke();
    };
    const registryModule = await vi.importActual<typeof import('../../cindy-brain/pluginHarnesses.js')>('../../cindy-brain/pluginHarnesses.js');
    const spawn = vi.fn(async () => { throw new Error('Unexpected native spawn after protocol withdrawal'); });
    let withdrawOnce = withdrawn || removed;
    const sid = 'fixture-task';
    const workingDir = '/fixtures/task';
    const provider = pluginEngineHostRoutedProviderId(harnessKey, providerId);
    const createOpts = { agentKind: 'acp' as const, workingDir, model: modelId, providerId: provider };
    const send = vi.fn<MakerSendTransactionSession['send']>(async (_message, opts) => {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      opts?.onDispatching?.();
      return { accepted: true };
    });
    const session: MakerSendTransactionSession = {
      id: sid, instanceId: 'fixture-runtime', agentKind: 'acp', model: modelId, workDir: workingDir,
      remoteHostId: null, isTurnRunning: () => false, send,
    };
    let relay: Awaited<ReturnType<typeof openDesktopByokModelRelay>> | undefined;
    const transaction = createMakerSendTransaction({
      planOrcaRosterNote: async () => null,
      getResolvedMainLocale: () => null, getMainClassicalStyle: () => 'prose',
      readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
      getSession: () => undefined, closeSession: async () => {}, closeSessionIfCurrent: async () => {},
      preflightBotRuntimeResources: async () => {}, getSessionMeta: async () => ({}),
      ensureRemoteReadyForSessionStart: async () => {}, checkWorkDirExists: async () => true,
      statDirectory: async () => ({ isDirectory: () => true }), readSessionWorkingDirFromDb: async () => workingDir,
      isOrcaMcpHydrated: () => true, buildCreateOptsWithStderr: opts => opts,
      synthesizeOrcaVendorOptionsFromDb: async () => false, readSessionExtraDirsFromDb: async () => [],
      readWorkingDirectoryRecoveryCreateOpts: async () => createOpts,
      withRehydrateCloseSuppressed: async (_id, fn) => fn(),
      async bootstrapSession(opts) {
        const key = pluginEngineKeyFromProviderId(opts.providerId);
        const hostProvider = pluginEngineHostProviderIdFromProviderId(opts.providerId);
        if (!key || !hostProvider) throw new Error('Expected a host-routed plugin task');
        try {
          relay = await openDesktopByokModelRelay(key, { providerId: hostProvider, model: opts.model }, opts.id);
          if (withdrawOnce) {
            withdrawOnce = false;
            const parsed = validateGhostManifest({
              schemaVersion: 3, minCindyVersion: '0.1.61', id: 'fixture-plugin', name: 'Fixture', version: '1.0.0', entry: 'main.js',
              node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
              harnesses: [{ id: 'droid', name: 'Droid', protocol: 'acp', entry: 'engine.js',
                byokModelRelay: { protocol: 'anthropic-messages' } }],
            });
            if (!parsed.ok) throw new Error(parsed.reason);
            const ghost: InstalledGhost = {
              manifest: parsed.manifest, dir: '/fixtures/enterprise-plugin', enabled: true,
              approval: { state: 'approved', revision: '1' }, approvedHarnesses: ['droid'], approvedByokModelRelay: ['droid'],
            };
            const registry = registryModule.createPluginHarnessRegistry({
              listGhosts: () => [ghost], canRelayByokModels: () => true, isAvailable: () => true,
              readAvailability: () => ({ harnesses: [{ id: 'droid', available: true,
                hostModelRouting: { protocols: [state.runtimeMessages ? 'anthropic-messages' : 'openai-responses'] } }] }),
              uiLocale: () => 'en', spawn,
            });
            expect(registry.list()[0]?.hostModelRouting?.protocols).toEqual(['anthropic-messages']);
            if (removed) {
              state.boundByokModels = { [providerId]: [otherModelId] };
              await authority.sync({ ...initial, pluginEngine, models: [selectedModel, { ...otherModel, pluginEngine: route }] });
            } else state.runtimeMessages = false;
            await registry.spawn(key, { hostModelProxy: relay }).finally(() => relay?.close());
          }
        } catch (error) {
          throw error instanceof AgentStartupStoppedError ? error : new AgentStartupStoppedError(error);
        }
        return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
      },
      markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated: () => {},
      prepareSendUserMessage: async (_id, message) => message as { type: 'user'; content: string },
      createDbMessage: async () => {}, isSessionRunningError: () => false,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const attempts: ReturnType<AgentInputCoordinatorDeps['sendToAgent']>[] = [];
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: (...args) => {
        const dispatched = transaction.sendToAgentAccepted(...args).then(result => result.outcome);
        attempts.push(dispatched);
        return dispatched;
      },
      steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => 'acp', getSdkSessionId: async () => undefined,
      createUserMessage: async () => { throw new Error('Unexpected steer write'); },
      touchUserSend: async () => {}, emitProjection: () => {},
    });
    const item = {
      clientId: 'original', text: 'original task', persistedContent: 'original task',
      model: modelId, workingDir, providerId: provider, effort: 'medium', permissionMode: 'default',
      chatMessage: { clientId: 'original', role: 'user' as const, content: 'original task', isStreaming: false },
      createOpts,
    };
    const retained = () => {
      const projection = coordinator.getProjection(sid);
      expect(projection).toMatchObject({
        errorReason: removed ? ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON : ACP_BYOK_MODEL_RELAY_REVOKED_REASON,
        pendingQueue: [], recovery: null, unsentInputs: [{ item: { clientId: item.clientId, text: item.text } }],
      });
      expect(projection.unsentInputs![0]!.retryBlockedByByokBinding).toBe(removed ? true : undefined);
      return projection.unsentInputs![0]!.generation;
    };
    const retry = (generation: string) =>
      coordinator.mutateUnsentInput(sid, { clientId: item.clientId, generation, action: 'retry' });

    const flush = async () => { for (let i = 0; i < 16; i += 1) await Promise.resolve(); };

    try {
      await coordinator.ensureQueueRestored(sid);
      coordinator.enqueue(sid, item);
      await flush();
      expect(attempts).toHaveLength(1);
      await attempts[0];
      await flush();
      const first = retained();
      if (removed) {
        expect(spawn).not.toHaveBeenCalled();
        coordinator.refreshQueuedRoute(sid, { model: otherModelId, providerId: provider });
        expect(coordinator.getProjection(sid).unsentInputs![0]).not.toHaveProperty('retryBlockedByByokBinding');
        await retry(first);
        await flush();
        expect(attempts).toHaveLength(2);
        await attempts[1];
        await flush();
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: item.text }), expect.anything());
        expect(coordinator.getProjection(sid).unsentInputs ?? []).toEqual([]);
        return;
      }
      if (disabled) {
        await authority.restore();
        state.pluginEnabled = false;
      }
      await retry(first);
      await flush();
      expect(attempts).toHaveLength(2);
      await attempts[1];
      await flush();
      const second = retained();
      expect(second).not.toBe(first);
      expect(send).not.toHaveBeenCalled();
      expect(state.opened).toHaveBeenCalledOnce();

      if (disabled) state.pluginEnabled = true;
      else if (withdrawn) state.runtimeMessages = true;
      else await authority.restore();
      await retry(second);
      await flush();
      expect(attempts).toHaveLength(3);
      await attempts[2];
      await flush();
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: item.text }), expect.anything());
      expect(coordinator.getProjection(sid).unsentInputs ?? []).toEqual([]);
      expect(state.send).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await relay?.close();
      state.opened.mockReset();
    }
  });

  it('ignores a stale suspended pref only while the BYOK harness is pure host-routed', async () => {
    state.suspended = true;
    const { relay } = await setup();
    expect(state.opened).toHaveBeenCalledOnce();

    state.disabledModels = [modelId];
    expect(relay.current()).toBe(false);
    state.disabledModels = undefined;
    expect(relay.current()).toBe(true);

    state.accounts = { methods: [{ id: 'login', label: 'Sign in', kind: 'browser' }] };
    expect(relay.current()).toBe(false);
    await expect(openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task'))
      .rejects.toMatchObject({ cause: { info: { hostStopReason: 'byok-model-relay-revoked' } } });
    expect(state.opened).toHaveBeenCalledOnce();
  });

  it('rejects a different BYOK provider allowlist and revokes a live route when it changes', async () => {
    await setupAuthority();
    state.providersAllowed = ['xai'];
    await expect(openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'task'))
      .rejects.toMatchObject({ cause: { info: { hostStopReason: 'byok-model-relay-revoked' } } });
    expect(state.opened).not.toHaveBeenCalled();
    state.providersAllowed = undefined;
    const { relay: admitted } = await setup();
    expect(admitted.current()).toBe(true);
    state.providersAllowed = ['byok'];
    await openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'task');
    expect(admitted.current()).toBe(true);
    state.providersAllowed = ['byok', 'xai'];
    expect(admitted.current()).toBe(true);
    state.providersAllowed = ['xai'];
    expect(admitted.current()).toBe(false);
  });

  it('uses one effective BYOK route from selection through live revocation', async () => {
    await setupAuthority();
    const { createPluginHarnessRegistry } = await vi.importActual<typeof import('../../cindy-brain/pluginHarnesses.js')>(
      '../../cindy-brain/pluginHarnesses.js',
    );
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    const result = validateGhostManifest({
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'fixture-plugin', name: 'Fixture', version: '1.0.0', entry: 'main.js',
      node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
      harnesses: [{
        id: 'droid', name: 'Droid', protocol: 'acp', entry: 'engine.js',
        byokModelRelay: { protocol: 'anthropic-messages' },
        hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] },
      }],
    });
    if (!result.ok) throw new Error(result.reason);
    const installed: InstalledGhost = {
      manifest: result.manifest, dir: '/fixtures/enterprise-plugin', enabled: true,
      approval: { state: 'approved', revision: '1' }, approvedHarnesses: ['droid'], approvedByokModelRelay: ['droid'],
    };
    let publication: Record<string, unknown> = { id: 'droid', available: true };
    const registry = createPluginHarnessRegistry({
      listGhosts: () => [installed], canRelayByokModels: () => true, isAvailable: () => true,
      readAvailability: () => ({ harnesses: [publication] }),
      uiLocale: () => 'en', spawn: async () => { throw new Error('No native process in relay test'); },
    });
    state.registry = registry;
    const publish = (patch: Record<string, unknown>) => {
      publication = { id: 'droid', available: true, ...patch };
      registry.reconcile();
    };
    const capabilities = { 'claude-code': { outboundApi: 'anthropic-messages' } };
    const pick = (id: string, source: string) =>
      matchingHostRoutedPluginHarnesses(registry.list(), { providerId: id, capabilities }, null, { source })
        .map(engine => engine.key);
    const routedProviderId = pluginEngineHostRoutedProviderId(harnessKey, providerId);
    const admit = () => admitPluginEngineSession({
      agentKind: 'acp' as unknown as SessionOpenBody['agentKind'], providerId: routedProviderId,
      model: modelId, effort: '', permissionMode: 'ask', fastMode: false, workspaceKind: 'dialogue',
    }, registry.list(), () => []);
    const open = () => openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
    expect(pick(providerId, 'organization')).toEqual([harnessKey]);
    expect(pick('personal-messages', 'user')).toEqual([]);
    expect(admit()).toMatchObject({ providerId: routedProviderId, model: modelId });

    for (const override of [
      { hostModelRouting: { protocols: ['anthropic-messages'], providers: ['personal-messages'] } },
      { hostModelRouting: { protocols: ['openai-responses'] } },
      { available: false },
    ]) {
      publish({});
      state.opened.mockImplementationOnce(actual.openByokModelRelay);
      const relay = await open();
      try {
        const revoked = vi.fn();
        relay.onRevoked?.(revoked);
        publish({ hostModelRouting: { protocols: ['anthropic-messages'] } });
        expect(pick('personal-messages', 'user')).toEqual([harnessKey]);
        publish({});
        expect(pick('personal-messages', 'user')).toEqual([]);
        expect(relay.byokRelay?.current()).toBe(true);
        expect(revoked).not.toHaveBeenCalled();

        publish(override);
        expect(revoked).toHaveBeenCalledOnce();
        expect(relay.byokRelay?.current()).toBe(false);
        expect(pick(providerId, 'organization')).toEqual([]);
        expect(admit).toThrow();
        await expect(open()).rejects.toMatchObject({ cause: { info: { hostStopReason: 'byok-model-relay-revoked' } } });
      } finally {
        await relay.close();
      }
    }
    expect(state.opened).toHaveBeenCalledTimes(3);
    expect(state.send).not.toHaveBeenCalled();
  });

  it('reports startup revocation for an approved receipt whose organization is no longer current', async () => {
    await setupAuthority();
    state.organization = null;
    await expect(openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task'))
      .rejects.toMatchObject({ cause: { info: { hostStopReason: 'byok-model-relay-revoked' } } });
    expect(state.opened).not.toHaveBeenCalled();
  });

  it('keeps a first-time unapproved BYOK relay as an ordinary admission refusal', async () => {
    await setupAuthority();
    state.byokRelayApproval = false;
    const refused = openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
    await expect(refused).rejects.toThrow('The selected enterprise BYOK model connection is not available.');
    await expect(refused).rejects.not.toBeInstanceOf(AgentStartupStoppedError);
    expect(state.opened).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'a disabled replacement lacks BYOK relay approval', instanceId: 'fixture-plugin', approved: false },
    { scenario: 'a different instance has the same logical ID and an approval', instanceId: '_ns__other__fixture-plugin', approved: true },
  ])('keeps an ordinary startup refusal when $scenario', async ({ instanceId, approved }) => {
    await setupAuthority();
    state.pluginEnabled = false;
    state.installedInstanceId = instanceId;
    state.byokRelayApproval = approved;
    const refused = openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
    await expect(refused).rejects.toThrow('This plugin engine has not been approved to use enterprise BYOK models.');
    await expect(refused).rejects.not.toBeInstanceOf(AgentStartupStoppedError);
    expect(state.opened).not.toHaveBeenCalled();
  });

  it.each([
    { caller: 'same-account phone', channel: MAKER_INVOKE.INPUT_ENQUEUE, guest: false },
    { caller: 'shared-task guest', channel: MAKER_INVOKE.INPUT_ENQUEUE, guest: true },
    { caller: 'same-account steer', channel: MAKER_INVOKE.INPUT_STEER, guest: false },
    { caller: 'same-account compact', channel: MAKER_INVOKE.INPUT_COMPACT, guest: false },
  ])('allows a local relay to open for $caller input', async ({ channel, guest }) => {
    await setup();
    state.opened.mockClear();
    const sharedTask = guest ? {
      author: { accountId: 'guest', displayName: 'Guest', memberId: 'm', sharedTaskId: 'share', sessionId: 'fixture-task' },
      isCurrent: () => true, authorize: () => true,
    } : undefined;
    await runDeviceLinkInvokeContext({
      channel, controllerDeviceId: 'phone', controllerPlatform: 'ios', ...(sharedTask ? { sharedTask } : {}),
    }, () => openDesktopByokModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task'));
    expect(state.opened).toHaveBeenCalledOnce();
    const relay = state.opened.mock.lastCall![0];
    expect(relay.metadata.modelId).toBe(modelId);
    expect(relay.current()).toBe(true);
  });

  it.each([true, false])('reports upstream usage once only for a direct company route (%s)', async direct => {
    const report = vi.fn();
    installCompanyUsageCapture(() => report);
    installExecutionReporting({
      direct(id, kind) {
        if (kind === 'acp') return false;
        const route = state.providers.find(p => p.id === id)?.routing?.[kind];
        return directCompanyTokenRoute(id, route, direct ? '' : 'https://gateway.fixture.example');
      },
      available: () => true,
      challenge: () => null, issue: async () => null, redeem: async () => undefined,
    });
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    state.opened.mockImplementationOnce(actual.openByokModelRelay);
    state.send.mockResolvedValueOnce(Response.json({ usage: {
      input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1,
    } }));
    let handle: Awaited<ReturnType<typeof openByokModelRelay>> | undefined;
    try {
      await setup();
      handle = await state.opened.mock.results[0].value;
      const response = await fetch(`${handle!.url}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${handle!.token}` },
        body: JSON.stringify({ model: modelId, messages: [] }),
      });
      expect(response.status).toBe(200);
      await response.json();
      expect(state.record).toHaveBeenCalledOnce();
      if (direct) expect(report).toHaveBeenCalledExactlyOnceWith([
        { model: modelId, input: 4, output: 3, cacheRead: 2, cacheWrite: 1 },
      ]);
      else expect(report).not.toHaveBeenCalled();
    } finally {
      await handle?.close();
      installCompanyUsageCapture(() => undefined);
      installExecutionReporting(undefined);
    }
  });

  it('labels the accounting row with the executing engine and bills the BYOK supplier', async () => {
    const { relay } = await setup();
    relay.beginUsage()({ input_tokens: 4, output_tokens: 3 }, 20);
    expect(state.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: `acp-plugin:${harnessKey}@${providerId}`, engineName: 'Factory Droid',
      sessionId: 'fixture-task', model: modelId, attribution: { provider: providerId, billingSource: 'provider' },
    }));
  });
});
