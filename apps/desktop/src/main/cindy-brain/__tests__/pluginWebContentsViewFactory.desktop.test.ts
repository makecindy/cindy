import { EventEmitter } from 'node:events';
import { app, type BrowserWindow, type WebContents, type WebFrameMain } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import * as lifecycle from '../../lifecycle.js';
import { createPluginWebContentsView } from '../pluginWebContentsViewFactory.desktop.js';
import { pluginSurfaceRegistry } from '../pluginSurfaceRegistry.desktop.js';
import type { resolveGhostWebviewAttach } from '../index.js';
import type { resolveRemoteSettingsAttach } from '../remotePluginSettingsController.js';

const f = vi.hoisted(() => ({
  owner: 'cloud:owner:1',
  generation: 1,
  invalidation: new Set<() => void>(),
  local: vi.fn<typeof resolveGhostWebviewAttach>(),
  remote: vi.fn<typeof resolveRemoteSettingsAttach>(),
  attach: vi.fn(() => true),
  construct: vi.fn(),
}));

vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => f.owner,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'owner', generation: f.generation }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: (listener: () => void) => {
    f.invalidation.add(listener);
    return () => f.invalidation.delete(listener);
  },
}));

vi.mock('../index.js', () => ({
  resolveGhostWebviewAttach: f.local,
  attachGhostPanelGuestWebContents: f.attach,
}));

vi.mock('../remotePluginSettingsController.js', () => ({ resolveRemoteSettingsAttach: f.remote }));

vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  WebContentsView: class {
    constructor(options: unknown) {
      return f.construct(options);
    }
  },
}));

const makeContents = () => {
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    id: 7, mainFrame: { detached: false }, isDestroyed: () => destroyed, getType: () => 'window',
    close: vi.fn(), loadURL: vi.fn(async (_url: string) => {}), setWindowOpenHandler: vi.fn(),
    isFocused: vi.fn(() => false), focus: vi.fn(),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      contents.emit('destroyed');
    },
  });
  return contents;
};

type FakeView = { webContents: ReturnType<typeof makeContents>; setVisible(visible: boolean): void };
const views: FakeView[] = [];

function fakeView(): FakeView {
  const view = { webContents: makeContents(), setVisible: vi.fn() };
  views.push(view);
  return view;
}

const instanceId = '_ns__acme__notes';
const manifest = {
  id: 'notes', version: '1.0.0', mainView: { html: 'main.html' }, panel: { html: 'panel.html' },
  taskView: { html: 'task.html' }, settingsHtml: 'settings.html',
} as InstalledGhost['manifest'];
const ghost: InstalledGhost = {
  manifest, namespace: 'acme', instanceKey: instanceId, dir: '/plugins/notes', enabled: true,
  approval: { state: 'approved', revision: 'receipt' },
};
const partition = 'cindy-ghost-owner:cloud:fixture:notes';

beforeEach(() => {
  f.owner = 'cloud:owner:1';
  f.generation = 1;
  f.invalidation.clear();
  f.local.mockReset().mockReturnValue({ ghost, partition, owner: { mode: 'cloud', dataOwnerId: 'owner' } });
  f.remote.mockReset().mockReturnValue(null);
  f.attach.mockReset().mockReturnValue(true);
  f.construct.mockReset().mockImplementation(fakeView);
});

afterEach(() => {
  for (const view of views.splice(0)) view.webContents.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const host = makeContents();
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true), webContents: host,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  });
  const connection = new AbortController();
  const release = vi.fn();
  const acquireSlot = vi.fn<NonNullable<Parameters<typeof createPluginWebContentsView>[0]['acquireSlot']>>()
    .mockResolvedValue({ token: 'lease-a', release });
  const isContextCurrent = vi.fn(() => true);
  const request = {
    surfaceKind: 'mainView' as const, instanceId, src: 'cindy-ghost://notes/main.html?session=untrusted',
    window: window as unknown as BrowserWindow, host: host as unknown as WebContents,
    frame: host.mainFrame as WebFrameMain, signal: connection.signal, isContextCurrent, acquireSlot,
  };
  return { host, window, request, connection, acquireSlot, release };
}

