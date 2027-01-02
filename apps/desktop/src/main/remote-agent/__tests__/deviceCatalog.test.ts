import { remoteProviderDisableKey } from '@cindy/model-providers';
import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2 } from '@cindy/device-link';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { deviceSubscriptionKind, readKnownDeviceProvider, resetDeviceProviderFactsForTests } from '../../maker-host/device-provider-facts.js';
import { parseDeviceProviderViews, readDeviceProviderViews } from '../controller/deviceCatalog';
import {
  readRemotePluginEngines,
  readRemoteProviderRoute,
  readRemoteVisibleProviders,
} from '../controller/deviceCatalog.desktop.js';
import {
  isConnectionUnreachableError,
  isRemoteLocationUnavailableError,
  modelGroupFailureScope,
} from '../../maker-ipc/botCandidateRecovery.js';

const disabled = vi.hoisted(() => ({ providers: {} as Record<string, boolean> }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({ disabledProviders: disabled.providers }) }));
beforeEach(() => { disabled.providers = {}; });
const deviceLink = vi.hoisted(() => ({ remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../device-link', () => deviceLink);

const provider = (overrides: Record<string, unknown> = {}) => ({
  id: 'spark',
  name: 'Spark',
  agents: ['claude-code', 'pi'],
  connected: true,
  models: { pi: [{ id: 'spark/qwen', name: 'Qwen' }, { id: '' }, { name: 'no id' }] },
  ...overrides,
});

it('remembers how the other computer bills a provider, including one it does not offer and one it later drops', async () => {
  resetDeviceProviderFactsForTests();
  const own = { id: 'grok-two', agents: ['pi'], auth: { method: 'oauth', native: 'xai' }, access: { kind: 'subscription' } };
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: true, result: { providers: [provider(own)] } })
    .mockResolvedValueOnce({ ok: true, result: { providers: [provider()] } });
  expect(await readDeviceProviderViews(deviceLink.remoteBackgroundInvoke, 'lender')).toEqual([]);
  await readDeviceProviderViews(deviceLink.remoteBackgroundInvoke, 'lender');
  const known = readKnownDeviceProvider('lender', 'grok-two');
  expect(deviceSubscriptionKind('grok-two', known)).toBe('xai');
  expect(readKnownDeviceProvider('another', 'grok-two')).toBeUndefined();
  expect(deviceSubscriptionKind('spark', readKnownDeviceProvider('lender', 'spark'))).toBeNull();
});

describe('parseDeviceProviderViews', () => {
  it('keeps valid providers, drops models without an id and fills defaults', () => {
    const [view] = parseDeviceProviderViews({ providers: [provider()] });
    expect(view.models.pi).toEqual([{ id: 'spark/qwen', name: 'Qwen', efforts: [], defaultEffort: null }]);
    expect(view.routing).toEqual({ 'claude-code': {}, pi: {} });
  });

  it('keeps routing the other computer sent and the model tuning it reported', () => {
    const [view] = parseDeviceProviderViews({ providers: [provider({
      routing: { pi: { kind: 'native' } },
      models: { pi: [{ id: 'm', name: 'M', efforts: ['low'], defaultEffort: 'low' }] },
    })] });
    expect(view.routing).toEqual({ pi: { kind: 'native' }, 'claude-code': {} });
    expect(view.models.pi?.[0]).toMatchObject({ efforts: ['low'], defaultEffort: 'low' });
  });

  it('skips malformed providers instead of failing the whole list', () => {
    expect(parseDeviceProviderViews({ providers: [
      provider({ id: '' }),
      provider({ agents: 'pi' }),
      provider({ connected: 'yes' }),
      provider({ models: { pi: 'nope' } }),
      null,
      provider({ id: 'ok' }),
    ] }).map((view) => view.id)).toEqual(['ok']);
  });

  it('rejects responses that are not a provider list', () => {
    expect(() => parseDeviceProviderViews(null)).toThrow(/Invalid provider list/);
    expect(() => parseDeviceProviderViews({ providers: {} })).toThrow(/Invalid provider list/);
  });
});

describe('readDeviceProviderViews', () => {
  it('resolves an implicit Claude source from the target catalog and rejects an unknown route', async () => {
    const model = 'claude-opus-5-5';
    deviceLink.remoteBackgroundInvoke.mockResolvedValue({ ok: true, result: { providers: [
      provider({ id: 'private-claude', remoteInvocationEnabled: false, models: { 'claude-code': [{ id: model }] } }),
      provider({ id: 'target-account', remoteInvocationEnabled: true, auth: { method: 'oauth', native: 'claude' },
        models: { 'claude-code': [{ id: model }] } }),
    ] } });
    await expect(readRemoteProviderRoute({ agentDeviceId: 'device-b', agentKind: 'claude-code', providerId: null, model }))
      .resolves.toMatchObject({ provider: { id: 'target-account' } });
    await expect(readRemoteProviderRoute({ agentDeviceId: 'device-b', agentKind: 'claude-code', providerId: null, model: 'missing' }))
      .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });

  it.each([
    { label: 'missing flag', contextWindowVerified: undefined, expected: null },
    { label: 'inherited default', contextWindowVerified: false, expected: null },
    { label: 'stale view', contextWindowVerified: true, stale: true, expected: null },
    { label: 'shared group', contextWindowVerified: true, groupSize: 2, expected: null },
    { label: 'confirmed destination', contextWindowVerified: true, expected: 200_000 },
  ])('requires proof of the actual execution window ($label)', async ({ contextWindowVerified, stale, groupSize, expected }) => {
    const model = 'spark/qwen';
    deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({
      ok: true, result: {
        providers: [provider({
          remoteInvocationEnabled: true, groupSize,
          models: { pi: [{ id: model, contextWindow: 200_000, contextWindowVerified }] },
        })],
        ...(stale ? { providerContinuity: { stale: true, remainingMs: 1000 } } : {}),
      },
    });
    const agentDeviceId = groupSize ? 'share:s1' : 'device-b';
    await expect(readRemoteProviderRoute({ agentDeviceId, agentKind: 'pi', providerId: 'spark', model }))
      .resolves.toMatchObject({ model: { contextWindow: 200_000 }, verifiedContextWindow: expected });
  });

  it('honors custom user provider contextWindowOverride for peer handoff while keeping provider shares capped', async () => {
    const model = 'Qwen3.8-FN-NVFP4-DQ6_K';
    const basalt = provider({
      id: 'basalt',
      source: 'user',
      auth: { method: 'apiKey' },
      remoteInvocationEnabled: true,
      models: {
        pi: [{
          id: model,
          contextWindow: 262_144,
          contextWindowMax: 262_144,
          contextWindowVerified: true,
          contextWindowOverride: 524_288,
        }],
      },
    });
    deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: true, result: { providers: [basalt] } });
    const peerRoute = await readRemoteProviderRoute({
      agentDeviceId: 'device-b',
      agentKind: 'pi',
      providerId: 'basalt',
      model,
    });
    expect(peerRoute.verifiedContextWindow).toBe(524_288);
    expect(peerRoute.resolveHandoffWindow(300_000)).toBe(300_000);

    deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: true, result: { providers: [basalt] } });
    const shareRoute = await readRemoteProviderRoute({
      agentDeviceId: 'share:s1',
      agentKind: 'pi',
      providerId: 'basalt',
      model,
    });
    expect(shareRoute.verifiedContextWindow).toBe(262_144);
    expect(shareRoute.resolveHandoffWindow(524_288)).toBe(262_144);
  });

  it('asks the other computer for its provider list with the controller capabilities', async () => {
    const invoke = vi.fn(async () => ({ ok: true, result: { providers: [provider({ remoteInvocationEnabled: true })] } }));
    expect((await readDeviceProviderViews(invoke, 'device-b')).map((view) => view.id)).toEqual(['spark']);
    expect(invoke).toHaveBeenCalledWith('device-b', 'maker:provider:list', [
      { capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] },
    ]);
  });

  it('keeps only the providers that computer allows for remote use', async () => {
    const invoke = vi.fn(async () => ({ ok: true, result: { providers: [
      provider({ id: 'shared', remoteInvocationEnabled: true }),
      provider({ id: 'private', remoteInvocationEnabled: false }),
      provider({ id: 'legacy' }),
    ] } }));
    expect((await readDeviceProviderViews(invoke, 'device-b')).map((view) => view.id)).toEqual(['shared']);
  });

  it('keeps the error code when the other computer cannot answer', async () => {
    const invoke = vi.fn(async () => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } }));
    await expect(readDeviceProviderViews(invoke, 'device-b')).rejects.toMatchObject({ message: 'offline', code: 'DEVICE_OFFLINE' });
  });

  it.each([
    ['share:s1', {}, true],
    ['share:s1', { groupMember: true }, false],
    ['device-b', {}, false],
  ] as const)('reads a signed-out group on %s %o (connected=%s)', async (deviceId, options, connected) => {
    const invoke = vi.fn(async () => ({ ok: true, result: { providers: [
      provider({ remoteInvocationEnabled: true, connected: false, groupSize: 3 }),
    ] } }));
    const [view] = await readDeviceProviderViews(invoke, deviceId, options);
    expect(view).toMatchObject({ id: 'spark', connected });
  });

  it.each([
    ['share:s1', { groupSize: 3 }, true],
    ['share:s1', {}, false],
    ['device-b', { groupSize: 3 }, false],
  ] as const)('checks a signed-out route on %s %o (accepted=%s)', async (agentDeviceId, extra, accepted) => {
    deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: true, result: { providers: [
      provider({ remoteInvocationEnabled: true, connected: false, ...extra }),
    ] } });
    const route = readRemoteProviderRoute({ agentDeviceId, agentKind: 'pi', providerId: 'spark', model: 'spark/qwen' });
    if (accepted) await expect(route).resolves.toMatchObject({ provider: { id: 'spark' }, model: { id: 'spark/qwen' } });
    else await expect(route).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });
});

