// Desktop relay admission + real BYOK synchronizer, with fake catalog publication,
// proxy and ledger sinks. Review D/E: a live grant survives unrelated changes,
// not key rotation; accounting distinguishes the executor from the billed source.
// The loopback tests exercise transport, not these Desktop ports. Tier: unit.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ByokProvider, Provider } from '@cindy/model-providers';
import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import type { createPluginHarnessRegistry, PluginHarness } from '../../cindy-brain/pluginHarnesses.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import type { openByokModelRelay } from '../byokModelRelay.js';

type Relay = Parameters<typeof openByokModelRelay>[0];
const modelId = 'byok-fixture/sonnet';
const providerId = 'byok-fixture';
const harnessKey = 'fixture-plugin:droid';
const state = vi.hoisted(() => ({
  providers: [] as Provider[],
  generations: new Map<string, number>(),
  byokRelayApproval: true,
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
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => {
  const harness = (): PluginHarness => ({
    key: harnessKey, ghostId: 'fixture-plugin', harnessId: 'droid', name: 'Factory Droid',
    protocol: 'acp', availability: { state: 'available' }, hostModelRoutingDeclared: true,
    byokModelRelay: true, accounts: state.accounts,
    hostModelRouting: { protocols: state.runtimeMessages ? ['anthropic-messages'] : ['openai-responses'], providers: state.providersAllowed },
  });
  return {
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
  setManagedProviders: (providers: Provider[]) => { state.providers = providers; },
  onActiveCatalogChanged: () => () => {},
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
vi.mock('../pluginEngineModelCache.js', () => ({ getCachedPluginHarnessModels: () => [] }));
vi.mock('../plugin-engine-prefs-store.js', () => ({ readPluginEnginePrefs: () => ({ suspended: state.suspended, disabledModels: state.disabledModels }), onPluginEnginePrefsChanged: () => () => {} }));
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: state.send }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.fetch }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://fixture.invalid' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));
import { installCompanyUsageCapture, installExecutionReporting } from '../../usage/companyTokenFacts.js';
import { directCompanyTokenRoute } from '../../usage/companyTokenRoute.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { AgentStartupStoppedError } from '@cindy/maker-core';
import { matchingHostRoutedPluginHarnesses, pluginEngineHostProviderIdFromProviderId, pluginEngineHostRoutedProviderId, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';
import { ACP_BYOK_MODEL_RELAY_REVOKED_REASON } from '@cindy/maker-shared/error-redaction';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionSession } from '../../maker-ipc/makerSendTransaction.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { admitPluginEngineSession } from '../../maker-ipc/pluginEngineSessionAdmission.js';
import { createByokRuntime } from '../../model-access/byokRuntime.js';
import { openDesktopByokModelRelay } from '../byokModelRelay.desktop.js';

const selectedModel: ByokProvider['models'][number] = {
  id: modelId, name: 'Sonnet', mode: 'chat', contextWindow: 128000, agents: ['claude-code'],
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
};
const initial = {
  id: providerId, name: 'Enterprise fixture', connectionRevision: 1,
  models: [selectedModel],
};
type ProviderFixture = typeof initial & { imageBinding?: ByokProvider['imageBinding'] };

async function setupAuthority() {
  const runtime = createByokRuntime();
  const owner = { scope: 'fixture-owner', organizationId: 'org-fixture' };
  runtime.setOwner(owner);
  let revision = 0;
  async function sync(provider: ProviderFixture = initial, apiKey = 'invalid-fixture-key') {
    state.fetch.mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'org-fixture', revision: String(++revision), providers: [provider] })
      .mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'org-fixture', credentials: [{
        providerId, connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.fixture.example/v1', apiKey,
      }] });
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
    state.providers = [];
    state.byokRelayApproval = true;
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
    expect(state.generations.get(providerId)).not.toBe(before); // the existing Codex stamp still changes
    expect(relay.current()).toBe(true);
    await sync(next, 'invalid-rotated-fixture-key');
    expect(relay.current()).toBe(false);
  });

  // L, integration: use a real routed ACP input, Desktop grant reader, BYOK
  // runtime, relay startup and the queue/send transaction. Revoke one live
  // credential generation after the listener opens; ordinary coordinator
  // fixtures inject the resulting error and cannot see the next preflight.
  // Also exercise a disabled install whose approved receipt is still present
  // but no longer appears in the runtime list. Do not open a second listener.
  it.each([
    { scenario: 'credentials remain revoked', disabled: false, withdrawn: false },
    { scenario: 'the approved plugin is disabled', disabled: true, withdrawn: false },
    { scenario: 'Messages is withdrawn after the listener opens, before spawn', disabled: false, withdrawn: true },
  ])('retains a revoked input across Desktop relay retries when $scenario', async ({ disabled, withdrawn }) => {
    const authority = await setupAuthority();
    const actual = await vi.importActual<typeof import('../byokModelRelay.js')>('../byokModelRelay.js');
    state.opened.mockImplementationOnce(actual.openByokModelRelay)
      .mockImplementationOnce(actual.openByokModelRelay);
    if (!withdrawn) state.beforeWatch = () => {
      state.beforeWatch = undefined;
      authority.revoke();
    };
    const registryModule = await vi.importActual<typeof import('../../cindy-brain/pluginHarnesses.js')>('../../cindy-brain/pluginHarnesses.js');
    const spawn = vi.fn(async () => { throw new Error('Unexpected native spawn after protocol withdrawal'); });
    let withdrawOnce = withdrawn;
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
            state.runtimeMessages = false;
            await registry.spawn(key, { hostModelProxy: relay }).finally(() => relay?.close());
          }
        } catch (error) {
          // Same startup receipt as the production ACP connect transport.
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
        errorReason: ACP_BYOK_MODEL_RELAY_REVOKED_REASON, pendingQueue: [], recovery: null,
        unsentInputs: [{ item: { clientId: item.clientId, text: item.text } }],
      });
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
      expect(state.opened).toHaveBeenCalledOnce(); // persistent revocation never opens a listener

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
      expect(state.send).not.toHaveBeenCalled(); // no provider request in this test
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await relay?.close();
      state.opened.mockReset();
    }
  });

  // Unit: after pure routed harnesses left Model Providers settings, a stale
  // suspended pref must not strand them. Exercise the Desktop opener and its
  // live authority check, keeping the BYOK model and receipt otherwise valid.
  it('ignores a stale suspended pref only while the BYOK harness is pure host-routed', async () => {
    state.suspended = true;
    const { relay } = await setup();
    expect(state.opened).toHaveBeenCalledOnce();

    state.disabledModels = [modelId];
    expect(relay.current()).toBe(false);
    state.disabledModels = undefined;
    expect(relay.current()).toBe(true);

    // A harness with its own accounts still has a provider settings entry.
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

  // Loopback integration: real manifest/publication projection, picker, task
  // admission and Desktop relay. Omitting a runtime route must not revoke the
  // static route; an explicit incompatible publication must notify the running
  // task synchronously without waiting for another model request.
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
        expect(pick('personal-messages', 'user')).toEqual([harnessKey]); // replaces the entire static list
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

  // Unit: a previously approved receipt alone never permits a restart after
  // the current organization source stops authorizing the engine.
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

  // Review G: the existing host authorization remains authoritative when the action
  // arrives from a phone or a shared-task guest. These real async contexts previously
  // prevented the relay from opening, despite the same task and local credentials.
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

  // H3, loopback integration: real Desktop assembly plus the real relay. The existing
  // company reporting suite owns server policy / revision invalidation; this boundary
  // must capture just the actual BYOK request and deliver its usage to that service.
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
