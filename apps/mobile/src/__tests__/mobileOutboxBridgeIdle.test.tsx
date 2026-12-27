// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  records: [] as unknown[],
  peerOnline: true,
  presenceVersion: 0,
  historyActive: false,
  appState: 'active' as 'active' | 'background' | 'inactive',
  appStateListeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  outboxListeners: new Set<() => void>(),
  deliveryRun: vi.fn(async () => {}),
  deliveryWake: vi.fn(),
  deliveryStop: vi.fn(),
}));

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, listener: (state: 'active' | 'background' | 'inactive') => void) => {
      h.appStateListeners.add(listener);
      return { remove: () => { h.appStateListeners.delete(listener); } };
    },
  },
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
}));
vi.mock('@/chat/useChatOutboxDelivery', () => ({
  useChatOutboxDelivery: () => {},
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({
    accountGeneration: 1,
    isAuthenticated: true,
    user: { id: 'u-outbox' },
    getAccessToken: vi.fn(async () => 'tok'),
  }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: 'online',
    connectionEpoch: 1,
    presenceVersion: h.presenceVersion,
    getConnectionEpoch: () => 1,
    getConnectionState: () => ({ status: 'online' }),
    getPresenceAvailability: () => h.peerOnline,
    invoke: vi.fn(),
    openLink: vi.fn(async () => {}),
    reopenLink: vi.fn(async () => {}),
    prepareViewPackageLink: vi.fn(async () => {}),
    beginBackgroundTransition: vi.fn(() => () => {}),
    holdBackgroundConnection: vi.fn(() => () => {}),
  }),
}));
vi.mock('@/session/durableOutboxDelivery', () => ({
  bindOutboxProjection: () => () => {},
  createDurableOutboxDelivery: vi.fn(() => ({
    run: h.deliveryRun,
    cancelUploads: vi.fn(),
    wake: h.deliveryWake,
    stop: h.deliveryStop,
  })),
}));
vi.mock('@/session/mobileDurableOutbox', () => ({
  mobileDurableOutbox: {
    activate: vi.fn(async () => {}),
    getSnapshot: () => h.records,
    subscribe: (cb: () => void) => {
      h.outboxListeners.add(cb);
      return () => { h.outboxListeners.delete(cb); };
    },
    update: vi.fn(),
    remove: vi.fn(),
  },
  getCurrentMobileOutboxRecords: () => h.records,
  isDurableOutboxCreationHeld: () => false,
  discardOutboxUploads: vi.fn(async () => {}),
  cleanupOutboxResources: vi.fn(async () => {}),
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  initializeComposerAttachmentStage: vi.fn(async () => {}),
  initializeOutboxFiles: vi.fn(async () => {}),
}));
vi.mock('@/session/remoteHistoryViews', async importOriginal => ({
  ...await importOriginal<typeof import('@/session/remoteHistoryViews')>(),
  findRemoteHistoryView: () => ({ isActive: () => h.historyActive }),
}));
vi.mock('@/session/newSessionCreation', () => ({
  dismissRecoveredPrecreatedSession: vi.fn(),
  getNewSessionCreationTask: () => null,
  restoreNewSessionDurableEdit: vi.fn(),
  subscribeNewSessionCreationTasks: () => () => {},
}));
vi.mock('@/session/newSessionAttachmentUploads', () => ({
  uploadRetainedAttachment: vi.fn(),
}));
vi.mock('@/session/outboxAttachmentContinuation', () => ({
  cancelAdoptedInFlightUploads: vi.fn(),
  createOutboxAttachmentContinuation: () => ({
    sync: vi.fn(),
    activate: () => false,
    canContinue: () => false,
    dispose: vi.fn(),
  }),
  subscribeNativeBackgroundUploadComplete: () => () => {},
}));
vi.mock('@/session/outboxMessageLeases', () => ({
  createOutboxMessageLeases: () => ({
    leases: new Map<string, unknown>(),
    refresh: vi.fn(),
    dispose: vi.fn(),
  }),
}));
vi.mock('@/session/outboxSessionHandoffs', () => ({
  clearOutboxSessionHandoffs: vi.fn(),
  takeOutboxSessionHandoff: () => undefined,
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { notifyPeerDeliveryRecovery } from '@/device-link/peerDeliveryRecovery';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { createDurableOutboxDelivery } from '@/session/durableOutboxDelivery';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { MobileOutboxBridge } from '@/session/MobileOutboxBridge';
import { remoteSessionStore } from '@/session/remoteSessionStore';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  setMobileAuthOwner('u-outbox');
  remoteSessionStore.clear();
  h.records = [];
  h.peerOnline = true;
  h.presenceVersion = 0;
  vi.mocked(createDurableOutboxDelivery).mockClear();
  h.historyActive = false;
  h.outboxListeners.clear();
  h.deliveryRun.mockClear();
  h.deliveryWake.mockClear();
  h.deliveryStop.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  localNetworkStore.update();
  unresponsiveDevicesStore.clearAll();
  remoteSessionStore.clear();
  vi.useRealTimers();
});

describe('MobileOutboxBridge idle streaming guard', () => {
  it('wakes on a LAN reconnect and rechecks the target while internet stays unreachable', async () => {
    const record = { deviceId: 'pc', state: 'queued', item: { sessionId: 's', clientId: 'c' } } as DurableOutboxRecord;
    h.records = [record];
    h.peerOnline = false;
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    const { canRun } = vi.mocked(createDurableOutboxDelivery).mock.calls[0]![0];
    expect(canRun(record)).toBe(false);
    h.deliveryWake.mockClear();
    await act(async () => localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: false }));
    expect(h.deliveryWake).toHaveBeenCalledExactlyOnceWith();
    expect(canRun(record)).toBe(false);
    h.deliveryWake.mockClear();
    h.peerOnline = true;
    h.presenceVersion++;
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    expect(h.deliveryWake).toHaveBeenCalledExactlyOnceWith('pc');
    expect(canRun(record)).toBe(true);
    h.deliveryWake.mockClear();
    await act(async () => unresponsiveDevicesStore.markUnresponsive('pc'));
    expect(canRun(record)).toBe(false);
    await act(async () => unresponsiveDevicesStore.clearUnresponsive('pc'));
    expect(h.deliveryWake).toHaveBeenCalledExactlyOnceWith('pc');
    expect(canRun(record)).toBe(true);
  });

  it('wakes pending input on peer recovery even when connection epoch and presence did not change', async () => {
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    h.records = [{ deviceId: 'pc', state: 'queued', item: { sessionId: 's', clientId: 'c' } }];
    h.deliveryWake.mockClear();
    h.deliveryRun.mockClear();
    await act(async () => notifyPeerDeliveryRecovery('other'));
    expect(h.deliveryWake).not.toHaveBeenCalled();
    await act(async () => notifyPeerDeliveryRecovery('pc'));
    expect(h.deliveryWake.mock.calls).toEqual([['pc']]);
    expect(h.deliveryRun).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    notifyPeerDeliveryRecovery('pc');
    expect(h.deliveryWake).toHaveBeenCalledOnce();
  });

  it('defers inactive history checks and wakes accepted messages on active peer recovery', async () => {
    h.records = [{ accountId: 'fixture-account', deviceId: 'pc', state: 'host-owned', retrySafe: true, item: { sessionId: 's', clientId: 'c' } }];
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    h.deliveryWake.mockClear();
    h.deliveryRun.mockClear();
    await act(async () => notifyPeerDeliveryRecovery('pc'));
    expect(h.deliveryWake).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(h.deliveryRun).not.toHaveBeenCalled();
    h.historyActive = true;
    await act(async () => notifyPeerDeliveryRecovery('pc'));
    expect(h.deliveryWake.mock.calls).toEqual([['pc']]);
    expect(h.deliveryRun).toHaveBeenCalledOnce();
  });

  it('rechecks a denied anchor only once after idle peer recovery and reopening without new messages', async () => {
    const actual = await vi.importActual<typeof import('@/session/durableOutboxDelivery')>('@/session/durableOutboxDelivery');
    const history = vi.fn(async () => { throw Object.assign(new Error('unsupported'), { code: 'CHANNEL_NOT_ALLOWED' }); });
    const enqueue = vi.fn();
    vi.mocked(createDurableOutboxDelivery).mockImplementationOnce(deps => actual.createDurableOutboxDelivery({
      ...deps,
      store: { ...deps.store, ready: async () => {} },
      sessionPolicy: async () => 'deliver',
      cacheHistory: async () => false,
      observedHistory: () => false,
      trace: vi.fn(),
      history,
      enqueue,
    }));
    h.records = [{ accountId: 'fixture-account', deviceId: 'pc', state: 'host-owned', historyConfirmed: true, retrySafe: false,
      enqueueStarted: true, item: { sessionId: 's', clientId: 'c' } }];
    const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    h.historyActive = true;
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    await advance();
    expect(history).toHaveBeenCalledOnce();
    h.historyActive = false;
    await act(async () => notifyPeerDeliveryRecovery('other'));
    h.historyActive = true;
    await advance();
    expect(history).toHaveBeenCalledOnce();
    h.historyActive = false;
    await act(async () => {
      notifyPeerDeliveryRecovery('pc');
      notifyPeerDeliveryRecovery('pc');
    });
    await advance();
    expect(history).toHaveBeenCalledOnce();
    h.historyActive = true;
    await advance();
    expect(history).toHaveBeenCalledTimes(2);
    h.historyActive = false;
    await advance();
    h.historyActive = true;
    await advance();
    expect(history).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('stops only the deleted message’s active uploads and cleans it up without waiting for the watchdog', async () => {
    const actual = await vi.importActual<typeof import('@/session/durableOutboxDelivery')>('@/session/durableOutboxDelivery');
    const makeRecord = (sessionId: string) => ({
      accountId: 'fixture-account', deviceId: 'pc', state: 'queued',
      item: { sessionId, clientId: 'same-id', attachmentSlots: [null, null, null, null] },
      uploads: [0, 1, 2, 3].map(slot => ({ slot, kind: 'file', name: 'sample.txt', size: 10 })),
    });
    const first = makeRecord('first');
    const second = makeRecord('second');
    h.records = [first, second];
    const signals: Record<string, AbortSignal[]> = { first: [], second: [] };
    const finish = Promise.withResolvers<void>();
    const cleanup = vi.fn(async () => {});
    const enqueue = vi.fn();
    const remove = vi.fn(async (record: DurableOutboxRecord) => {
      h.records = h.records.filter(entry => entry !== record);
      return null;
    });
    vi.mocked(createDurableOutboxDelivery).mockImplementationOnce(deps => actual.createDurableOutboxDelivery({
      ...deps,
      store: { ...deps.store, ready: async () => {}, remove },
      canRun: () => true,
      sessionPolicy: async () => 'deliver',
      projection: async record => ({ ...EMPTY_INPUT_PROJECTION, sessionId: record.item.sessionId, inputDeliveryVersion: 1 }),
      bindProjection: () => () => {},
      knownProjection: undefined,
      upload: async (record, _upload, opts) => {
        const signal = opts!.signal!;
        signals[record.item.sessionId]!.push(signal);
        await Promise.race([finish.promise, new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        })]);
        throw new Error('cancelled');
      },
      cleanup, enqueue,
    }));
    try {
      await act(async () => root.render(createElement(MobileOutboxBridge)));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(signals.first).toHaveLength(3);
      expect(signals.second).toHaveLength(3);
      const cancelled = { ...first, state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true };
      await act(async () => {
        h.records = [cancelled, second];
        h.outboxListeners.forEach(listener => listener());
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(signals.first!.map(signal => signal.aborted)).toEqual([true, true, true]);
      expect(signals.second!.map(signal => signal.aborted)).toEqual([false, false, false]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(cancelled, true);
      expect(remove).toHaveBeenCalledExactlyOnceWith(cancelled);
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.render(null));
      finish.resolve();
    }
  });

  it('parks unsent failed and suspended records but resumes for retries and settlement', async () => {
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    const run = async (options: Record<string, unknown>) => {
      await act(async () => {
        h.records = [{ id: 'r', accountId: 'fixture-account', deviceId: 'd', item: { sessionId: 's' }, state: 'queued', ...options }];
        h.outboxListeners.forEach(listener => listener());
      });
      h.deliveryRun.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      return h.deliveryRun.mock.calls.length;
    };
    expect(await run({ state: 'failed', enqueueStarted: false })).toBe(0);
    expect(await run({ suspended: true })).toBe(0);
    expect(await run({})).toBe(2);
    expect(await run({ state: 'failed', enqueueStarted: true })).toBe(2);
    expect(await run({ state: 'failed', cancelRequested: true })).toBe(2);
    expect(await run({ state: 'failed', cleanupOutcome: 'cancelled' })).toBe(2);
  });

  it('parks the watchdog when empty, restarts on enqueue and stops after drain', async () => {
    await act(async () => root.render(createElement(MobileOutboxBridge)));
    h.deliveryRun.mockClear();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const publish = (records: unknown[]) => act(async () => {
      h.records = records;
      h.outboxListeners.forEach(listener => listener());
    });
    await advance(60_000);
    expect(h.deliveryRun).not.toHaveBeenCalled();
    await publish([{ id: 'chat', state: 'queued', chat: { roomId: 'room' }, item: { sessionId: 'room' } }]);
    await advance(60_000);
    expect(h.deliveryRun).not.toHaveBeenCalled();
    for (let cycle = 0; cycle < 2; cycle++) {
      const row = { id: 'r', deviceId: 'd', state: 'queued', item: { sessionId: 's' } };
      await publish([row]);
      expect(h.deliveryRun).toHaveBeenCalledOnce();
      await publish([row]);
      await advance(4_000);
      expect(h.deliveryRun).toHaveBeenCalledTimes(3);
      await publish([]);
      h.deliveryRun.mockClear();
      await advance(60_000);
      expect(h.deliveryRun).not.toHaveBeenCalled();
    }
  });

  it('skips delivery.run() during streaming when outbox and leases are empty, and wakes immediately when non-empty', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Host', [
      {
        id: 's-stream',
        title: 'Stream',
        status: 'active',
        workingDir: '/repo',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ] as never);

    await act(async () => {
      root.render(createElement(MobileOutboxBridge));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.deliveryRun).toHaveBeenCalled();
    h.deliveryRun.mockClear();

    const authority = remoteSessionStore.enterSessionMessageDetail('s-stream');
    try {
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          remoteSessionStore.applyMakerEvent('s-stream', {
            type: 'text',
            data: { text: `delta-${i} `, isFinal: false, agentMessageId: 'msg-1' },
          });
        }
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(h.deliveryRun).toHaveBeenCalledTimes(0);

      h.records = [{
        id: 'rec-1',
        deviceId: 'dev-1',
        state: 'queued',
        item: { sessionId: 's-stream', clientId: 'c-1' },
      }];
      await act(async () => {
        remoteSessionStore.applyMakerEvent('s-stream', {
          type: 'text',
          data: { text: 'wake ', isFinal: false, agentMessageId: 'msg-1' },
        });
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(h.deliveryRun).toHaveBeenCalledTimes(1);
    } finally {
      remoteSessionStore.leaveSessionMessageDetail('s-stream', 'detail-blur', authority);
    }
  });

  it('wakes delivery and enables canRun when appForegroundState reconciles active while raw AppState stays background', async () => {
    const { noteUserForegroundInteraction, resetAppForegroundStateForTests } = await import('@/platform/appForegroundState');
    const record = {
      accountId: 'fixture-account',
      deviceId: 'pc',
      state: 'host-owned',
      retrySafe: true,
      item: { sessionId: 's', clientId: 'c' },
    } as DurableOutboxRecord;
    h.records = [record];
    h.historyActive = true;
    try {
      await act(async () => root.render(createElement(MobileOutboxBridge)));
      const { canRun } = vi.mocked(createDurableOutboxDelivery).mock.calls[0]![0];
      expect(canRun(record)).toBe(true);

      await act(async () => {
        h.appState = 'background';
        for (const listener of [...h.appStateListeners]) listener('background');
      });
      expect(canRun(record)).toBe(false);
      h.deliveryWake.mockClear();
      h.deliveryRun.mockClear();

      await act(async () => {
        vi.advanceTimersByTime(600);
        expect(noteUserForegroundInteraction('touch')).toBe(true);
        await Promise.resolve();
      });
      expect(h.appState).toBe('background');
      expect(canRun(record)).toBe(true);
      expect(h.deliveryWake).toHaveBeenCalledOnce();
      expect(h.deliveryRun).toHaveBeenCalled();
    } finally {
      h.appState = 'active';
      h.appStateListeners.clear();
      resetAppForegroundStateForTests();
    }
  });
});