it('applies receiving-client stop to only that device and provider, retaining the original catalog', async () => {
  disabled.providers[remoteProviderDisableKey('device-b', 'spark')] = true;
  const offered = provider({ remoteInvocationEnabled: true });
  const invoke = vi.fn(async () => ({ ok: true, result: { providers: [offered] } }));
  expect((await readDeviceProviderViews(invoke, 'device-b'))[0].suspended).toBe(true);
  expect((await readDeviceProviderViews(invoke, 'device-c'))[0].suspended).not.toBe(true);
  expect(offered).not.toHaveProperty('suspended');
  delete disabled.providers[remoteProviderDisableKey('device-b', 'spark')];
  expect((await readDeviceProviderViews(invoke, 'device-b'))[0].suspended).not.toBe(true);
});
it('rejects an explicitly selected stopped remote route instead of falling back', async () => {
  disabled.providers[remoteProviderDisableKey('device-b', 'spark')] = true;
  deviceLink.remoteBackgroundInvoke.mockResolvedValue({ ok: true, result: { providers: [provider({ remoteInvocationEnabled: true })] } });
  await expect(readRemoteProviderRoute({ agentDeviceId: 'device-b', agentKind: 'pi', providerId: 'spark', model: 'spark/qwen' })).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

it('explains a remote Cindy update when checking whether a plugin engine can run', async () => {
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({
    ok: false, error: { code: 'IPC_ERROR', message: 'CINDY_APP_UPGRADING' },
  });
  await expect(readRemotePluginEngines('device-b', { forAdmission: true })).rejects.toMatchObject({
    message: '[REMOTE_AGENT_UNAVAILABLE] Cindy is updating on the remote computer. Try again after the update finishes.',
  });
});

it.each([
  ['CINDY_DAEMON_UPGRADING', 'Cindy is updating on the remote computer. Try again after the update finishes.'],
  ['CINDY_UPSTREAM_DISCONNECTED', 'The Cindy app on the remote computer is not responding to its background service. Check that Cindy is running there, then try again.'],
])('explains the exact remote marker %s without changing how the failure is classified', async (marker, reason) => {
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: marker } });
  const error = await readRemotePluginEngines('device-b', { forAdmission: true }).then(() => null, (caught: Error) => caught);
  expect(error?.message).toBe(`[REMOTE_AGENT_UNAVAILABLE] ${reason}`);
  const classify = (message: string) => {
    const signals = { reason: 'LAZY_CREATE_FAILED', message };
    return [isConnectionUnreachableError(signals), isRemoteLocationUnavailableError(signals), modelGroupFailureScope(signals)];
  };
  const generic = '[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.';
  for (const prefix of ['', 'schedule route unavailable: ']) {
    expect(classify(`${prefix}${error?.message}`)).toEqual(classify(`${prefix}${generic}`));
  }
});

