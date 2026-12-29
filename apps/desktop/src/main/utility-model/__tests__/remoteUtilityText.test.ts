import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { remoteProviderDisableKey, type Catalog, type ModelDisableOverrides, type Provider } from '@cindy/model-providers';

const mocks = vi.hoisted(() => ({
  utility: vi.fn(),
  hostedReserve: vi.fn(),
  catalog: { providers: [] } as unknown as import('@cindy/model-providers').Catalog,
  hidden: new Set<string>(),
}));

vi.mock('../oneShotCandidates.js', () => ({ requestUtilityText: mocks.utility }));
vi.mock('../../maker-host/index.js', () => ({ getMaker: () => ({}) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopSelectableCatalog: () => mocks.catalog }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../../maker-host/provider-order-store.js', () => ({ readProviderOrder: () => [] }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  getModelVisibilityOverride: (_agent: string, _provider: string, model: string) => mocks.hidden.has(model) ? false : undefined,
}));
vi.mock('../oneshotProviderUsability.js', () => ({ hasOneshotProviderCredential: () => true }));
vi.mock('../../device-link/providerShareReserveRuntime.js', () => ({ resolveDesktopHostedReservePercent: mocks.hostedReserve }));

import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import type { RemoteDecisionsAccess } from '../../cindy-evaluate/remoteDecisions.js';
import { createRemoteUtilityText } from '../remoteUtilityText.js';
import { pickHostedUtilityModel } from '../remoteUtilityTextClient.js';
import { listHostedUtilityModels, runHostedUtilityText } from '../remoteUtilityTextHost.js';
import type { RemoteUtilityRoute, RemoteUtilityTextOptions } from '../remoteUtilityTextTypes.js';

const SHARED = 'share:share-alpha';
const GUEST = providerShareGuestPeer('share-alpha', 'member-1', 'guest-dev');
const SHARED_PIN = `remote-cat:${encodeURIComponent(SHARED)}:cat:team:codex:small`;
const OWN_PIN = 'remote-cat:dev-mac:cat:team:codex:small';
const sharedRoute: RemoteUtilityRoute = { agentDeviceId: SHARED, providerId: 'team', agentKind: 'codex', model: 'small' };
const share: ProviderShareReceived = {
  shareId: 'share-alpha', memberId: 'member-1', providerId: 'team', providerLabel: 'Team AI',
  hostDeviceId: 'host-dev', deviceName: 'Alice Mac', hostOnline: true, hostCapable: true, status: 'active',
  owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' },
};

function provider(id: string, name: string, models: string[], agents: readonly ('codex' | 'claude-code' | 'pi')[] = ['codex']): Provider {
  return {
    id, name, source: 'user', agents: [...agents], auth: { method: 'apiKey' },
    routing: Object.fromEntries(agents.map(agent => [agent, { upstream: `https://${id}.example/v1`, wireProtocol: 'openai-chat', authStrategy: 'api-key-header' }])),
    models: Object.fromEntries(agents.map(agent => [agent, models.map(model => ({ id: model, name: model.toUpperCase(), contextWindow: 100_000 }))])),
  } as unknown as Provider;
}

const requestOptions = (extra: Partial<RemoteUtilityTextOptions> = {}): RemoteUtilityTextOptions => ({
  signal: new AbortController().signal, timeoutMs: 10_000, beforeDispatch: async () => true, ...extra,
});

let runsRoot = '';
let hosts: ReturnType<typeof createRemoteAgentHost>[] = [];

beforeEach(async () => {
  runsRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-utility-'));
  mocks.utility.mockReset();
  mocks.hostedReserve.mockReset();
  mocks.hidden.clear();
  mocks.catalog = { providers: [provider('team', 'Internal account name', ['small', 'hidden']), provider('private', 'Private', ['secret'])] } as unknown as Catalog;
});

afterEach(async () => {
  await Promise.all(hosts.map(host => host.dispose()));
  hosts = [];
  await fsp.rm(runsRoot, { recursive: true, force: true });
});

