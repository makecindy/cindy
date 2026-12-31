// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { DeviceLinkClient, PROVIDER_METADATA_TRUST_MS, PROTOCOL_VERSION, DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  type Envelope, type WsLike, type ProviderPickerModel } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import { useDeviceProviders, type UseDeviceProvidersResult } from '@/device-link/useDeviceProviders';
import {
  clearAllDeviceProviders,
  evictDeviceProviders,
  fetchDeviceProviders,
  fetchDeviceProvidersFresh,
  getCachedDeviceProviders,
  invalidateDeviceProvidersForRefresh,
  markDeviceProvidersStale,
} from '@/device-link/deviceProvidersCache';
import { createDeviceCatalogRefresh } from '@/device-link/deviceCatalogRefresh';
import { blockedSessionModelAtSend, taskModelCatalogRoutes } from '@/session/sessionModelAtSend';

const state = vi.hoisted(() => ({
  context: { connectionEpoch: 1, status: 'online', recoveringDeviceIds: new Set<string>() },
  appState: 'active',
  listeners: new Set<(next: string) => void>(),
  makers: new Map<string, { listProviders: ReturnType<typeof vi.fn> }>(),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => state.context }));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: (id: string) => state.makers.get(id),
}));
vi.mock('@/i18n', () => ({ i18n: {} }));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return state.appState; },
  addEventListener: (_: string, listener: (next: string) => void) => {
    state.listeners.add(listener);
    return { remove: () => state.listeners.delete(listener) };
  },
} }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let values: Record<string, UseDeviceProvidersResult>;
const catalog = (id: string) => ({ providers: [{ id } as ProviderView] });
const timeout = () => new Error('[DEVICE_LINK_TIMEOUT] no invoke-result');
function Probe({ deviceId, open, retained, pending }: { deviceId: string; open: boolean; retained?: ProviderPickerModel; pending?: ProviderPickerModel }) {
  values[deviceId] = useDeviceProviders(deviceId, open, retained, pending);
  return null;
}
async function render(deviceId = 'a', open = false, other = false) {
  await act(async () => root.render(createElement('div', null,
    createElement(Probe, { deviceId, open }),
    other ? createElement(Probe, { deviceId: 'b', open: false }) : null,
  )));
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function foreground(next: string) {
  await act(async () => {
    state.appState = next;
    for (const listener of state.listeners) listener(next);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  state.context = { connectionEpoch: 1, status: 'online', recoveringDeviceIds: new Set() };
  state.appState = 'active';
  state.makers.clear();
  state.makers.set('a', { listProviders: vi.fn().mockRejectedValue(timeout()) });
  state.makers.set('b', { listProviders: vi.fn().mockResolvedValue(catalog('b')) });
  values = {};
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearAllDeviceProviders();
  expect(state.listeners.size).toBe(0);
  vi.useRealTimers();
});

it('keeps the confirmed BYOK directory in the live picker and drops it on reconnection to an older computer', async () => {
  const read = state.makers.get('a')!.listProviders;
  const mobileBoundByok = { version: 1, routes: [] };
  read.mockResolvedValueOnce({ ...catalog('new'), mobileBoundByok });
  await render('a');
  expect(values.a.mobileBoundByok).toEqual(mobileBoundByok);

  let finish!: (reply: object) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  state.context = { ...state.context, connectionEpoch: 2 };
  await render('a');
  expect(values.a.mobileBoundByok).toBeUndefined();

  await act(async () => finish(catalog('old')));
  expect(values.a.ready).toBe(true);
  expect(values.a.mobileBoundByok).toBeUndefined();
});

describe('model catalog failure recovery', () => {
  const route = { agent: 'codex' as const, modelId: 'current', providerId: 'off' };
  const active = { ...catalog('on'), deferredProviderIds: ['off'], providerOrder: ['off', 'on'] };
  const reply = { providers: [{ id: 'off', suspended: true, models: { codex: [{ id: 'current' }, { id: 'sibling' }] } }] };
  const show = (retained?: ProviderPickerModel) => act(async () => {
    root.render(createElement(Probe, { deviceId: 'a', open: true, retained }));
  });

  it('shows only the bound suspended model and discards it when switching tasks', async () => {
    const read = state.makers.get('a')!.listProviders;
    let finish!: (reply: object) => void;
    read.mockResolvedValueOnce(active).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await show(route);
    expect(read.mock.calls).toEqual([[], [route]]);
    expect(values.a.ready).toBe(false);
    await show();
    await act(async () => finish(reply));
    expect(values.a.providers.map(p => p.id)).toEqual(['on']);
    read.mockResolvedValue(reply);
    await show(route);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers.map(p => p.id)).toEqual(['off', 'on']);
    expect(values.a.providers[0].models.codex?.map(m => m.id)).toEqual(['current']);
    await show();
    expect(values.a.providers.map(p => p.id)).toEqual(['on']);
  });

  it('blocks sending a hidden retained model even when the host omits its model row', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(active).mockResolvedValueOnce({
      providers: [], modelVisibilityOverrides: { 'codex:off:current': false },
    });
    await show(route);
    const session = { agentKind: route.agent, model: route.modelId, providerId: route.providerId };
    expect(blockedSessionModelAtSend(session, 'a', values.a.retainedCatalog)).toEqual({ ...route, reason: 'hidden' });
    expect(blockedSessionModelAtSend(session, 'a')).toEqual({ ...route, reason: 'checking' });
    expect(read.mock.calls).toEqual([[], [route]]);
  });

  it.each([
    { source: 'openai', deferred: 'custom', order: ['custom', 'openai'], reads: 1 },
    { source: 'xd', deferred: 'openai', order: ['xd', 'openai'], reads: 2 },
    { source: 'first', deferred: 'second', order: ['first', 'second'], reads: 1 },
    { source: 'second', deferred: 'first', order: ['first', 'second'], reads: 2 },
    { source: 'custom', deferred: 'other', order: undefined, reads: 2 },
  ])('reads only possible owners for a legacy Codex task: $source, $deferred, $order', async ({ source, deferred, order, reads }) => {
    const read = state.makers.get('a')!.listProviders;
    const model = { id: 'current', name: 'Current', efforts: [], contextWindow: 32000 };
    read.mockResolvedValueOnce({ providers: [{ id: source, agents: ['codex'], connected: true,
      routing: { codex: {} }, models: { codex: [model] } }], deferredProviderIds: [deferred], providerOrder: order })
      .mockResolvedValue({ providers: [] });
    await show({ ...route, providerId: null });
    expect(read).toHaveBeenCalledTimes(reads);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe(source);
  });

  it('keeps both the running and pending models of one suspended source private to an existing task', async () => {
    const session = { agentKind: 'codex' as const, providerId: 'off', model: 'current',
      agentSwitchIntent: { targetAgentKind: 'pi' as const, providerId: 'off', model: 'next' } };
    const { running, pending } = taskModelCatalogRoutes(session, 'a');
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(active).mockResolvedValueOnce(reply)
      .mockResolvedValueOnce({ providers: [{ id: 'off', suspended: true, models: { pi: [{ id: 'next' }] } }] });
    await act(async () => root.render(createElement(Probe, { deviceId: 'a', open: true, retained: running?.route, pending: pending?.route })));
    expect(read.mock.calls).toEqual([[], [running?.route], [pending?.route]]);
    expect(values.a.providers[0].models).toEqual({ codex: [{ id: 'current' }], pi: [{ id: 'next' }] });
    expect(blockedSessionModelAtSend(session, 'a', values.a.retainedCatalog, values.a.pendingCatalog)).toBeUndefined();
    await show(running?.route);
    expect(values.a.providers[0].models.pi).toBeUndefined();
    expect(values.a.providers[0].models.codex).toEqual([{ id: 'current' }]);
  });

  it('recovers the bound model after a timeout without reopening or refreshing the catalog', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(active).mockRejectedValueOnce(timeout()).mockResolvedValue(reply);
    await show(route);
    expect(values.a.ready).toBe(false);
    await advance(899);
    expect(read.mock.calls).toEqual([[], [route]]);
    await advance(1);
    expect(values.a.ready).toBe(true);
    expect(values.a.error).toBeNull();
    expect(values.a.providers[0].models.codex?.map(m => m.id)).toEqual(['current']);
    expect(read.mock.calls).toEqual([[], [route], [route]]);
  });

  it.each([
    ['DEVICE_LINK_TIMEOUT', 3, true],
    ['ACCESS_REVOKED', 1, false],
  ] as const)('stops retained reads after %s and exposes the final error', async (code, attempts, resumes) => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(active).mockRejectedValue(new Error(`[${code}] failed`));
    await show(route);
    await advance(60_000);
    expect(read.mock.calls).toEqual([[], ...Array.from({ length: attempts }, () => [route])]);
    expect(values.a.ready).toBe(false);
    expect(values.a.error).toContain(code);
    state.context.recoveringDeviceIds.add('b');
    await show(route);
    expect(read).toHaveBeenCalledTimes(1 + attempts);
    state.context.recoveringDeviceIds.add('a');
    await show(route);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(1 + attempts);
    read.mockResolvedValue(reply);
    state.context.recoveringDeviceIds.delete('a');
    await show(route);
    expect(values.a.ready).toBe(resumes);
    expect(read.mock.calls.slice(1 + attempts)).toEqual(resumes ? [[route]] : []);
  });

  it.each(['task change', 'catalog replacement', 'unmount'])('pauses retained retries in background and cancels on %s', async change => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(active).mockRejectedValue(timeout());
    await show(route);
    await foreground('background');
    await advance(60_000);
    expect(read.mock.calls).toEqual([[], [route]]);
    await foreground('active');
    await advance(900);
    expect(read.mock.calls).toEqual([[], [route], [route]]);
    if (change === 'task change') await show();
    if (change === 'catalog replacement') {
      await act(async () => { await fetchDeviceProvidersFresh('a', async () => catalog('replacement')); });
    }
    if (change === 'unmount') await act(async () => root.render(null));
    await advance(60_000);
    expect(read.mock.calls).toEqual([[], [route], [route]]);
    if (change !== 'unmount') {
      expect(values.a.ready).toBe(true);
      expect(values.a.providers.map(p => p.id)).toEqual([change === 'task change' ? 'on' : 'replacement']);
    }
  });

  it('mounted picker and fresh submit share the replacement after a burst invalidates a failed read', async () => {
    let fail!: (error: Error) => void;
    const read = state.makers.get('a')!.listProviders;
    read.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await render();
    const refreshRead = vi.fn().mockResolvedValue(catalog('latest'));
    const refresh = createDeviceCatalogRefresh({
      readProviders: refreshRead, readCapabilities: async () => null, connectionEpoch: () => 1,
    });
    let fresh!: Promise<unknown>;
    await act(async () => {
      for (let i = 0; i < 4; i++) refresh.notify('a');
      fresh = fetchDeviceProvidersFresh('a', refreshRead);
    });
    expect(values.a.ready).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(refreshRead).not.toHaveBeenCalled();
    await act(async () => {
      fail(timeout());
      await fresh;
    });
    await advance(1000);
    expect(refreshRead).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('latest');
    await act(async () => refresh.dispose());
  });

  it('continues recovery when an external fresh read invalidates an ordinary in-flight read', async () => {
    const read = state.makers.get('a')!.listProviders;
    await render();
    let finish!: (value: ReturnType<typeof catalog>) => void;
    await act(async () => {
      const old = fetchDeviceProviders('a', () => new Promise((resolve) => { finish = resolve; }));
      await fetchDeviceProvidersFresh('a', () => read()).catch(() => undefined);
      finish(catalog('obsolete'));
      await old;
    });
    expect(values.a.ready).toBe(false);
    read.mockResolvedValue(catalog('current'));
    await advance(900);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('current');
  });

  it('continues recovery after evict and an identical immediate failure', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] probe pending'));
    await render();
    await advance(400);
    await act(async () => {
      evictDeviceProviders('a');
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(values.a.ready).toBe(false);
    read.mockResolvedValue(catalog('new-generation'));
    await advance(900);
    expect(read).toHaveBeenCalledTimes(3);
    expect(values.a.ready).toBe(true);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('clears providers on clearAll without triggering an extra RPC on the previous account maker', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValue(catalog('old-account'));
    await render();
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('old-account');
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      clearAllDeviceProviders();
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(values.a.ready).toBe(false);
    expect(values.a.providers).toEqual([]);
    expect(values.a.error).toBeNull();
    read.mockResolvedValue(catalog('new-account'));
    state.context.connectionEpoch += 1;
    await render();
    expect(read).toHaveBeenCalledTimes(2);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('new-account');
  });

  it('keeps a second controller link and pending request intact when the first controller goes silent', async () => {
    const sockets = new Map<string, Socket>();
    let silentA = false;
    class Socket extends EventEmitter implements WsLike {
      constructor(readonly id: string) { super(); }
      close = vi.fn(() => { this.emit('close', 1000); });
      deliver(frame: Envelope) { this.emit('message', { toString: () => JSON.stringify(frame) }); }
      send(data: string) {
        const frame = JSON.parse(data) as Envelope;
        void Promise.resolve().then(() => {
          if (frame.kind === 'hello') {
            this.deliver({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
              serverProtocolVersion: PROTOCOL_VERSION, deviceId: this.id, userId: 'test-user',
            } });
          } else if (frame.dst && !(silentA && (this.id === 'a' || frame.dst === 'a'))) {
            sockets.get(frame.dst)?.deliver({ ...frame, src: this.id });
          }
        });
      }
    }
    const client = (id: string) => new DeviceLinkClient({
      getWsUrl: () => 'ws://test-relay', getToken: async () => 'fake-token',
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
      createWebSocket: () => {
        const socket = new Socket(id); sockets.set(id, socket);
        return socket;
      },
      timing: { pingIntervalMs: 1_000_000, requestTimeoutMs: 50 },
    });
    const host = client('host'), a = client('a'), b = client('b');
    let heldRequest: Envelope | undefined;
    host.onFrame((frame) => {
      if (frame.kind === 'link-open') host.sendLinkAccept(frame.src!, frame.id!, {
        appVersion: 'test', allowlistHash: 'test', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      });
      if (frame.kind === 'invoke') {
        if (frame.src === 'b') heldRequest = frame;
        else {
          if (!values.host?.error) silentA = true;
          host.sendInvokeResult('a', frame.id!, { ok: true, result: catalog('recovered') });
        }
      }
    });
    try {
      host.start(); a.start(); b.start();
      await advance(0);
      for (const socket of sockets.values()) socket.emit('open');
      await advance(0);
      const opening = Promise.all([a, b].map((controller) => controller.openLink('host', {
        controllerName: 'test-controller', protocolVersion: PROTOCOL_VERSION, appVersion: 'test',
      })));
      await advance(0); await opening;
      const bGeneration = b.getPeerLinkGeneration('host');
      const hostGeneration = host.getPeerLinkGeneration('b');
      const pending = b.invoke('host', { channel: 'local-db:sessions:list', args: [] }, 10_000);
      void pending.catch(() => undefined);
      const settled = vi.fn(); void pending.then(settled, settled);
      const read = vi.fn(async () => {
        const result = await a.invoke('host', { channel: 'maker:provider:list', args: [] }, values.host?.error ? 5_000 : 50);
        if (!result.ok) throw new Error(result.error?.message);
        return result.result;
      });
      state.makers.set('host', { listProviders: read });
      await render('host');
      await advance(50);
      expect(values.host.ready).toBe(false);
      expect(values.host.error).toContain('TIMEOUT');
      silentA = false;
      await advance(900);
      await advance(3_000);
      expect(values.host.ready).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
      expect(settled).not.toHaveBeenCalled();
      expect(b.isLinkReady('host')).toBe(true);
      expect(host.isLinkReady('b')).toBe(true);
      expect(b.getPeerLinkGeneration('host')).toBe(bGeneration);
      expect(host.getPeerLinkGeneration('b')).toBe(hostGeneration);
      for (const socket of sockets.values()) expect(socket.close).not.toHaveBeenCalled();
      host.sendInvokeResult('b', heldRequest!.id!, { ok: true, result: ['uninterrupted'] });
      await advance(0);
      expect(await pending).toEqual({ ok: true, result: ['uninterrupted'] });
    } finally {
      await act(async () => root.render(null));
      a.stop(); b.stop(); host.stop();
    }
  });

  it('recovers without a new relay epoch and leaves another device untouched', async () => {
    const read = state.makers.get('a')!.listProviders;
    await render('a', false, true);
    expect(values.a.ready).toBe(false);
    expect(values.a.error).toContain('TIMEOUT');
    read.mockResolvedValue(catalog('recovered'));
    await advance(900);
    expect(values.a.ready).toBe(true);
    expect(values.a.error).toBeNull();
    expect(values.a.providers[0].id).toBe('recovered');
    expect(state.makers.get('b')!.listProviders).toHaveBeenCalledTimes(1);
    expect(values.b.ready).toBe(true);
    expect(state.context.connectionEpoch).toBe(1);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reopening a failed picker retries immediately, including a retained stale cache', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValue(catalog('old'));
    await render();
    await act(async () => {
      await fetchDeviceProvidersFresh('a', async () => { throw timeout(); }).catch(() => undefined);
    });
    expect(values.a.ready).toBe(false);
    read.mockResolvedValue(catalog('new'));
    await render('a', true);
    await advance(0);
    expect(values.a.providers[0].id).toBe('new');
    expect(values.a.error).toBeNull();
  });

  it('backs off repeated failures and pauses in background', async () => {
    const read = state.makers.get('a')!.listProviders;
    await render();
    await advance(900);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(1799);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(read).toHaveBeenCalledTimes(3);
    await foreground('background');
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockResolvedValue(catalog('back'));
    await foreground('active');
    await advance(0);
    expect(values.a.ready).toBe(true);
  });

  it('waits for peer recovery, then retries without waiting for relay reconnect', async () => {
    state.context.recoveringDeviceIds.add('a');
    const read = state.makers.get('a')!.listProviders;
    await render();
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    state.context.recoveringDeviceIds.delete('a');
    read.mockResolvedValue(catalog('back'));
    await render();
    await advance(900);
    expect(values.a.ready).toBe(true);
  });

  it.each(['ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED', 'PERMISSION_DENIED'])('does not retry %s', async (code) => {
    const read = state.makers.get('a')!.listProviders;
    read.mockRejectedValue(new Error(`[${code}] denied`));
    await render('a', true);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(values.a.ready).toBe(false);
  });

  it.each([
    '[MODEL_VISIBILITY_NOT_READY] pending',
    "Error invoking remote method 'maker:provider:list': Error: [MODEL_VISIBILITY_NOT_READY] pending",
  ])('continues recovery after preference readiness exhausts short retries: %s', async (message) => {
    const read = state.makers.get('a')!.listProviders;
    read.mockRejectedValue(new Error(message));
    await render();
    await advance(750);
    expect(values.a.error).toContain('MODEL_VISIBILITY_NOT_READY');
    read.mockResolvedValue(catalog('ready'));
    await advance(900);
    expect(values.a.ready).toBe(true);
  });

  it('keeps backoff when transient error details change, even with the picker open', async () => {
    const read = state.makers.get('a')!.listProviders;
    let sequence = 0;
    read.mockImplementation(async () => { throw new Error(`[DEVICE_LINK_TIMEOUT] request ${++sequence}`); });
    await render('a', true);
    await advance(0);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(899);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(read).toHaveBeenCalledTimes(3);
    await advance(1799);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('recovers a previously unresponsive device through the same delayed read', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] probe pending'));
    await render();
    read.mockResolvedValue(catalog('responsive'));
    await advance(900);
    expect(values.a.ready).toBe(true);
  });

  it('shares the retry with another consumer and stops scheduling after unmount', async () => {
    const read = state.makers.get('a')!.listProviders;
    await act(async () => root.render(createElement('div', null,
      createElement(Probe, { deviceId: 'a', open: false }),
      createElement(Probe, { deviceId: 'a', open: false }),
    )));
    let reject!: (error: Error) => void;
    read.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    await advance(900);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    await act(async () => reject(timeout()));
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not schedule catalog retries while the relay is offline', async () => {
    const read = state.makers.get('a')!.listProviders;
    state.context.status = 'connecting';
    await render('a', true);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    state.context.status = 'online';
    state.context.connectionEpoch++;
    read.mockResolvedValue(catalog('online'));
    await render('a', true);
    await advance(900);
    expect(values.a.ready).toBe(true);
  });

  it('cancels scheduled retries on device change and ignores late results in the new device UI', async () => {
    const read = state.makers.get('a')!.listProviders;
    await render();
    let resolve!: (value: ReturnType<typeof catalog>) => void;
    read.mockImplementation(() => new Promise((done) => { resolve = done; }));
    await advance(900);
    await render('b');
    await act(async () => resolve(catalog('late-a')));
    await advance(60_000);
    expect(values.b.providers[0].id).toBe('b');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('expires the mounted legacy provider catalog while offline', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(catalog('legacy'));
    await render();
    expect(values.a.providers.map(provider => provider.id)).toEqual(['legacy']);

    state.context.status = 'offline';
    await act(async () => markDeviceProvidersStale('a'));
    await render();
    await advance(PROVIDER_METADATA_TRUST_MS - 1);
    expect(values.a.providers.map(provider => provider.id)).toEqual(['legacy']);
    await advance(1);
    expect(values.a.providers).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('retains bounded display providers across transient offline stale mark and refresh remounts', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValue(catalog('cached'));
    await render('a', false);
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('cached');
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => { markDeviceProvidersStale('a'); });
    expect(getCachedDeviceProviders('a')).toBeUndefined();
    expect(values.a.providers[0].id).toBe('cached');
    expect(values.a.ready).toBe(false);
    expect(values.a.loading).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);

    let resolveResync!: (value: ReturnType<typeof catalog>) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { resolveResync = resolve; }));
    await render('a', true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(values.a.providers[0].id).toBe('cached');
    await act(async () => { resolveResync(catalog('fresh')); });
    expect(values.a.ready).toBe(true);
    expect(values.a.providers[0].id).toBe('fresh');

    await act(async () => { invalidateDeviceProvidersForRefresh('a'); });
    read.mockImplementationOnce(() => new Promise(() => undefined));
    await act(async () => root.render(null));
    await render('a', true);
    expect(values.a.providers[0].id).toBe('fresh');

    read.mockImplementation(() => new Promise(() => undefined));
    await act(async () => { evictDeviceProviders('a'); });
    expect(values.a.providers).toEqual([]);
    expect(getCachedDeviceProviders('a', { allowRetainedDisplay: true })).toBeUndefined();
  });

  it('clears loading when fresh-invalidate supersedes an in-flight read or stale reread cancels', async () => {
    const read = state.makers.get('a')!.listProviders;
    let resolveFirst!: (value: ReturnType<typeof catalog>) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    await render('a', true);
    expect(values.a.loading).toBe(true);

    await act(async () => { invalidateDeviceProvidersForRefresh('a'); });
    expect(values.a.loading).toBe(false);
    await act(async () => { resolveFirst(catalog('stale-first')); });
    expect(values.a.loading).toBe(false);

    read.mockResolvedValueOnce(catalog('cached'));
    await render('b', false);
    await render('a', false);
    expect(values.a.ready).toBe(true);
    expect(values.a.loading).toBe(false);

    await act(async () => { markDeviceProvidersStale('a'); });
    read.mockImplementationOnce(() => new Promise(() => undefined));
    await render('a', true);
    expect(values.a.loading).toBe(true);

    await render('a', false);
    expect(values.a.loading).toBe(false);
  });

  it('keeps loading true when evictDeviceProviders replaces an in-flight stale reread', async () => {
    const read = state.makers.get('a')!.listProviders;
    read.mockResolvedValueOnce(catalog('cached'));
    await render('a', false);
    expect(values.a.ready).toBe(true);

    await act(async () => { markDeviceProvidersStale('a'); });
    read.mockImplementationOnce(() => new Promise(() => undefined));
    await render('a', true);
    expect(values.a.loading).toBe(true);

    let resolveEvict!: (value: ReturnType<typeof catalog>) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { resolveEvict = resolve; }));
    await act(async () => { evictDeviceProviders('a'); });
    expect(values.a.providers).toEqual([]);
    expect(values.a.ready).toBe(false);
    expect(values.a.loading).toBe(true);

    await act(async () => { resolveEvict(catalog('reloaded')); });
    expect(values.a.ready).toBe(true);
    expect(values.a.loading).toBe(false);
  });
});