it.each([
  ['IPC_ERROR', 'CINDY_UPSTREAM_DISCONNECTED: extra details', { forAdmission: true }],
  ['PERMISSION_DENIED', 'CINDY_UPSTREAM_DISCONNECTED', { forAdmission: true }],
  ['IPC_ERROR', 'CINDY_UPSTREAM_DISCONNECTED', {}],
  ['IPC_ERROR', 'CINDY_UPSTREAM_SUPERSEDED', { forAdmission: true }],
  ['IPC_ERROR', 'CINDY_APP_UPGRADING: extra details', { forAdmission: true }],
  ['PERMISSION_DENIED', 'CINDY_APP_UPGRADING', { forAdmission: true }],
  ['IPC_ERROR', 'CINDY_APP_UPGRADING', { catalog: true, forAdmission: true }],
  ['IPC_ERROR', 'CINDY_APP_UPGRADING', {}],
] as const)('keeps other remote plugin failures generic (%s, %s, %j)', async (code, message, options) => {
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: false, error: { code, message } });
  await expect(readRemotePluginEngines('device-b', options)).rejects.toMatchObject({
    message: '[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.',
  });
});

it('treats refused remote plugins as absent only for catalog discovery and keeps transient failures retryable', async () => {
  for (const [code, message] of [
    ['CHANNEL_NOT_ALLOWED', 'unsupported'], ['PERMISSION_DENIED', 'denied'], ['IPC_ERROR', '[PERMISSION_DENIED] denied'],
  ]) {
    deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: false, error: { code, message } });
    await expect(readRemotePluginEngines('device-b', { catalog: true })).resolves.toEqual([]);
  }
  expect(deviceLink.remoteBackgroundInvoke).toHaveBeenLastCalledWith(
    'device-b', expect.any(String), [{ includeIcons: false, staleWhileRevalidate: true }], { emptyPluginListOnShareRefusal: true },
  );
  deviceLink.remoteBackgroundInvoke.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'ACCESS_REVOKED' }));
  await expect(readRemotePluginEngines('device-b', { catalog: true })).resolves.toEqual([]);
  deviceLink.remoteBackgroundInvoke.mockRejectedValueOnce(new Error('timeout'));
  await expect(readRemotePluginEngines('device-b', { catalog: true })).rejects.toThrow('timeout');
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } });
  await expect(readRemotePluginEngines('device-b', { catalog: true })).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  deviceLink.remoteBackgroundInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } });
  await expect(readRemotePluginEngines('device-b')).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