function executionHost(extra: Partial<Parameters<typeof createRemoteAgentHost>[0]> = {}) {
  const host = createRemoteAgentHost({
    isAgentAvailable: () => true,
    startHosted: async () => { throw new Error('unused'); },
    isControllerAuthorized: () => true,
    checkHostedReserve: async () => 'ok' as const,
    controllerTrust: controller => controller === GUEST ? 'guest' : 'owner',
    providerAccess: { resolve: async () => 'team', isAllowed: id => id === 'team' },
    utilityText: {
      list: (_controller, isGuest, isAllowed) => listHostedUtilityModels({ isGuest, guestProviderId: isGuest ? 'team' : undefined, isAllowed }),
      supportsLocalModel: (providerId, model, agentKind) => !!pickHostedUtilityModel(
        listHostedUtilityModels({ isGuest: true, guestProviderId: providerId, isAllowed: () => true }),
        { model, agentKind },
      ),
      run: (request, assertAllowed, signal, onUsage, ownComputer) =>
        runHostedUtilityText({ request, assertAllowed, signal, onUsage, ownComputer }),
    },
    checkHostedReserve: async () => 'ok' as const,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot,
    ...extra,
  });
  hosts.push(host);
  return host;
}

function controller(host: ReturnType<typeof createRemoteAgentHost>, extra: Partial<RemoteDecisionsAccess> = {}, now?: () => number) {
  const state = { share: share as ProviderShareReceived | null, overrides: {} as ModelDisableOverrides, owner: 'me' };
  const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[], options?: { preSend?: () => void }): Promise<InvokeResultPayload> => {
    options?.preSend?.();
    try {
      return { ok: true, result: await host.handle(deviceId === SHARED ? GUEST : 'my-other-computer', args[0]) };
    } catch (error) {
      return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
    }
  });
  const access: RemoteDecisionsAccess = {
    captureOwner: () => { const owner = state.owner; return () => state.owner === owner; },
    listLocations: async () => [{ agentDeviceId: 'dev-mac', name: 'Studio Mac' }, { agentDeviceId: SHARED, name: 'Team AI · Alice' }],
    findReceivedShare: id => id === 'share-alpha' ? state.share : null,
    readDisableOverrides: () => state.overrides,
    invoke,
    ...extra,
  };
  return { state, invoke, remote: createRemoteUtilityText(() => access, now) };
}

const sent = (invoke: ReturnType<typeof controller>['invoke'], action: string) =>
  invoke.mock.calls.filter(([, , args]) => (args[0] as { action?: string }).action === action);

