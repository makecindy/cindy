// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RemoteResource,
  RemoteResourceChangedPayload,
} from '@cindy/device-link';
import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  createDeviceLinkStateStore,
  DeviceLinkStateStoreContext,
  type DeviceLinkStateSnapshot,
  type DeviceLinkStateStore,
} from '@/device-link/deviceLinkStateStore';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  manifest: vi.fn(),
  action: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
  changes: new Set<
    (device: string, payload: RemoteResourceChangedPayload) => void
  >(),
  app: { currentState: 'active', listeners: new Set<(next: string) => void>() },
  auth: { accountGeneration: 1 },
  link: {
    invoke: vi.fn(),
    connectionEpoch: 1,
    status: 'online',
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  },
}));
vi.mock('react-native', () => ({
  Alert: { alert: h.alert },
  AppState: {
    get currentState() {
      return h.app.currentState;
    },
    addEventListener: (_name: string, listener: (next: string) => void) => {
      h.app.listeners.add(listener);
      return { remove: () => h.app.listeners.delete(listener) };
    },
  },
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useRouter: () => ({ push: h.navigate }),
    useFocusEffect: (effect: () => void | (() => void)) =>
      useEffect(effect, [effect]),
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
const onChange = (
  listener: (device: string, payload: RemoteResourceChangedPayload) => void,
) => {
  h.changes.add(listener);
  return () => h.changes.delete(listener);
};
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ ...h.link, onRemoteResourceChanged: onChange }),
}));
vi.mock('@/device-link/remoteResources', () => ({
  getRemoteResource: h.get,
  loadRemoteResourceManifest: h.manifest,
  invokeRemoteResourceAction: h.action,
}));
vi.mock('@/device-link/remoteStatus', () => ({
  humanizeRemoteError: (error: unknown) => String(error),
}));
vi.mock('@/device-link/focusedTopicSubscription', () => ({
  startFocusedTopicSubscription: () => () => {},
}));
import { useSessionResourceCards } from '@/session/useSessionResourceCards';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const views = new Map<string, ReturnType<typeof useSessionResourceCards>>();
const resource = (revision = '1', input = 'blocked'): RemoteResource => ({
  ref: { collectionId: 'workflow', kind: 'session', id: 'task' },
  revision,
  display: { title: 'Preparing test' },
  links: [],
  blocks: [
    {
      id: 'controls',
      primitive: 'session-controls',
      fallbackMarkdown: 'Preparing test',
      data: { input, busy: true },
    },
  ],
  actions: [{ id: 'start', label: 'Start' }],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function Probe({
  device,
  session = 'task',
  running = false,
}: {
  device: string;
  session?: string;
  running?: boolean;
}) {
  views.set(
    device,
    useSessionResourceCards(device, device, session, 'host-feature', running),
  );
  return null;
}
async function render(session = 'task', second = false, running = false) {
  root ??= createRoot(document.createElement('div'));
  await act(async () =>
    root!.render(
      createElement(
        'div',
        {},
        createElement(Probe, { device: 'mac', session, running }),
        second ? createElement(Probe, { device: 'pc' }) : null,
      ),
    ),
  );
}
async function advance(ms = 160) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function push(device = 'mac') {
  act(() =>
    h.changes.forEach((listener) =>
      listener(device, {
        collectionId: 'workflow',
        resourceRefs: [resource().ref],
      }),
    ),
  );
}
function foreground(next: string) {
  act(() => {
    h.app.currentState = next;
    h.app.listeners.forEach((listener) => listener(next));
  });
}
it('does not discover host-wide cards or retry them for a shared-task guest', async () => {
  const peer = sharedTaskHostPeer('shared-task', 'desktop');
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { device: peer })));
  expect(h.manifest).not.toHaveBeenCalled();
  expect(views.get(peer)).toMatchObject({ resources: [], failed: false, blocked: false });
  foreground('background'); foreground('active');
  await advance(10_000);
  expect(h.manifest).not.toHaveBeenCalled();
  expect(h.get).not.toHaveBeenCalled();
  expect(h.link.subscribe).not.toHaveBeenCalled();
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  views.clear();
  h.auth.accountGeneration = 1;
  h.link.connectionEpoch = 1;
  h.link.status = 'online';
  h.app.currentState = 'active';
  h.manifest.mockResolvedValue({
    collections: [
      {
        id: 'workflow',
        resourceKind: 'session',
        placement: 'session:host-feature',
      },
    ],
  });
  h.get.mockResolvedValue(resource());
  h.action.mockResolvedValue({ effects: [] });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
});