it('uses stale-while-revalidate only for display reads and forces fresh models for admission', async () => {
  deviceLink.remoteBackgroundInvoke.mockResolvedValue({ ok: true, result: { engines: [] } });
  await readRemotePluginEngines('device-b');
  expect(deviceLink.remoteBackgroundInvoke).toHaveBeenLastCalledWith(
    'device-b', expect.any(String), [{ includeIcons: false, staleWhileRevalidate: true }],
  );
  await readRemotePluginEngines('device-b', { forAdmission: true });
  expect(deviceLink.remoteBackgroundInvoke).toHaveBeenLastCalledWith(
    'device-b', expect.any(String), [{ includeIcons: false, forceRefresh: true }],
  );
});

it.each(['builtin', 'acp'] as const)(
  'forwards preSend to remoteBackgroundInvoke and aborts %s catalog read before sending when revoked mid-wait',
  async (kind) => {
    let authorized = true;
    const preSend = () => {
      if (!authorized) throw new Error('PLUGIN_REVOKED');
    };
    const waitLinkReady = Promise.withResolvers<void>();
    const wireSend = vi.fn();

    deviceLink.remoteBackgroundInvoke.mockImplementationOnce(
      async (_deviceId: string, _channel: string, _args: unknown[], options?: { preSend?: () => void }) => {
        options?.preSend?.();
        await waitLinkReady.promise;
        options?.preSend?.();
        wireSend();
        return { ok: true, result: kind === 'builtin' ? { providers: [] } : { engines: [] } };
      },
    );

    const pending = kind === 'builtin'
      ? readRemoteVisibleProviders('device-b', { live: true, preSend })
      : readRemotePluginEngines('device-b', { live: true, preSend });

    authorized = false;
    waitLinkReady.resolve();

    await expect(pending).rejects.toThrow('PLUGIN_REVOKED');
    expect(wireSend).not.toHaveBeenCalled();
  },
);