function expectUnfrozen() {
  const release = pluginSurfaceRegistry.tryFreeze();
  expect(release).not.toBeNull();
  release?.();
}

it('excludes freezes during construction, loading and pending destruction', async () => {
  const fixtureState = fixture();
  const unfreeze = pluginSurfaceRegistry.tryFreeze()!;
  await expect(createPluginWebContentsView(fixtureState.request)).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
  expect(f.construct).not.toHaveBeenCalled();
  unfreeze();

  const loading = Promise.withResolvers<void>();
  const load = Promise.withResolvers<void>();
  f.construct.mockImplementationOnce(() => {
    expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
    const view = fakeView();
    view.webContents.loadURL.mockImplementationOnce(() => {
      loading.resolve();
      return load.promise;
    });
    return view;
  });
  const opening = createPluginWebContentsView(fixtureState.request);
  expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
  await loading.promise;
  expect(views[0].webContents.loadURL).toHaveBeenCalledOnce();
  expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
  load.resolve();
  const surface = await opening;
  expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();

  const guest = views[0].webContents;
  guest.isFocused.mockReturnValue(true);
  surface.close();
  surface.close();
  expect(surface.isCurrent()).toBe(false);
  expect(fixtureState.host.focus).toHaveBeenCalledOnce();
  expect(fixtureState.host.focus).toHaveBeenCalledBefore(fixtureState.window.contentView.removeChildView);
  expect(fixtureState.window.contentView.removeChildView).toHaveBeenCalledBefore(guest.close);
  expect(guest.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
  expect(fixtureState.release).not.toHaveBeenCalled();
  expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
  guest.destroy();
  expect(fixtureState.release).toHaveBeenCalledOnce();
  expectUnfrozen();
});

it('holds the same slot until destroyed even after the legacy timeout has passed', async () => {
  vi.useFakeTimers();
  const f1 = fixture();
  const opened = await createPluginWebContentsView(f1.request);
  opened.close();
  await vi.advanceTimersByTimeAsync(10_000);
  const f2 = fixture();
  await expect(createPluginWebContentsView(f2.request)).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
  expect(f2.acquireSlot).not.toHaveBeenCalled();
  views[0].webContents.destroy();
  const next = await createPluginWebContentsView(f2.request);
  expect(f2.acquireSlot).toHaveBeenCalledOnce();
  next.close();
});

it('uses the declared kind, main view multiplicity, and the trusted task context for slot selection', async () => {
  const main = fixture();
  await createPluginWebContentsView(main.request);
  expect(main.acquireSlot).toHaveBeenCalledExactlyOnceWith(instanceId, main.host.id, 'view:main.html', expect.any(AbortSignal));
  expect(f.attach).toHaveBeenCalledWith(instanceId, main.host.id, views[0].webContents, { token: 'lease-a', scope: 'view:main.html' });

  const task = fixture();
  const taskRequest = { ...task.request, surfaceKind: 'taskView', sessionId: 'real', src: 'cindy-ghost://notes/task.html?session=wrong' } as const;
  await expect(createPluginWebContentsView(taskRequest)).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
  expect(task.acquireSlot).not.toHaveBeenCalled();
  await createPluginWebContentsView({ ...taskRequest, src: 'cindy-ghost://notes/task.html?session=real' });
  expect(task.acquireSlot).toHaveBeenCalledExactlyOnceWith(instanceId, task.host.id, 'task:real', expect.any(AbortSignal));

  const panel = fixture();
  await createPluginWebContentsView({ ...panel.request, surfaceKind: 'panel', src: 'cindy-ghost://notes/panel.html?session=wrong' });
  expect(panel.acquireSlot).toHaveBeenCalledExactlyOnceWith(instanceId, panel.host.id, 'view:panel.html', expect.any(AbortSignal));

  const settings = fixture();
  await createPluginWebContentsView({ ...settings.request, surfaceKind: 'settingsLocal', src: 'cindy-ghost://notes/settings.html?session=wrong' });
  expect(settings.acquireSlot).not.toHaveBeenCalled();

  f.local.mockReturnValue({ ghost: { ...ghost, manifest: { ...manifest, mainView: { html: 'main.html', multiple: true } } },
    partition, owner: { mode: 'cloud', dataOwnerId: 'owner' } });
  const secondMain = fixture();
  const thirdMain = fixture();
  await createPluginWebContentsView(secondMain.request);
  await createPluginWebContentsView(thirdMain.request);
  expect(secondMain.acquireSlot).not.toHaveBeenCalled();
  expect(thirdMain.acquireSlot).not.toHaveBeenCalled();
});

it('drops a late slot grant after disconnect without leaving a freeze reservation', async () => {
  const fixtureState = fixture();
  const grant = Promise.withResolvers<{ token: string; release(): void }>();
  fixtureState.acquireSlot.mockReturnValueOnce(grant.promise);
  const opening = createPluginWebContentsView(fixtureState.request);
  expect(fixtureState.acquireSlot).toHaveBeenCalledOnce();
  fixtureState.connection.abort();
  await expect(opening).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
  expectUnfrozen();
  grant.resolve({ token: 'late', release: fixtureState.release });
  await Promise.resolve();
  expect(fixtureState.release).toHaveBeenCalledOnce();
  expect(f.construct).not.toHaveBeenCalled();
});

it('does not leak a reservation on constructor failure', async () => {
  const fixtureState = fixture();
  fixtureState.release.mockRejectedValueOnce(new Error('Host disconnected'));
  f.construct.mockImplementationOnce(() => { throw new Error('native error'); });
  await expect(createPluginWebContentsView(fixtureState.request)).rejects.toThrow('native error');
  expect(fixtureState.release).toHaveBeenCalledOnce();
  expectUnfrozen();
});

it('detaches after load rejection while holding the slot until guest destruction', async () => {
  const fixtureState = fixture();
  f.construct.mockImplementationOnce(() => {
    const view = fakeView();
    view.webContents.loadURL.mockRejectedValueOnce(new Error('load failed'));
    return view;
  });

  await expect(createPluginWebContentsView(fixtureState.request)).rejects.toThrow('load failed');
  const view = views[0];
  expect(fixtureState.window.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(view);
  expect(view.webContents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
  expect(fixtureState.release).not.toHaveBeenCalled();
  expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
  view.webContents.destroy();
  expect(fixtureState.release).toHaveBeenCalledOnce();
  expectUnfrozen();
});

it.each(['reject', 'destroyed', 'owner change', 'same-owner generation', 'disabled', 'host reload', 'window closed'] as const)(
  'stops before load and retires the guest on %s',
  async failure => {
    const fixtureState = fixture();
    if (failure === 'reject') f.attach.mockReturnValueOnce(false);
    if (failure === 'destroyed') f.attach.mockImplementationOnce(() => {
      views[0].webContents.destroy();
      return true;
    });
    if (failure === 'disabled') f.attach.mockImplementationOnce(() => {
      f.local.mockReturnValue(null);
      pluginSurfaceRegistry.revalidate();
      return true;
    });
    if (failure === 'owner change' || failure === 'same-owner generation') f.construct.mockImplementationOnce(() => {
      if (failure === 'owner change') f.owner = 'cloud:other:2';
      else f.generation++;
      return fakeView();
    });
    if (failure === 'host reload') fixtureState.window.contentView.addChildView.mockImplementationOnce(() => {
      fixtureState.host.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    });
    if (failure === 'window closed') f.construct.mockImplementationOnce(() => {
      fixtureState.window.emit('closed');
      return fakeView();
    });

    await expect(createPluginWebContentsView(fixtureState.request)).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
    const guest = views[0].webContents;
    expect(guest.loadURL).not.toHaveBeenCalled();
    if (failure === 'host reload') {
      expect(fixtureState.window.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(views[0]);
      expect(fixtureState.window.contentView.removeChildView).toHaveBeenCalledBefore(guest.close);
    }
    if (failure === 'destroyed') {
      expect(guest.close).not.toHaveBeenCalled();
    } else {
      expect(guest.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
      expect(fixtureState.release).not.toHaveBeenCalled();
      guest.destroy();
    }
    expect(fixtureState.release).toHaveBeenCalledOnce();
    expectUnfrozen();
  },
);

it.each(['account invalidated', 'disconnected', 'parent closed', 'guest crash'] as const)(
  'closes a ready guest on %s without moving focus to a background window',
  async reason => {
    const fixtureState = fixture();
    const surface = await createPluginWebContentsView(fixtureState.request);
    const guest = views[0].webContents;
    guest.isFocused.mockReturnValue(true);
    fixtureState.window.isFocused.mockReturnValue(false);

    if (reason === 'account invalidated') for (const listener of [...f.invalidation]) listener();
    if (reason === 'disconnected') fixtureState.connection.abort();
    if (reason === 'parent closed') fixtureState.window.emit('closed');
    if (reason === 'guest crash') guest.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(surface.isCurrent()).toBe(false);
    expect(fixtureState.host.focus).not.toHaveBeenCalled();
    expect(fixtureState.window.contentView.removeChildView).toHaveBeenCalledOnce();
    expect(guest.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
    expect(f.invalidation.size).toBe(0);
    expect(pluginSurfaceRegistry.tryFreeze()).toBeNull();
    guest.destroy();
    expectUnfrozen();
  },
);

it('checks explicit remote attachment success without creating a local session or loading the guest', async () => {
  const fixtureState = fixture();
  const remotePartition = 'remote-plugin-settings:fixture';
  const remoteAttach = vi.fn(() => false);
  f.remote.mockReturnValue({
    partition: remotePartition, current: vi.fn(), attach: remoteAttach, closeAttachedGuest: vi.fn(),
  } as unknown as NonNullable<ReturnType<typeof resolveRemoteSettingsAttach>>);
  await expect(createPluginWebContentsView({
    ...fixtureState.request, surfaceKind: 'settingsRemote', partition: remotePartition,
  })).rejects.toThrow('PLUGIN_SURFACE_UNAVAILABLE');
  expect(f.construct).toHaveBeenCalledExactlyOnceWith({ webPreferences: expect.objectContaining({ partition: remotePartition }) });
  expect(f.construct.mock.calls[0][0].webPreferences).not.toHaveProperty('preload');
  expect(f.local).not.toHaveBeenCalled();
  expect(fixtureState.acquireSlot).not.toHaveBeenCalled();
  expect(remoteAttach).toHaveBeenCalledOnce();
  const guest = views[0].webContents;
  expect(guest.loadURL).not.toHaveBeenCalled();
  expect(guest.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
});

it('registers the new guest with real lifecycle crash isolation before loading', async () => {
  const processEvents = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'exit', 'uncaughtException', 'unhandledRejection'] as const;
  const originalProcessListeners = processEvents.map(event => [...process.listeners(event)]);
  const emitter = app as unknown as EventEmitter;
  const originalAppListeners = new Map(emitter.eventNames().map(event => [event, [...emitter.listeners(event)]]));
  const exit = vi.spyOn(app, 'exit').mockImplementation(() => {});
  const fatal = vi.fn();
  lifecycle.onFatalShutdown(fatal);
  lifecycle.installQuitHandler();
  const fixtureState = fixture();
  try {
    const track = vi.spyOn(lifecycle, 'trackIsolatedRenderer');
    f.construct.mockImplementationOnce(() => {
      const view = fakeView();
      view.webContents.loadURL.mockImplementationOnce(async () => {
        expect(track).toHaveBeenCalledExactlyOnceWith(view.webContents, 'Plugin page');
        expect(view.setVisible).toHaveBeenCalledExactlyOnceWith(false);
        app.emit('render-process-gone', {}, view.webContents as unknown as WebContents, { reason: 'crashed', exitCode: 1 });
        expect(fatal).not.toHaveBeenCalled();
      });
      return view;
    });
    const surface = await createPluginWebContentsView(fixtureState.request);
    expect(exit).not.toHaveBeenCalled();
    expect(fatal).not.toHaveBeenCalled();
    surface.close();
  } finally {
    processEvents.forEach((event, index) => {
      for (const listener of process.listeners(event)) {
        if (!originalProcessListeners[index].includes(listener)) process.removeListener(event, listener);
      }
    });
    for (const event of emitter.eventNames()) {
      for (const listener of emitter.listeners(event)) {
        if (!originalAppListeners.get(event)?.includes(listener)) emitter.removeListener(event, listener);
      }
    }
  }
});