function peers(
  status: DeviceLinkStateSnapshot['status'],
  macEpoch: number,
  macAvailable = true,
): DeviceLinkStateSnapshot {
  return {
    status, connectionEpoch: 1,
    getConnectionState: (id) => id === 'mac'
      ? { status: 'online', connectionEpoch: macEpoch, connectionIssue: null }
      : { status, connectionEpoch: 1, connectionIssue: null },
    getPresenceAvailability: (id) => id === 'mac' ? macAvailable : null,
  };
}

async function renderPeers(store: DeviceLinkStateStore, second = false) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(
    DeviceLinkStateStoreContext.Provider, { value: store },
    createElement(Probe, { device: 'mac' }),
    second ? createElement(Probe, { device: 'pc' }) : null,
  )));
}

describe('the card host connection', () => {
  it('loads cards through retained Mac direct transport while only relay signaling reconnects', async () => {
    const store = createDeviceLinkStateStore(peers('connecting', 7));
    h.get.mockResolvedValue(resource('direct', 'available'));
    await renderPeers(store);
    expect(views.get('mac')).toMatchObject({ fresh: true, blocked: false });
    expect(h.manifest.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac']);
    await act(async () => store.publish({ ...peers('online', 7), connectionEpoch: 2 }));
    expect(h.manifest).toHaveBeenCalledTimes(1);
    expect(h.get).toHaveBeenCalledTimes(1);
  });

  it('stops only the unavailable host and keeps its cards inactive until same-epoch recovery is verified', async () => {
    const store = createDeviceLinkStateStore(peers('online', 7));
    const card = resource('online', 'available');
    const link = { rel: 'detail', label: 'Open detail', target: { kind: 'session' as const, sessionId: 'linked' } };
    card.links = [link];
    h.get.mockResolvedValue(card);
    await renderPeers(store, true);
    const previous = views.get('mac')!;
    expect(previous.fresh).toBe(true);
    const pendingRead = deferred<RemoteResource>();
    await act(async () => store.publish(peers('online', 7, false)));
    expect(views.get('mac')).toMatchObject({ fresh: false, blocked: true, resources: [card] });
    expect(views.get('pc')).toMatchObject({ fresh: true, blocked: false });
    await act(async () => {
      previous.openLink(card, link);
      await previous.act(card, 'start');
    });
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.action).not.toHaveBeenCalled();
    await advance(5_200);
    expect(h.get.mock.calls.filter(([, host]) => host.deviceId === 'mac')).toHaveLength(1);
    h.get.mockReturnValueOnce(pendingRead.promise);
    await act(async () => store.publish(peers('online', 7)));
    expect(views.get('mac')).toMatchObject({ fresh: false, blocked: true, resources: [card] });
    await act(async () => pendingRead.resolve(resource('recovered', 'available')));
    expect(views.get('mac')).toMatchObject({ fresh: true, blocked: false, resources: [{ revision: 'recovered' }] });
    await act(async () => {
      previous.openLink(card, link);
      await previous.act(card, 'start');
    });
    expect(h.action).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('discards a response from the previous connection epoch but keeps the current host cards', async () => {
    const store = createDeviceLinkStateStore(peers('online', 7));
    const oldRead = deferred<RemoteResource>();
    h.get.mockReturnValueOnce(oldRead.promise);
    await renderPeers(store);
    expect(views.get('mac')?.fresh).toBe(false);
    h.get.mockResolvedValue(resource('current', 'available'));
    await act(async () => store.publish(peers('online', 8)));
    await act(async () => oldRead.resolve(resource('old', 'available')));
    expect(views.get('mac')).toMatchObject({ fresh: true, resources: [{ revision: 'current' }] });
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a confirmation from before the target alone reconnects', async () => {
    const store = createDeviceLinkStateStore(peers('online', 7));
    const card = resource('prompt', 'available');
    card.actions = [{ id: 'start', label: 'Start', confirmation: { title: 'Start?' } }];
    h.get.mockResolvedValue(card);
    await renderPeers(store);
    let pending!: Promise<void>;
    act(() => { pending = views.get('mac')!.act(card, 'start'); });
    const accept = h.alert.mock.calls[0][2][1].onPress;
    await act(async () => store.publish(peers('online', 8)));
    expect(views.get('mac')?.fresh).toBe(true);
    await act(async () => {
      accept();
      await pending;
    });
    expect(h.action).not.toHaveBeenCalled();
    expect(views.get('mac')?.pending).toBeNull();
  });
});

describe('host task cards on Mobile', () => {
  it.each([
    'confirm',
    'cancel',
    'owner',
    'session',
    'reconnect',
    'disabled',
    'background',
    'unmount',
  ])(
    'handles a resource confirmation with %s without replaying stale actions',
    async (choice) => {
      const card = resource();
      card.actions = [
        {
          id: 'stop:build',
          label: 'Stop making',
          tone: 'destructive',
          confirmation: {
            title: 'Stop?',
            body: 'Discard temporary conflict edits',
          },
        },
      ];
      h.get.mockResolvedValue(card);
      await render();
      let pending!: Promise<void>;
      act(() => {
        pending = views.get('mac')!.act(card, 'stop:build');
      });
      act(() => {
        void views.get('mac')!.act(card, 'stop:build');
      });
      expect(h.alert).toHaveBeenCalledOnce();
      expect(h.action).not.toHaveBeenCalled();
      if (choice === 'owner') {
        h.auth.accountGeneration++;
        await render();
      }
      if (choice === 'session') await render('another');
      if (choice === 'reconnect') {
        h.link.connectionEpoch++;
        await render();
      }
      if (choice === 'background') foreground('background');
      if (choice === 'disabled') {
        h.get.mockResolvedValue({
          ...card,
          actions: [{ ...card.actions[0], disabled: true }],
        });
        push();
        await advance();
      }
      if (choice === 'unmount') {
        await act(async () => root!.unmount());
        root = undefined;
      }
      await act(async () => {
        h.alert.mock.calls[0][2][choice === 'cancel' ? 0 : 1].onPress();
        await pending;
      });
      expect(h.action).toHaveBeenCalledTimes(choice === 'confirm' ? 1 : 0);
    },
  );
  it.each(['task-return', 'background-return', 'inactive-return', 'same-task-refresh'] as const)(
    'only delivers a confirmation from the same foreground visit after %s',
    async (transition) => {
      const card = resource();
      card.actions = [{ id: 'start', label: 'Start', confirmation: { title: 'Start?' } }];
      h.get.mockResolvedValue(card);
      await render();
      let pending!: Promise<void>;
      act(() => { pending = views.get('mac')!.act(card, 'start'); });
      const accept = h.alert.mock.calls[0][2][1].onPress;
      if (transition === 'task-return') {
        await render('another');
        await render();
      } else if (transition === 'background-return' || transition === 'inactive-return') {
        foreground(transition === 'background-return' ? 'background' : 'inactive');
        foreground('active');
        await advance();
      } else {
        h.get.mockResolvedValue({ ...card, revision: 'progress' });
        push();
        await advance();
      }
      expect(views.get('mac')?.fresh).toBe(true);
      await act(async () => {
        accept();
        await pending;
      });
      const invalidated = transition === 'task-return' || transition === 'background-return';
      expect(h.action).toHaveBeenCalledTimes(invalidated ? 0 : 1);
      if (invalidated) expect(views.get('mac')?.fresh).toBe(true);
      expect(views.get('mac')?.pending).toBeNull();
    },
  );

  it.each(['refreshing', 'replaced', 'background', 'unmount'] as const)(
    'ignores late card presses and links after %s',
    async (transition) => {
      const card = resource();
      const link = {
        rel: 'merge-task',
        label: 'Open merge task',
        target: { kind: 'session' as const, sessionId: 'resolver' },
      };
      card.links = [link];
      h.get.mockResolvedValue(card);
      await render();
      const previous = views.get('mac')!;
      if (transition === 'unmount') {
        await act(async () => root!.unmount());
        root = undefined;
      } else if (transition === 'background') {
        foreground('background');
      } else {
        h.get.mockResolvedValue({ ...resource('2'), actions: [] });
        push();
        if (transition === 'replaced') await advance();
      }
      await act(async () => {
        previous.openLink(card, link);
        await previous.act(card, 'start');
      });
      expect(h.action).not.toHaveBeenCalled();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.alert).not.toHaveBeenCalled();
    },
  );

  it('does not show an old failure in a later visit to the same task', async () => {
    await render();
    const delayed = deferred<{ effects: [] }>();
    h.action.mockReturnValueOnce(delayed.promise);
    const initial = views.get('mac')!;
    let pending!: Promise<void>;
    act(() => { pending = initial.act(initial.resources[0], 'start'); });
    await render('another');
    await render();
    await act(async () => {
      delayed.reject(new Error('not available'));
      await pending;
    });
    expect(h.action).toHaveBeenCalledOnce();
    expect(h.alert).not.toHaveBeenCalled();
    expect(views.get('mac')?.pending).toBeNull();
  });

  it('opens the retained merge task on the same device without invoking a build action', async () => {
    const card = resource();
    const link = {
      rel: 'merge-task',
      label: 'Open merge task',
      target: { kind: 'session' as const, sessionId: 'resolver' },
    };
    card.links = [link];
    h.get.mockResolvedValue(card);
    await render();
    views.get('mac')!.openLink(card, link);
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({
      pathname: '/sessions/[sessionId]',
      params: { deviceId: 'mac', sessionId: 'resolver' },
    });
    expect(h.action).not.toHaveBeenCalled();
    const previous = views.get('mac')!;
    h.auth.accountGeneration += 1;
    await render();
    previous.openLink(card, link);
    expect(h.navigate).toHaveBeenCalledOnce();
  });
  it('keeps available input mounted during progress refresh but blocks after a failed read', async () => {
    h.get.mockResolvedValue(resource('1', 'available'));
    await render();
    const slow = deferred<RemoteResource>();
    h.get.mockReturnValueOnce(slow.promise);
    push();
    expect(views.get('mac')?.fresh).toBe(false);
    expect(views.get('mac')?.blocked).toBe(false);
    await advance();
    expect(views.get('mac')?.blocked).toBe(false);
    await act(async () => slow.reject(new Error('offline')));
    expect(views.get('mac')?.blocked).toBe(true);
  });
  it('holds input after an action until the host has confirmed its resulting state', async () => {
    h.get.mockResolvedValue(resource('1', 'available'));
    await render();
    await act(async () =>
      views.get('mac')!.act(views.get('mac')!.resources[0], 'start'),
    );
    expect(views.get('mac')?.blocked).toBe(true);
    h.get.mockResolvedValue(resource('2', 'available'));
    await advance();
    expect(views.get('mac')?.blocked).toBe(false);
  });
  it('uses desktop invalidation to replace progress and unlock editing', async () => {
    await render();
    expect(views.get('mac')?.blocked).toBe(true);
    h.get.mockResolvedValue(resource('2', 'available'));
    push();
    expect(views.get('mac')?.fresh).toBe(false);
    await advance();
    expect(views.get('mac')?.resources[0].revision).toBe('2');
    expect(views.get('mac')?.blocked).toBe(false);
  });
  it('coalesces progress pushes and discards reads superseded by the desktop', async () => {
    await render();
    const old = deferred<RemoteResource>();
    h.get.mockReturnValueOnce(old.promise);
    push();
    await advance();
    push();
    push();
    push();
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => old.resolve(resource('old')));
    expect(views.get('mac')?.resources[0].revision).toBe('1');
    h.get.mockResolvedValue(resource('new'));
    await advance();
    expect(h.get).toHaveBeenCalledTimes(3);
    expect(views.get('mac')?.resources[0].revision).toBe('new');
  });
  it('does not starve a read slower than the polling interval', async () => {
    const slow = deferred<RemoteResource>();
    h.get.mockReturnValueOnce(slow.promise);
    await render();
    await advance(12_000);
    expect(h.get).toHaveBeenCalledOnce();
    await act(async () => slow.resolve(resource('slow')));
    expect(views.get('mac')?.fresh).toBe(true);
  });
  it('keeps another device usable when one read fails; polls reads only', async () => {
    await render('task', true);
    h.get.mockImplementation(async (_invoke, target) => {
      if (target.deviceId === 'mac') throw new Error('timeout');
      return resource('pc-new', 'available');
    });
    push();
    push('pc');
    await advance();
    expect(views.get('mac')?.failed).toBe(true);
    expect(views.get('pc')?.blocked).toBe(false);
    expect(h.action).not.toHaveBeenCalled();
    h.get.mockResolvedValue(resource('recovered', 'available'));
    await advance(5_200);
    expect(views.get('mac')?.failed).toBe(false);
  });
  it('retries a failed manifest read without a manual retry', async () => {
    h.manifest.mockRejectedValueOnce(new Error('timeout'));
    await render();
    expect(views.get('mac')).toMatchObject({ resources: [], failed: true, blocked: false });
    await advance(5_200);
    expect(h.manifest).toHaveBeenCalledTimes(2);
    expect(views.get('mac')?.failed).toBe(false);
    expect(views.get('mac')?.resources).toHaveLength(1);
  });
  it.each(['account', 'session', 'reconnect'])(
    'ignores late results after %s changes',
    async (change) => {
      const old = deferred<RemoteResource>();
      h.get.mockReturnValueOnce(old.promise);
      await render();
      h.get.mockResolvedValue(resource('current'));
      if (change === 'account') h.auth.accountGeneration += 1;
      if (change === 'reconnect') h.link.connectionEpoch += 1;
      await render(change === 'session' ? 'new-task' : 'task');
      await act(async () => old.resolve(resource('old-owner')));
      expect(views.get('mac')?.resources[0].revision).toBe('current');
    },
  );
  it('does not alert an action failure that settles after the app left the foreground', async () => {
    await render();
    const pending = deferred<{ effects: [] }>();
    h.action.mockReturnValueOnce(pending.promise);
    let run!: Promise<void>;
    act(() => {
      run = views.get('mac')!.act(views.get('mac')!.resources[0], 'start');
    });
    foreground('background');
    await act(async () => {
      pending.reject(new Error('timeout'));
      await run;
    });
    expect(h.alert).not.toHaveBeenCalled();
  });
  it('refreshes after foreground and reconnect without replaying a timed-out action', async () => {
    await render();
    h.action.mockRejectedValueOnce(new Error('timeout after host accepted'));
    await act(async () =>
      views.get('mac')!.act(views.get('mac')!.resources[0], 'start'),
    );
    await advance();
    expect(h.alert).toHaveBeenCalledExactlyOnceWith(
      'session.screen.operationFailed',
      expect.any(String),
    );
    expect(views.get('mac')?.failed).toBe(false);
    expect(h.action).toHaveBeenCalledOnce();
    foreground('background');
    const before = h.get.mock.calls.length;
    await advance(10_000);
    expect(h.get).toHaveBeenCalledTimes(before);
    foreground('active');
    await advance();
    h.link.status = 'offline';
    await render();
    expect(views.get('mac')?.fresh).toBe(false);
    h.link.status = 'online';
    h.link.connectionEpoch += 1;
    await render();
    expect(h.action).toHaveBeenCalledOnce();
    await advance(5_200);
    expect(views.get('mac')?.fresh).toBe(true);
  });
  it('prevents a double tap and does not carry its pending state to another task', async () => {
    await render();
    const pending = deferred<{ effects: [] }>();
    h.action.mockReturnValueOnce(pending.promise);
    let first!: Promise<void>;
    act(() => {
      first = views.get('mac')!.act(views.get('mac')!.resources[0], 'start');
      void views.get('mac')!.act(views.get('mac')!.resources[0], 'start');
    });
    expect(h.action).toHaveBeenCalledOnce();
    await render('other');
    expect(views.get('mac')?.pending).toBeNull();
    await act(async () => {
      pending.resolve({ effects: [] });
      await first;
    });
    expect(views.get('mac')?.pending).toBeNull();
  });
  it('keeps an ordinary task unchanged when the host has no matching provider', async () => {
    h.manifest.mockResolvedValue(null);
    await render();
    expect(views.get('mac')?.resources).toEqual([]);
    expect(views.get('mac')?.blocked).toBe(false);
    expect(h.get).not.toHaveBeenCalled();
  });
  it('does not re-fetch manifest or cards when running toggles', async () => {
    await render('task', false, false);
    const manifestsBefore = h.manifest.mock.calls.length;
    const getsBefore = h.get.mock.calls.length;
    await render('task', false, true);
    await render('task', false, false);
    expect(h.manifest).toHaveBeenCalledTimes(manifestsBefore);
    expect(h.get).toHaveBeenCalledTimes(getsBefore);
  });
  it('backs off repeated manifest failures and slows healthy fallback polling to 60s', async () => {
    h.manifest.mockRejectedValue(new Error('offline'));
    await render();
    expect(h.manifest).toHaveBeenCalledTimes(1);
    await advance(5_200);
    expect(h.manifest).toHaveBeenCalledTimes(2);
    await advance(5_200);
    expect(h.manifest).toHaveBeenCalledTimes(2);
    await advance(5_200);
    expect(h.manifest).toHaveBeenCalledTimes(3);

    h.manifest.mockResolvedValue({
      collections: [
        {
          id: 'workflow',
          resourceKind: 'session',
          placement: 'session:host-feature',
        },
      ],
    });
    await advance(20_500);
    expect(h.get).toHaveBeenCalledTimes(1);
    await advance(30_000);
    expect(h.get).toHaveBeenCalledTimes(1);
    await advance(31_000);
    expect(h.get).toHaveBeenCalledTimes(2);
  });
});