describe('remote auxiliary models', () => {
  it('lists shared and own-computer models without leaking hidden, private, or internal names to a guest', async () => {
    mocks.hidden.add('hidden');
    const { remote } = controller(executionHost());
    expect(remote.options()).toEqual([]);
    expect(await remote.refresh()).toBe(true);
    expect(remote.options()).toEqual([
      expect.objectContaining({ id: OWN_PIN, group: 'Internal account name · Studio Mac', modelName: 'SMALL', available: true }),
      expect.objectContaining({ id: SHARED_PIN, group: 'Team AI · Alice', providerId: 'team', modelId: 'small', available: true }),
    ]);
  });

  it('runs the selected model on the sharing computer, records member usage, and returns its text', async () => {
    const recordGuestUsage = vi.fn();
    mocks.utility.mockImplementation(async (_maker, _prompt, opts) => {
      expect(await opts.beforeDispatch()).toBe(true);
      opts.onUsage({ inputTokens: 12, outputTokens: 3 }, { model: 'small' });
      return { ok: true, text: 'A short title', providerId: 'team', model: 'small', transport: 'litellm-chat-completions' };
    });
    const { remote, invoke } = controller(executionHost({ recordGuestUsage }));
    await expect(remote.request(sharedRoute, 'Name this chat', requestOptions({ maxTokens: 32, responseInstructions: 'Title only' })))
      .resolves.toEqual({ ok: true, text: 'A short title' });
    expect(mocks.utility).toHaveBeenCalledExactlyOnceWith({}, 'Name this chat', expect.objectContaining({
      providerId: 'team', agentKind: 'codex', model: 'small', maxTokens: 32, responseInstructions: 'Title only',
    }));
    expect(recordGuestUsage).toHaveBeenCalledExactlyOnceWith(GUEST, expect.objectContaining({
      providerId: 'team', samples: [expect.objectContaining({ model: 'small', turns: 1, inputTokens: 12, outputTokens: 3 })],
    }));
    await vi.waitFor(() => expect(sent(invoke, 'release')).toHaveLength(1));
  });

  it('refuses a model the owner did not share even when the request names it directly', async () => {
    const { remote } = controller(executionHost());
    await expect(remote.request({ ...sharedRoute, providerId: 'private', model: 'secret' }, 'hello', requestOptions()))
      .resolves.toEqual({ ok: false, status: 'skipped', reason: 'model_unavailable' });
    mocks.hidden.add('small');
    await expect(remote.request(sharedRoute, 'hello', requestOptions()))
      .resolves.toEqual({ ok: false, status: 'skipped', reason: 'model_unavailable' });
    expect(mocks.utility).not.toHaveBeenCalled();
  });

  it('relays an upstream failure without its message', async () => {
    mocks.utility.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [{
      providerId: 'team', model: 'small', transport: 'litellm-chat-completions', status: 'failed', reason: 'http_error',
      httpStatus: 429, quotaExhausted: true, upstreamMessage: 'account alice@example.test exhausted',
    }] });
    const { remote } = controller(executionHost());
    await expect(remote.request(sharedRoute, 'hello', requestOptions()))
      .resolves.toEqual({ ok: false, status: 'failed', reason: 'http_error', httpStatus: 429, quotaExhausted: true });
  });

  it.each([
    { caller: 'a guest', agentDeviceId: SHARED, guest: true },
    { caller: 'another computer of the owner', agentDeviceId: 'dev-mac', guest: false },
  ])('applies the host reserve to auxiliary text from $caller', async ({ agentDeviceId, guest }) => {
    const { remote } = controller(executionHost());
    const route = { ...sharedRoute, agentDeviceId };
    mocks.hostedReserve.mockReturnValue(20);
    mocks.utility.mockResolvedValue({ ok: false, reason: 'no_candidate', attempts: [{
      providerId: 'team', model: 'small', transport: 'codex-responses', status: 'skipped', reason: 'not_authenticated',
    }] });
    await expect(remote.request(route, 'hello', requestOptions()))
      .resolves.toEqual({ ok: false, status: 'skipped', reason: 'not_authenticated' });
    expect(mocks.hostedReserve).toHaveBeenCalledExactlyOnceWith({ providerId: 'team', guest });
    expect(mocks.utility).toHaveBeenLastCalledWith({}, 'hello', expect.objectContaining({ reservePercent: 20 }));

    mocks.hostedReserve.mockReturnValue(undefined);
    mocks.utility.mockResolvedValue({ ok: true, text: 'Sent', providerId: 'team', model: 'small', transport: 'codex-responses' });
    await expect(remote.request(route, 'hello', requestOptions())).resolves.toEqual({ ok: true, text: 'Sent' });
    expect(mocks.utility.mock.lastCall?.[2]).not.toHaveProperty('reservePercent');
  });

  it('sends nothing when the share is paused, offline, disabled, or cancelled before dispatch', async () => {
    const { remote, invoke, state } = controller(executionHost());
    state.share = { ...share, status: 'paused' };
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toMatchObject({ reason: 'model_unavailable' });
    state.share = { ...share, hostOnline: false };
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toMatchObject({ reason: 'agent_unavailable' });
    state.share = share;
    state.overrides = { disabledModels: {}, disabledProviders: { [remoteProviderDisableKey('dev-mac', 'team')]: true } };
    await expect(remote.request({ ...sharedRoute, agentDeviceId: 'dev-mac' }, 'hello', requestOptions())).resolves.toMatchObject({ reason: 'model_unavailable' });
    await expect(remote.request(sharedRoute, 'hello', requestOptions({ beforeDispatch: async () => false }))).resolves.toMatchObject({ status: 'failed' });
    expect(sent(invoke, 'start')).toEqual([]);
  });

  it('drops a result when the share is revoked while the model is running', async () => {
    const { remote, state } = controller(executionHost());
    mocks.utility.mockImplementation(async () => {
      state.share = null;
      return { ok: true, text: 'late', providerId: 'team', model: 'small', transport: 'litellm-chat-completions' };
    });
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toEqual({ ok: false, status: 'skipped', reason: 'model_unavailable' });
  });

  it('hides older computers and reports them as unsupported instead of sending the prompt', async () => {
    const { remote, invoke } = controller(executionHost({ utilityText: undefined }));
    await remote.refresh();
    expect(remote.options()).toEqual([]);
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toEqual({ ok: false, status: 'skipped', reason: 'unsupported_transport' });
    expect(sent(invoke, 'start')).toEqual([]);
  });

  it('describes saved selections and keeps the last list when a computer stops answering', async () => {
    let clock = 0;
    const { remote, state, invoke } = controller(executionHost(), {}, () => clock);
    expect(remote.describe(sharedRoute)).toEqual({ status: 'unknown', modelName: 'small', sourceName: 'Team AI · Alice' });
    await remote.refresh();
    expect(remote.describe(sharedRoute)).toEqual({ status: 'ready', modelName: 'SMALL', sourceName: 'Team AI · Alice' });
    expect(remote.describe({ ...sharedRoute, model: 'gone' }).status).toBe('missing');
    expect(remote.describe({ ...sharedRoute, agentDeviceId: 'dev-gone' }).status).toBe('offline');
    const calls = invoke.mock.calls.length;
    expect(await remote.refresh()).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(calls);
    clock = 60_000;
    invoke.mockResolvedValue({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } });
    expect(await remote.refresh()).toBe(false);
    expect(remote.options()).toHaveLength(4);
    state.share = { ...share, hostOnline: false };
    expect(remote.describe(sharedRoute).status).toBe('offline');
    expect(remote.options().some(option => option.id === SHARED_PIN)).toBe(false);
    state.owner = 'someone-else';
    expect(remote.options()).toEqual([]);
  });

  it('invalidates a captured route when its share changes', () => {
    const { remote, state } = controller(executionHost());
    const current = remote.captureRoute(sharedRoute);
    state.share = { ...share, hostOnline: false };
    expect(current()).toBe(true);
    state.share = { ...share, memberId: 'member-2' };
    expect(current()).toBe(false);
  });

  it('runs a provider-group share on a member that supports auxiliary text', async () => {
    const reply = { state: 'complete', model: 'small', providerId: 'member', result: { ok: true, text: 'From member' } };
    const invokeMember = vi.fn(async ([request]: unknown[]) => {
      const { op, action } = request as { op: string; action?: string };
      if (op === 'caps') return { version: 1, maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 8192, utilityText: true };
      if (action === 'list') return { models: [{ id: 'small', providerId: 'member', agentKind: 'codex', modelName: 'Small' }] };
      return action === 'start' ? { accepted: true } : action === 'read' ? reply : {};
    });
    const invokeOld = vi.fn(async () => ({ version: 1, maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 8192 }));
    const plan = vi.fn(async ({ exclude }: { exclude?: ReadonlySet<string> }) => exclude?.has('old')
      ? { kind: 'member' as const, sameAccount: true, memberKey: 'new', agentDeviceId: 'new-computer', providerId: 'member' }
      : { kind: 'member' as const, sameAccount: true, memberKey: 'old', agentDeviceId: 'old-computer', providerId: 'member' });
    const { remote } = controller(executionHost({
      groupRelay: {
        plan, connect: deviceId => ({ invoke: deviceId === 'old-computer' ? invokeOld : invokeMember, poller: {} as never }),
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), async forget() {},
      },
      decisionMemberAllowed: () => true,
    }));
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toEqual({ ok: true, text: 'From member' });
    expect(invokeOld).toHaveBeenCalledOnce();
    expect(invokeMember).toHaveBeenCalledWith([expect.objectContaining({ op: 'utility-text', action: 'start', providerId: 'member', prompt: 'hello' })]);
    expect(mocks.utility).not.toHaveBeenCalled();
  });

  it('refuses cross-engine fallback to a same-named Pi model and marks the missing Codex route unavailable', async () => {
    mocks.catalog = { providers: [provider('team', 'Custom Gateway', ['codex/gpt-6-luna'], ['pi'])] } as unknown as Catalog;
    const codexRoute: RemoteUtilityRoute = { agentDeviceId: 'dev-mac', providerId: 'team', agentKind: 'codex', model: 'codex/gpt-6-luna' };
    const piRoute: RemoteUtilityRoute = { ...codexRoute, agentKind: 'pi' };
    const { remote } = controller(executionHost());
    await remote.refresh();
    expect(remote.describe(codexRoute).status).toBe('missing');
    expect(remote.describe(piRoute).status).toBe('ready');

    await expect(remote.request(codexRoute, 'Plan a weekend ride', requestOptions()))
      .resolves.toEqual({ ok: false, status: 'skipped', reason: 'model_unavailable' });
    expect(mocks.utility).not.toHaveBeenCalled();

    mocks.utility.mockResolvedValueOnce({
      ok: true, text: 'Weekend ride', providerId: 'team', model: 'codex/gpt-6-luna', transport: 'litellm-chat-completions',
    });
    await expect(remote.request(piRoute, 'Plan a weekend ride', requestOptions()))
      .resolves.toEqual({ ok: true, text: 'Weekend ride' });
    expect(mocks.utility).toHaveBeenCalledExactlyOnceWith({}, 'Plan a weekend ride', expect.objectContaining({
      providerId: 'team', agentKind: 'pi', model: 'codex/gpt-6-luna',
    }));
  });

  it('preserves exact and chatgpt-prefixed matching within the same engine without crossing engines', () => {
    const models = [
      { id: 'gpt-6-luna', agentKind: 'pi' },
      { id: 'chatgpt/gpt-6-luna', agentKind: 'codex' },
    ];
    expect(pickHostedUtilityModel(models, { model: 'gpt-6-luna', agentKind: 'codex' }))
      .toEqual({ id: 'chatgpt/gpt-6-luna', agentKind: 'codex' });
    expect(pickHostedUtilityModel(
      [...models, { id: 'gpt-6-luna', agentKind: 'codex' }],
      { model: 'gpt-6-luna', agentKind: 'codex' },
    )).toEqual({ id: 'gpt-6-luna', agentKind: 'codex' });
    expect(pickHostedUtilityModel(
      [{ id: 'chatgpt/gpt-6-luna', agentKind: 'pi' }],
      { model: 'gpt-6-luna', agentKind: 'codex' },
    )).toBeUndefined();
  });

  it('skips provider-group local and remote members that only offer another engine for the requested model', async () => {
    mocks.catalog = { providers: [provider('team', 'Local Pi Only', ['small'], ['pi'])] } as unknown as Catalog;
    const reply = { state: 'complete', model: 'small', providerId: 'member', result: { ok: true, text: 'From codex member' } };
    const invokePiOnly = vi.fn(async ([request]: unknown[]) => {
      const { op, action } = request as { op: string; action?: string };
      if (op === 'caps') return { version: 1, maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 8192, utilityText: true };
      if (action === 'list') return { models: [{ id: 'small', providerId: 'member', agentKind: 'pi', modelName: 'Small Pi' }] };
      throw new Error('pi-only member should not be started for codex request');
    });
    const invokeCodex = vi.fn(async ([request]: unknown[]) => {
      const { op, action } = request as { op: string; action?: string };
      if (op === 'caps') return { version: 1, maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 8192, utilityText: true };
      if (action === 'list') return { models: [{ id: 'small', providerId: 'member', agentKind: 'codex', modelName: 'Small Codex' }] };
      return action === 'start' ? { accepted: true } : action === 'read' ? reply : {};
    });
    const plan = vi.fn(async ({ exclude }: { kind: string; exclude?: ReadonlySet<string> }) => {
      if (!exclude?.has('local')) return { kind: 'local' as const };
      if (!exclude?.has('pi-only')) {
        return { kind: 'member' as const, sameAccount: true, memberKey: 'pi-only', agentDeviceId: 'pi-computer', providerId: 'member' };
      }
      return { kind: 'member' as const, sameAccount: true, memberKey: 'codex-ok', agentDeviceId: 'codex-computer', providerId: 'member' };
    });
    const { remote } = controller(executionHost({
      groupRelay: {
        plan,
        connect: deviceId => ({ invoke: deviceId === 'pi-computer' ? invokePiOnly : invokeCodex, poller: {} as never }),
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), async forget() {},
      },
      decisionMemberAllowed: () => true,
    }));
    await expect(remote.request(sharedRoute, 'hello', requestOptions())).resolves.toEqual({ ok: true, text: 'From codex member' });
    expect(plan.mock.calls.every(([arg]) => arg.kind === 'codex')).toBe(true);
    expect(invokePiOnly).toHaveBeenCalledWith([expect.objectContaining({ op: 'utility-text', action: 'list' })]);
    expect(invokeCodex).toHaveBeenCalledWith([expect.objectContaining({
      op: 'utility-text', action: 'start', providerId: 'member', agentKind: 'codex', model: 'small', prompt: 'hello',
    })]);
    expect(mocks.utility).not.toHaveBeenCalled();
  });
});
