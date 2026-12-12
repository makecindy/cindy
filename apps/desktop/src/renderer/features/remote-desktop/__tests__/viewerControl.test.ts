import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease, RemoteDesktopRequest } from '@cindy/device-link';
import type {
  RememberedViewerResolution,
  RemoteDesktopViewerApi,
  RemoteViewerChannelRequest,
  RemoteViewerSafety,
} from '../../../../shared/remoteDesktopViewer';
import {
  clipboardFailureKey,
  DesktopViewerController,
  type ViewerSnapshot,
} from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
  receive: vi.fn(),
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return { receive: runtime.receive, dispose: vi.fn() };
  },
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let controller: DesktopViewerController;
let snapshot: ViewerSnapshot;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  controller?.dispose();
  vi.useRealTimers();
});
async function fixture(
  firstControl?: Promise<{ controlling: boolean }>,
  resolutionRestore = false,
  options: {
    caps?: Record<string, unknown>;
    remembered?: RememberedViewerResolution | null;
    root?: { clientWidth: number; clientHeight: number };
    api?: Partial<RemoteDesktopViewerApi>;
  } = {},
) {
  const control = vi.fn(async (enabled: boolean) => ({ controlling: enabled }));
  if (firstControl) control.mockImplementationOnce(() => firstControl);
  const heartbeat = vi.fn(async () => ({ controlling: true }));
  const switchDisplay = vi.fn(
    async (displayId: string, _serial?: number): Promise<RemoteDesktopLease | null> => ({
      lease: 'lease',
      display: { id: displayId, name: displayId, width: 1736, height: 1133 },
      controlling: true,
      videoKept: true,
    }),
  );
  const moveWindowHere = vi.fn(async () => ({ moved: true }));
  const clipboard = vi.fn(async () => {});
  const resolution = vi.fn(async (modeId: string) => ({
    lease: 'lease',
    controlling: false,
    display:
      modeId === 'hd'
        ? { id: 'one', width: 1920, height: 1080 }
        : { id: 'one', width: 3840, height: 2160 },
  }));
  let remembered = options.remembered ?? null;
  const memory = vi.fn(
    async (_generation: number, _displayId: string, value?: RememberedViewerResolution | null) => {
      if (value !== undefined) remembered = value;
      return remembered;
    },
  );
  const api = {
    state: async () => ({
      generation: 1,
      active: true,
      target: { deviceId: 'host', name: 'Computer' },
    }),
    onActive: () => () => {},
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    ice: async () => ({ kind: 'stun' }),
    clipboard,
    close: async () => {},
    fullscreen: async () => {},
    resize: async () => {},
    rendererReady: async () => {},
    presentationReady: async () => {},
    inputFocus: async () => {},
    request: async (_generation, request) => {
      switch (request.op) {
        case 'capabilities':
          return {
            version: 1,
            enabled: true,
            canControl: true,
            viewerDisplay: true,
            viewerDisplayRestore: true,
            resolutionRestore,
            clipboardText: true,
            automaticReconnect: true,
            displays: [{ id: 'one', name: 'Display', width: 1280, height: 720 }],
            ...options.caps,
          };
        case 'start':
          return {
            lease: 'lease',
            controlling: request.control === true,
            display: { id: 'one', width: 1280, height: 720 },
            ...(request.handoff ? { window: { app: 'Browser', title: 'Sign in' } } : {}),
          };
        case 'control':
          return control(request.enabled);
        case 'heartbeat':
          return heartbeat();
        case 'switchDisplay':
          return switchDisplay(request.displayId, request.serial);
        case 'moveWindowHere':
          return moveWindowHere();
        case 'displayModes':
          return [
            { id: '640', width: 640, height: 1242, current: false },
            { id: '4k', width: 3840, height: 2160, current: false },
          ];
        case 'resolution':
          return resolution(request.modeId);
        case 'viewerDisplay':
          return {
            lease: 'lease',
            controlling: request.control === true,
            display: { id: 'viewer', width: request.width, height: request.height },
            ...(request.keepVideo ? { videoKept: true } : {}),
          };
        case 'restoreViewerDisplay':
          return {
            lease: 'lease',
            controlling: false,
            display: { id: 'one', width: 1280, height: 720 },
          };
        case 'frame':
          return { jpeg: null };
        default:
          return {};
      }
    },
    resolution: memory,
    ...options.api,
  } satisfies RemoteDesktopViewerApi;
  controller = new DesktopViewerController(api, (options.root ?? {}) as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
  return { control, heartbeat, clipboard, resolution, memory, api, switchDisplay, moveWindowHere };
}
const present = () => runtime.post?.({ type: 'streaming', epoch: 'lease' });
const mode4k = { id: '4k', width: 3840, height: 2160, current: false };
const portrait = { id: '640', width: 640, height: 1242, current: false };
const inputEnabled = () =>
  runtime.receive.mock.calls.filter(([message]) => message.type === 'control').at(-1)?.[0]
    .enabled ?? false;

const multiDisplayCaps = {
  windowDisplay: true,
  displays: [
    { id: 'one', name: 'External', width: 3008, height: 1692 },
    { id: 'two', name: 'Built-in', width: 1736, height: 1133 },
  ],
};

it('follows the remote window once, then respects a manual screen choice and move', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  present();
  const hint = { type: 'windowDisplay', epoch: 'lease', id: 'two', serial: 1 };
  runtime.post?.(hint);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenCalledWith('two', 1);
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'displayGeometry',
    width: 1736,
    height: 1133,
    restore: true,
  });
  expect(snapshot).toMatchObject({ displayId: 'two', controlling: true, controlPending: false });
  expect(inputEnabled()).toBe(true);
  controller.selectDisplay('one');
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenLastCalledWith('one', undefined);
  expect(snapshot).toMatchObject({ displayId: 'one', followWindow: false });
  runtime.post?.(hint);
  expect(snapshot.windowTarget).toBeFalsy();
  runtime.post?.({ ...hint, serial: 2 });
  expect(snapshot.windowTarget).toBe('two');
  await expect(controller.moveWindowHere()).resolves.toBe(true);
  expect(current.moveWindowHere).toHaveBeenCalledOnce();
  expect(snapshot.windowTarget).toBeNull();
  expect(current.switchDisplay).toHaveBeenCalledTimes(2);
});

it('waits for the new video attempt before accepting input on the switched display', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  const request = vi.spyOn(current.api, 'request');
  const post = (type: string, attemptId?: string) => runtime.post?.({ type, epoch: 'lease', attemptId });
  post('iceConfig', 'old');
  post('streaming', 'old');
  expect(inputEnabled()).toBe(true);
  current.switchDisplay.mockResolvedValueOnce({
    lease: 'lease', display: multiDisplayCaps.displays[1], controlling: true, videoKept: false,
  });
  runtime.post?.({ type: 'windowDisplay', epoch: 'lease', id: 'two', serial: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ displayId: 'two', ready: false, controlling: false });
  post('streaming', 'old');
  post('streaming');
  post('framePresented');
  post('iceConfig', 'new');
  post('streaming', 'old');
  const click = {
    type: 'input', epoch: 'lease', sequence: 1,
    events: [{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }],
  };
  runtime.post?.(click);
  await vi.advanceTimersByTimeAsync(3000);
  expect(current.heartbeat).toHaveBeenCalled();
  expect(request.mock.calls.some(([, operation]) => operation.op === 'input')).toBe(false);
  expect(inputEnabled()).toBe(false);
  post('streaming', 'new');
  expect(snapshot).toMatchObject({ displayId: 'two', ready: true, controlling: true });
  expect(inputEnabled()).toBe(true);
  runtime.post?.({ ...click, sequence: 2 });
  expect(request.mock.calls.some(([, operation]) => operation.op === 'input')).toBe(true);
});

it('discards delayed screenshots and waits for a presentation from this display switch', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  const original = current.api.request;
  const previous = deferred<{ jpeg: string }>();
  const frame = vi.fn(async () => ({ jpeg: 'bmV3' })).mockReturnValueOnce(previous.promise);
  vi.spyOn(current.api, 'request').mockImplementation(async (generation, request) =>
    request.op === 'frame' ? frame() : original(generation, request));
  runtime.post?.({ type: 'framePresented', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(350);
  expect(frame).toHaveBeenCalledOnce();
  current.switchDisplay.mockResolvedValueOnce({
    lease: 'lease', display: multiDisplayCaps.displays[1], controlling: true, videoKept: false,
  });
  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  previous.resolve({ jpeg: 'b2xk' });
  await vi.advanceTimersByTimeAsync(350);
  expect(runtime.receive.mock.calls.filter(([message]) => message.type === 'frame')).toEqual([
    [{ type: 'frame', jpeg: 'bmV3', displayRevision: 1 }],
  ]);
  runtime.post?.({ type: 'framePresented', epoch: 'lease', displayRevision: 0 });
  expect(inputEnabled()).toBe(false);
  runtime.post?.({ type: 'framePresented', epoch: 'lease', displayRevision: 1 });
  expect(inputEnabled()).toBe(true);
  expect(snapshot).toMatchObject({ ready: true, displayId: 'two', transport: 'screenshots' });
});

it('keeps the current display interactive when the host refuses to switch input', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  present();
  current.switchDisplay.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_DISPLAY_BUSY'));
  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ displayId: 'one', windowTarget: 'two', ready: true, error: null });
  expect(inputEnabled()).toBe(true);
});

it('ignores old leases and offers a temporary jump when automatic switching is unavailable', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  present();
  const hint = { type: 'windowDisplay', epoch: 'lease', id: 'two', serial: 7 };
  runtime.post?.({ ...hint, epoch: 'old' });
  expect(current.switchDisplay).not.toHaveBeenCalled();
  current.switchDisplay.mockResolvedValueOnce(null);
  runtime.post?.(hint);
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ displayId: 'one', windowTarget: 'two', controlling: true });
  expect(inputEnabled()).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(snapshot.windowTarget).toBeNull();
  runtime.post?.(hint);
  expect(current.switchDisplay).toHaveBeenCalledOnce();
});

it('keeps high-resolution system modes on a restorable lease', async () => {
  const f = await fixture(undefined, true);
  present();
  await controller.resolution(mode4k);
  expect(f.resolution).toHaveBeenCalledWith('4k');
  expect(
    runtime.receive.mock.calls.some(([m]) => m.type === 'videoSettings' && m.width === 3840),
  ).toBe(true);
});

it('does not silently make a persistent resolution change on an older host', async () => {
  const f = await fixture();
  present();
  await expect(controller.resolution(mode4k)).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  expect(f.resolution).not.toHaveBeenCalled();
});

it('matches the viewer ratio without replacing the lease or resetting input sequence', async () => {
  const f = await fixture();
  present();
  await controller.fitDisplay(500, 1000);
  expect(snapshot.displayId).toBe('one');
  expect(snapshot.controlling).toBe(true);
  expect(f.control).toHaveBeenLastCalledWith(true);
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'videoSettings',
    width: 960,
    height: 1920,
    restore: false,
    audio: false,
  });
  expect(runtime.receive.mock.calls.filter(([m]) => m.type === 'init')).toHaveLength(1);
});

it('changes portrait resolution using the same temporary screen lease', async () => {
  await fixture();
  present();
  await controller.fitDisplay(500, 1000);
  await controller.resolution(portrait);
  expect(snapshot.controlling).toBe(true);
  expect(snapshot.displayId).toBe('one');
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'videoSettings',
    width: 640,
    height: 1242,
    restore: false,
    audio: false,
  });
  expect(runtime.receive.mock.calls.filter(([m]) => m.type === 'init')).toHaveLength(1);
});

it('orders manual copy/paste transfers and reports failure without reconnecting', async () => {
  const current = await fixture();
  present();
  const gate = deferred<void>();
  current.clipboard.mockImplementationOnce(() => gate.promise);
  const copy = controller.clipboard('copy');
  const paste = controller.clipboard('paste');
  await vi.advanceTimersByTimeAsync(0);
  expect(current.clipboard).toHaveBeenCalledExactlyOnceWith(1, 'copy');
  gate.resolve();
  await Promise.all([copy, paste]);
  expect(current.clipboard).toHaveBeenLastCalledWith(1, 'paste');
  current.clipboard.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'remote-viewer:clipboard': Error: [PRECONDITION_FAILED] CLIPBOARD_UNSUPPORTED",
    ),
  );
  await expect(controller.clipboard('paste')).rejects.toThrow(/^CLIPBOARD_UNSUPPORTED$/);
  expect(snapshot).toMatchObject({ controlling: true, ready: true, error: null });
  await controller.clipboard('copy');
  expect(current.clipboard).toHaveBeenCalledTimes(4);
});

it('releases the handoff paste barrier only when its explicit clipboard RPC settles', async () => {
  const gate = deferred<void>();
  const clipboard = vi.fn(() => gate.promise);
  await fixture(undefined, false, {
    caps: { handoffWindow: true, autoControl: true, platform: 'darwin' },
    api: {
      state: async () => ({ generation: 1, active: true, target: { deviceId: 'host', name: 'Computer', handoff: 'request' } }),
      clipboard,
    },
  });
  present();
  runtime.receive.mockClear();
  await controller.clipboard('paste');
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPaste' });
  expect(clipboard).not.toHaveBeenCalled();
  await expect(controller.clipboard('copy')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', pasteId: 3, epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(1, 'paste');
  expect(runtime.receive).not.toHaveBeenCalledWith({ type: 'releaseInput' });
  expect(runtime.receive).not.toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 3 });
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 3 });
  clipboard.mockRejectedValueOnce(new Error('CLIPBOARD_UNSUPPORTED'));
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', pasteId: 4, epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 4 });
  expect(snapshot.pasteFailure).not.toBeNull();
  clipboard.mockRejectedValueOnce(new Error(
    "Error invoking remote method 'remote-viewer:clipboard': Error: [PRECONDITION_FAILED] INVOKE_TIMEOUT",
  ));
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', pasteId: 5, epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.receive).not.toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 5 });
  expect(snapshot.controlling).toBe(false);
});

it('ignores clipboard messages from the picture; shortcuts reach the host as keys', async () => {
  const current = await fixture();
  present();
  runtime.post?.({ type: 'clipboard', action: 'copy', epoch: 'lease' });
  runtime.post?.({ type: 'clipboard', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(current.clipboard).not.toHaveBeenCalled();
  const init = runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0];
  expect(init).not.toHaveProperty('clipboardShortcuts');
  expect(init).toMatchObject({ macKeyboard: false });
});

const syncOn = async (clipboardSync: RemoteDesktopViewerApi['clipboardSync']) => {
  const current = await fixture(undefined, false, {
    api: {
      clipboardSync,
      preferences: async () => ({
        audio: true,
        idleTimeoutMinutes: 5,
        privacyScreen: false,
        hostMute: false,
        clipboardSync: true,
        lockOnExit: false,
        connectionRoute: 'auto',
      }),
    },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  return current;
};
const gateReleases = () =>
  runtime.receive.mock.calls.filter(([message]) => message.type === 'inputGate').length;
const idle: RemoteViewerSafety = { privacyActive: false, notice: null, clipboardProgress: null };

it('a paste shortcut holds the keys until the local clipboard has been pushed', async () => {
  const sync = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn(() => sync.promise);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledExactlyOnceWith(1);
  expect(gateReleases()).toBe(0);
  sync.resolve({ ...idle, notice: 'clipboardSyncSkipped' });
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(1);
  expect(snapshot.safety.notice).toBe('clipboardSyncSkipped');
});

it('an earlier paste reaching its deadline never opens the gate a later paste re-armed', async () => {
  const sync = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn(() => sync.promise);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(900);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(500);
  expect(clipboardSync).toHaveBeenCalledOnce();
  expect(gateReleases()).toBe(0);
  sync.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(1);
  clipboardSync.mockImplementationOnce(() => new Promise<RemoteViewerSafety>(() => {}));
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(600);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(999);
  expect(gateReleases()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(gateReleases()).toBe(2);
});

it('a paste shortcut is released after one second when the sync pass stalls; later pastes keep waiting on that pass', async () => {
  const sync = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn(() => sync.promise);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(999);
  expect(gateReleases()).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(gateReleases()).toBe(1);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(500);
  expect(clipboardSync).toHaveBeenCalledOnce();
  expect(gateReleases()).toBe(1);
  sync.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(2);
  clipboardSync.mockImplementationOnce(async () => idle);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledTimes(2);
  expect(gateReleases()).toBe(3);
});

it('tells the picture which modifier is copy/paste on the controlled computer', async () => {
  await fixture(undefined, false, { caps: { platform: 'darwin' } });
  expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
    clipboardModifier: 'meta',
  });
  controller.dispose();
  await fixture(undefined, false, { caps: { platform: 'win32' } });
  expect(runtime.receive.mock.calls.findLast(([m]) => m.type === 'init')?.[0]).toMatchObject({
    clipboardModifier: 'control',
  });
});

it('a display switch that drops and regains control without a reconnect drops the old paste sync', async () => {
  const first = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn(() => first.promise);
  await fixture(undefined, true, {
    api: {
      clipboardSync,
      preferences: async () => ({
        audio: true,
        idleTimeoutMinutes: 5,
        privacyScreen: false,
        hostMute: false,
        clipboardSync: true,
        lockOnExit: false,
        connectionRoute: 'auto',
      }),
    },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledOnce();
  await controller.resolution(mode4k);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    runtime.receive.mock.calls.filter(([m]) => m.type === 'control').map(([m]) => m.enabled),
  ).toContain(false);
  expect(inputEnabled()).toBe(true);
  const second = deferred<RemoteViewerSafety>();
  clipboardSync.mockImplementationOnce(() => second.promise);
  const before = gateReleases();
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledTimes(2);
  first.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(before);
  second.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(before + 1);
});

it('a paste waiting on the old session never opens the gate of the next one', async () => {
  const sync = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn(() => sync.promise);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledOnce();
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  await vi.advanceTimersByTimeAsync(0);
  sync.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(0);
  const again = deferred<RemoteViewerSafety>();
  clipboardSync.mockImplementationOnce(() => again.promise);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(clipboardSync).toHaveBeenCalledTimes(2);
  expect(gateReleases()).toBe(0);
  again.resolve(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(1);
});

it('a copy shortcut pulls the computer clipboard shortly after; paste never waits with sync off', async () => {
  const clipboardSync = vi.fn(async () => idle);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(199);
  expect(clipboardSync).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(clipboardSync).toHaveBeenCalledExactlyOnceWith(1);
  controller.dispose();
  const off = vi.fn(async () => idle);
  await fixture(undefined, false, { api: { clipboardSync: off } });
  present();
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(300);
  expect(off).not.toHaveBeenCalled();
  expect(gateReleases()).toBe(1);
});

it('tells the picture when the controller keyboard follows macOS Command rules', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'darwin' } });
  try {
    await fixture();
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      macKeyboard: true,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('drops queued clipboard work after host control is lost', async () => {
  const current = await fixture();
  present();
  const gate = deferred<void>();
  current.clipboard.mockImplementationOnce(() => gate.promise);
  const copy = controller.clipboard('copy');
  const paste = controller.clipboard('paste').catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(0);
  current.heartbeat.mockResolvedValue({ controlling: false });
  await vi.advanceTimersByTimeAsync(3000);
  gate.resolve();
  await copy;
  expect(await paste).toBe('DESKTOP_STOPPED');
  expect(current.clipboard).toHaveBeenCalledExactlyOnceWith(1, 'copy');
});

it.each([
  ['DESKTOP_VIEW_ONLY', 'copy', 'remoteDesktop.viewer.controlRequired'],
  ['CLIPBOARD_UNSUPPORTED', 'paste', 'remoteDesktop.viewer.clipboardUnsupported'],
  ['CLIPBOARD_EMPTY', 'paste', 'remoteDesktop.viewer.clipboardEmpty'],
  ['CLIPBOARD_TOO_LONG', 'copy', 'remoteDesktop.viewer.clipboardTooLong'],
  ['DESKTOP_CLIPBOARD_COPY_FAILED', 'copy', 'remoteDesktop.viewer.clipboardCopyFailed'],
  ['DESKTOP_CLIPBOARD_UNAVAILABLE', 'paste', 'remoteDesktop.viewer.clipboardPasteFailed'],
] as const)('explains %s on %s', (code, action, key) => {
  expect(clipboardFailureKey(new Error(code), action)).toBe(key);
});

it.each([true, false])(
  'keeps actions and real input aligned when control finishes before video: %s',
  async (controlFirst) => {
    const gate = deferred<{ controlling: boolean }>();
    const f = await fixture(gate.promise);
    if (!controlFirst) present();
    expect(snapshot).toMatchObject({ controlling: false, controlPending: true });
    expect(inputEnabled()).toBe(false);
    gate.resolve({ controlling: true });
    await vi.advanceTimersByTimeAsync(0);
    if (controlFirst) {
      expect(snapshot.controlling).toBe(false);
      present();
    }
    expect(snapshot).toMatchObject({ controlling: true, controlPending: false, ready: true });
    expect(inputEnabled()).toBe(true);
    controller.releaseInput();
    await controller.clipboard('copy');
    expect(f.clipboard).toHaveBeenCalledOnce();
    expect(snapshot.controlling).toBe(true);
    expect(inputEnabled()).toBe(true);
  },
);

it('does not present a usable desktop when the host refuses initial control', async () => {
  const f = await fixture(Promise.resolve({ controlling: false }));
  present();
  expect(f.control).toHaveBeenCalledExactlyOnceWith(true);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'controlUnavailable' });
});

it('shows a reconnectable error when host input is busy during control acquisition', async () => {
  const firstControl = Promise.reject(new Error('[PRECONDITION_FAILED] DESKTOP_INPUT_BUSY'));
  const f = await fixture(firstControl);
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'controlUnavailable' });
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  expect(f.control).toHaveBeenCalledTimes(2);
  expect(snapshot).toMatchObject({ ready: true, controlling: true, error: null });
});

it('sends workspace actions on the current lease only while controlling', async () => {
  const f = await fixture();
  present();
  const request = vi.spyOn(f.api, 'request');
  const sent = () =>
    request.mock.calls.flatMap(([, value]) => (value.op === 'windowAction' ? [value] : []));
  await controller.workspaceAction('workspaceLeft');
  await controller.workspaceAction('omarchyMenu');
  expect(sent()).toEqual([
    { op: 'windowAction', action: 'workspaceLeft', lease: 'lease' },
    { op: 'windowAction', action: 'omarchyMenu', lease: 'lease' },
  ]);
  request.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_INPUT_UNSUPPORTED'));
  await expect(controller.workspaceAction('workspaceRight')).rejects.toThrow(
    'DESKTOP_INPUT_UNSUPPORTED',
  );
  controller.dispose();

  const pending = await fixture(deferred<{ controlling: boolean }>().promise);
  present();
  expect(snapshot).toMatchObject({ controlling: false, controlPending: true });
  const pendingRequest = vi.spyOn(pending.api, 'request');
  await controller.workspaceAction('workspaceRight');
  expect(pendingRequest.mock.calls.some(([, value]) => value.op === 'windowAction')).toBe(false);
});

it('stops input and viewing after input queue overflow', async () => {
  await fixture();
  present();
  runtime.post?.({ type: 'inputOverflow', epoch: 'lease' });
  expect(snapshot).toMatchObject({ controlling: false, ready: false, error: 'controlUnavailable' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: true });
  await expect(controller.clipboard('paste')).rejects.toThrow('DESKTOP_VIEW_ONLY');
});

it('ignores a pre-transition heartbeat without briefly disabling newly granted control', async () => {
  const gate = deferred<{ controlling: boolean }>();
  const f = await fixture(gate.promise);
  present();
  f.heartbeat.mockResolvedValueOnce({ controlling: false });
  await vi.advanceTimersByTimeAsync(3000);
  gate.resolve({ controlling: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.controlling).toBe(true);
  expect(inputEnabled()).toBe(true);
});

it('requires control again after the host revokes it and the viewer reconnects', async () => {
  const f = await fixture();
  present();
  f.heartbeat.mockResolvedValue({ controlling: false });
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot.controlling).toBe(false);
  expect(snapshot.ready).toBe(false);
  expect(snapshot.error).toBe('controlUnavailable');
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: true });
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  expect(f.control).toHaveBeenCalledTimes(2);
  expect(snapshot.controlling).toBe(true);
  expect(inputEnabled()).toBe(true);
});

it('keeps confirmed control on an input timeout until the heartbeat settles it', async () => {
  const f = await fixture();
  present();
  const original = f.api.request;
  vi.spyOn(f.api, 'request').mockImplementation(async (generation, request) => {
    if (request.op === 'input') throw new Error('[PRECONDITION_FAILED] INVOKE_TIMEOUT');
    return original(generation, request);
  });
  runtime.post?.({
    type: 'input',
    epoch: 'lease',
    sequence: 1,
    events: [{ kind: 'release' }],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ controlling: true, ready: true, error: null });
  expect(inputEnabled()).toBe(true);
});

it('leaves the desktop when the host rejects an input batch', async () => {
  const f = await fixture();
  present();
  const original = f.api.request;
  vi.spyOn(f.api, 'request').mockImplementation(async (generation, request) => {
    if (request.op === 'input') throw new Error('[PRECONDITION_FAILED] DESKTOP_VIEW_ONLY');
    return original(generation, request);
  });
  runtime.post?.({
    type: 'input',
    epoch: 'lease',
    sequence: 1,
    events: [{ kind: 'release' }],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'controlUnavailable' });
});

it('coalesces rapid quality changes and waits for the current negotiation to present', async () => {
  await fixture();
  present();
  runtime.receive.mockClear();
  controller.settings({ quality: 'saver' });
  controller.settings({ quality: 'hd' });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    runtime.receive.mock.calls.filter(([message]) => message.type === 'videoSettings'),
  ).toHaveLength(1);
  controller.settings({ quality: 'auto' });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    runtime.receive.mock.calls.filter(([message]) => message.type === 'videoSettings'),
  ).toHaveLength(1);
  present();
  expect(
    runtime.receive.mock.calls.filter(([message]) => message.type === 'videoSettings'),
  ).toHaveLength(2);
  expect(snapshot.settings.quality).toBe('auto');
});

it('expires stale reception samples and clears video quality when the window is hidden', async () => {
  await fixture();
  present();
  runtime.post?.({
    type: 'network',
    epoch: 'lease',
    transport: 'direct',
    bytesPerSecond: 2048,
    latencyMs: 12,
    decodedFps: 1.4,
    packetLossPercent: 0,
  });
  expect(snapshot.receiveRate).toBe(2048);
  expect(snapshot.videoQuality).toEqual({ decodedFps: 1.4, packetLossPercent: 0 });
  controller.setHidden(true);
  expect(snapshot.videoQuality).toBeNull();
  const sample = { type: 'network', epoch: 'lease', transport: 'direct', decodedFps: 0 };
  runtime.post?.(sample);
  expect(snapshot.videoQuality).toBeNull();
  controller.setHidden(false);
  runtime.post?.(sample);
  expect(snapshot.videoQuality?.decodedFps).toBe(0);
  await vi.advanceTimersByTimeAsync(6000);
  expect(snapshot.receiveRate).toBeNull();
  expect(snapshot.latency).toBeNull();
  expect(snapshot.videoQuality).toBeNull();
});

it('does not let a fallback screenshot interrupt a pending video-settings negotiation', async () => {
  await fixture();
  runtime.post?.({ type: 'framePresented', epoch: 'lease' });
  runtime.receive.mockClear();
  controller.settings({ quality: 'saver' });
  await vi.advanceTimersByTimeAsync(0);
  controller.settings({ quality: 'auto' });
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'framePresented', epoch: 'lease' });
  expect(
    runtime.receive.mock.calls.filter(([message]) => message.type === 'videoSettings'),
  ).toHaveLength(1);
  runtime.post?.({ type: 'fallback', epoch: 'lease' });
  expect(
    runtime.receive.mock.calls.filter(([message]) => message.type === 'videoSettings'),
  ).toHaveLength(2);
});

it.each(['enable', 'biometric'] as const)(
  'retries the failed %s action rather than silently switching to automatic unlock',
  async (action) => {
    const { api } = await fixture();
    present();
    const credential = vi
      .fn()
      .mockRejectedValueOnce(new Error('CREDENTIAL_UNAVAILABLE'))
      .mockResolvedValue({
        available: true,
        autoUnlock: true,
        biometricAvailable: true,
        biometricVerification: true,
      });
    Object.assign(api, { credential });
    await controller.credential(action, true);
    controller.retryCredential();
    await vi.advanceTimersByTimeAsync(0);
    expect(credential).toHaveBeenNthCalledWith(2, 1, action, true);
    expect(snapshot.credentialNotice).toBeNull();
  },
);

it('requests window content sized for the actual desktop plus toolbar', async () => {
  const { api } = await fixture();
  present();
  const resize = vi.spyOn(api, 'resize');
  controller.actualSize();
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'actualSize' });
  expect(resize).toHaveBeenCalledWith(1, 1280, 780);
});

it('sizes the actual-size window without the fullscreen system inset on the toolbar', async () => {
  const toolbar = {
    style: { getPropertyValue: () => '42px' },
    getBoundingClientRect: () => ({ height: 102 }),
  };
  const { api } = await fixture(undefined, false, {
    root: { parentElement: { querySelector: () => toolbar } } as never,
  });
  present();
  const resize = vi.spyOn(api, 'resize');
  controller.actualSize();
  expect(resize).toHaveBeenCalledWith(1, 1280, 780);
});

it('passes actual logical geometry to rendering and reacquires control after fitting', async () => {
  const f = await fixture();
  const original = f.api.request;
  vi.spyOn(f.api, 'request').mockImplementation(async (generation, request) =>
    request.op === 'viewerDisplay'
      ? {
          lease: 'lease',
          controlling: false,
          display: { id: 'viewer', width: 960, height: 710 },
          viewerDisplayRequest: { width: request.width, height: request.height },
        }
      : original(generation, request),
  );
  present();
  await controller.fitDisplay(1920, 1420);
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'videoSettings',
    width: 960,
    height: 710,
    restore: false,
    audio: false,
  });
  expect(snapshot.controlling).toBe(true);
  expect(f.control).toHaveBeenLastCalledWith(true);
  const current = (await controller.resolutionModes()).filter((mode) => mode.current);
  expect(current).toMatchObject([{ width: 1920, height: 1420 }]);
});

const sent = (type: string) =>
  runtime.receive.mock.calls.filter(([message]) => message.type === type).map(([m]) => m);

it('keeps the running video when the host confirms a live display switch', async () => {
  const f = await fixture(undefined, false, { caps: { liveDisplaySwitch: true } });
  const request = vi.spyOn(f.api, 'request');
  present();
  runtime.receive.mockClear();
  await controller.fitDisplay(500, 1000);
  expect(request).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ op: 'viewerDisplay', keepVideo: true }),
    undefined,
  );
  expect(sent('displayGeometry')).toEqual([
    { type: 'displayGeometry', width: 960, height: 1920, restore: false },
  ]);
  expect(sent('videoSettings')).toEqual([]);
  expect(snapshot).toMatchObject({ transport: 'video', status: 'live', controlling: true });
});

it('rebuilds the video when a live-switch host does not confirm keeping it', async () => {
  const f = await fixture(undefined, true, { caps: { liveDisplaySwitch: true } });
  present();
  runtime.receive.mockClear();
  await controller.resolution(mode4k);
  expect(f.resolution).toHaveBeenCalledWith('4k');
  expect(sent('displayGeometry')).toEqual([]);
  expect(sent('videoSettings')).toEqual([
    { type: 'videoSettings', width: 3840, height: 2160, restore: true, audio: false },
  ]);
});

it('applies a listed mode without reading the mode list again', async () => {
  const f = await fixture(undefined, true);
  const request = vi.spyOn(f.api, 'request');
  present();
  await controller.resolution(mode4k);
  expect(request.mock.calls.some(([, r]) => r.op === 'displayModes')).toBe(false);
});

it('offers same-ratio choices after fitting and restores the original display', async () => {
  const f = await fixture();
  const request = vi.spyOn(f.api, 'request');
  present();
  expect((await controller.resolutionModes()).map((mode) => mode.id)).toEqual(['4k']);
  await controller.fitDisplay(500, 1000);
  expect(snapshot.fittedDisplay).toEqual({ width: 960, height: 1920 });
  const fitted = await controller.resolutionModes();
  expect(fitted.every((mode) => Math.abs(mode.width / mode.height - 0.5) < 0.003)).toBe(true);
  expect(fitted.find((mode) => mode.current)).toMatchObject({ width: 960, height: 1920 });
  await controller.resolution(fitted[0]);
  expect(request).toHaveBeenLastCalledWith(
    1,
    expect.objectContaining({ op: 'control', enabled: true }),
    undefined,
  );
  expect(snapshot.fittedDisplay).toEqual({ width: 960, height: 1920 });
  await controller.fitDisplay(500, 1000);
  expect(request.mock.calls.some(([, r]) => r.op === 'restoreViewerDisplay')).toBe(false);
  await controller.restoreDisplay();
  expect(request.mock.calls.some(([, r]) => r.op === 'restoreViewerDisplay')).toBe(true);
  expect(snapshot.fittedDisplay).toBeNull();
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', null);
});

it('remembers system modes per monitor and forgets the computer’s own mode', async () => {
  const f = await fixture(undefined, true);
  const original = f.api.request;
  vi.spyOn(f.api, 'request').mockImplementation(async (generation, r) =>
    r.op === 'displayModes'
      ? [
          { ...mode4k, current: true },
          { id: 'hd', width: 1920, height: 1080, current: false },
        ]
      : original(generation, r),
  );
  present();
  const [own, hd] = await controller.resolutionModes();
  await controller.resolution(hd);
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', {
    kind: 'mode',
    modeId: 'hd',
    width: 1920,
    height: 1080,
  });
  await controller.resolution(own);
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', null);
});

it('reapplies a remembered system mode once control and the first frame are ready', async () => {
  const f = await fixture(undefined, true, {
    remembered: { kind: 'mode', modeId: 'stale-id', width: 3840, height: 2160 },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledExactlyOnceWith('4k');
  expect(snapshot.controlling).toBe(true);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledOnce();
});

it('reapplies a remembered fit at its own size and ratio', async () => {
  const f = await fixture(undefined, false, {
    remembered: { kind: 'fit', width: 1280, height: 960 },
    root: { clientWidth: 1000, clientHeight: 500 },
  });
  const request = vi.spyOn(f.api, 'request');
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ op: 'viewerDisplay', width: 1280, height: 960 }),
    undefined,
  );
  expect(snapshot.fittedDisplay).toEqual({ width: 1280, height: 960 });
});

it('switches the fitted ratio and keeps it across same-ratio sizes', async () => {
  const f = await fixture();
  const request = vi.spyOn(f.api, 'request');
  present();
  await controller.fitDisplay(500, 1000);
  const screenRatio = { width: 1512, height: 982 };
  await controller.fitDisplay(1512, 982, true, undefined, { ratio: screenRatio });
  expect(request).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ op: 'viewerDisplay', width: 1512, height: 982 }),
    undefined,
  );
  expect(snapshot.fittedDisplay).toEqual(screenRatio);
  await controller.resolution({ id: 'fitted:1210x786', width: 1210, height: 786, current: false });
  expect(snapshot.fittedDisplay).toEqual(screenRatio);
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', { kind: 'fit', width: 1210, height: 786 });
});

it('does not retry a remembered choice that failed in this window', async () => {
  const f = await fixture(undefined, true, {
    remembered: { kind: 'mode', modeId: '4k', width: 3840, height: 2160 },
  });
  f.resolution.mockRejectedValueOnce(new Error('DESKTOP_DISPLAY_FAILED'));
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledOnce();
  f.heartbeat.mockResolvedValueOnce({ controlling: false });
  await vi.advanceTimersByTimeAsync(3000);
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledOnce();
});

const channelFixture = async (caps: Record<string, unknown> = { channelRequests: true }) => {
  let forward: ((message: RemoteViewerChannelRequest) => void) | null = null;
  const channelReply = vi.fn(async () => {});
  const f = await fixture(undefined, false, {
    caps,
    api: {
      onChannelRequest: (listener: (message: RemoteViewerChannelRequest) => void) => {
        forward = listener;
        return () => {};
      },
      channelReply,
    },
  });
  const ask = (request: Record<string, unknown>, id = 'id-1', generation = 1) =>
    forward?.({ generation, id, request: request as RemoteViewerChannelRequest['request'] });
  return { ...f, channelReply, ask };
};
const control = { op: 'control', lease: 'lease', enabled: true };

it('carries Main’s small requests over the live media data channel', async () => {
  const f = await channelFixture();
  present();
  f.ask(control);
  const [channel] = sent('channelRequest') as { id: string; request: unknown }[];
  expect(channel).toMatchObject({ id: 'id-1', request: control });
  runtime.post?.({
    type: 'channelReply',
    epoch: 'lease',
    id: 'id-1',
    ok: true,
    result: { controlling: true },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenCalledWith(1, 'id-1', {
    kind: 'result',
    value: { controlling: true },
  });
});

it('maps channel refusals to the relay and real failures to errors', async () => {
  const f = await channelFixture();
  present();
  f.ask(control, 'busy');
  runtime.post?.({
    type: 'channelReply',
    epoch: 'lease',
    id: 'busy',
    ok: false,
    error: 'DESKTOP_CHANNEL_BUSY',
  });
  f.ask({ op: 'displayModes', lease: 'lease' }, 'large');
  runtime.post?.({
    type: 'channelReply',
    epoch: 'lease',
    id: 'large',
    ok: false,
    error: 'DESKTOP_REPLY_TOO_LARGE',
  });
  f.ask(control, 'failed');
  runtime.post?.({
    type: 'channelReply',
    epoch: 'lease',
    id: 'failed',
    ok: false,
    error: 'DESKTOP_VIEW_ONLY',
  });
  f.ask(control, 'unsent');
  runtime.post?.({ type: 'channelRequestState', epoch: 'lease', id: 'unsent', sent: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenCalledWith(1, 'busy', { kind: 'relay' });
  expect(f.channelReply).toHaveBeenCalledWith(1, 'large', { kind: 'relay' });
  expect(f.channelReply).toHaveBeenCalledWith(1, 'failed', {
    kind: 'error',
    code: 'DESKTOP_VIEW_ONLY',
  });
  expect(f.channelReply).toHaveBeenCalledWith(1, 'unsent', { kind: 'relay' });
});

it('returns requests to the relay without video, support, the current lease or generation', async () => {
  const unsupported = await channelFixture({});
  present();
  unsupported.ask(control);
  await vi.advanceTimersByTimeAsync(0);
  expect(unsupported.channelReply).toHaveBeenLastCalledWith(1, 'id-1', { kind: 'relay' });
  controller.dispose();
  const f = await channelFixture();
  f.ask(control, 'before-video');
  present();
  f.ask({ ...control, lease: 'old' }, 'old-lease');
  f.ask(control, 'old-generation', 0);
  f.ask({ op: 'heartbeat', lease: 'lease' }, 'not-allowed');
  await vi.advanceTimersByTimeAsync(0);
  for (const id of ['before-video', 'old-lease', 'not-allowed'])
    expect(f.channelReply).toHaveBeenCalledWith(1, id, { kind: 'relay' });
  expect(f.channelReply).toHaveBeenCalledWith(0, 'old-generation', { kind: 'relay' });
  expect(sent('channelRequest')).toEqual([]);
});

it('settles carried requests as unknown when the media peer falls back', async () => {
  const f = await channelFixture();
  present();
  f.ask(control);
  runtime.post?.({ type: 'fallback', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenCalledWith(1, 'id-1', { kind: 'error', code: 'INVOKE_TIMEOUT' });
});

it('needs no separate control request when the host grants it with the lease and display changes', async () => {
  const f = await fixture(undefined, false, { caps: { autoControl: true } });
  const request = vi.spyOn(f.api, 'request');
  present();
  expect(f.control).not.toHaveBeenCalled();
  expect(snapshot).toMatchObject({ controlling: true, ready: true });
  await controller.fitDisplay(500, 1000);
  expect(request).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ op: 'viewerDisplay', control: true }),
    undefined,
  );
  expect(f.control).not.toHaveBeenCalled();
  expect(snapshot.controlling).toBe(true);
});

it('waits for auto-unlock to finish before reapplying a remembered resolution', async () => {
  const unlock = deferred<{
    available: boolean;
    autoUnlock: boolean;
    biometricAvailable: boolean;
    biometricVerification: boolean;
  }>();
  const settings = {
    available: true, autoUnlock: true, biometricAvailable: false, biometricVerification: false,
  };
  const credential = vi.fn(async (_generation: number, action: string) =>
    action === 'settings' ? settings : unlock.promise);
  const f = await fixture(undefined, true, {
    caps: { platform: 'darwin', autoControl: true },
    remembered: { kind: 'mode', modeId: '4k', width: 3840, height: 2160 },
    api: { credential },
  });
  expect(snapshot.credential).toEqual(settings);
  expect(credential).toHaveBeenCalledExactlyOnceWith(1, 'settings', undefined);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(credential).toHaveBeenCalledWith(1, 'unlock', undefined);
  expect(f.resolution).not.toHaveBeenCalled();
  unlock.resolve({
    available: true,
    autoUnlock: true,
    biometricAvailable: false,
    biometricVerification: false,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledExactlyOnceWith('4k');
});

it('keeps the enabled local setting when remote authentication fails after the first frame', async () => {
  const settings = { available: true, autoUnlock: true, biometricAvailable: true, biometricVerification: true };
  const credential = vi.fn().mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('CREDENTIAL_UNLOCK_UNAVAILABLE'));
  await fixture(undefined, false, { caps: { platform: 'darwin' }, api: { credential } });
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ credential: settings, credentialBusy: false, credentialNotice: 'credentialUnlockUnavailable' });
});

it.each(['before', 'after'])(
  'unlocks after automatic reconnect when local settings settle %s the new first frame',
  async (settles) => {
    const settings = { available: true, autoUnlock: true, biometricAvailable: true, biometricVerification: true };
    const read = deferred<typeof settings>();
    const credential = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue(settings);
    const f = await fixture(undefined, false, { caps: { platform: 'darwin' }, api: { credential } });
    present();
    f.heartbeat.mockRejectedValueOnce(new Error('CONNECTION_LOST'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(snapshot).toMatchObject({ ready: false, status: 'reconnecting', error: null });

    if (settles === 'before') read.resolve(settings);
    await vi.advanceTimersByTimeAsync(3000);
    expect(credential).toHaveBeenCalledExactlyOnceWith(1, 'settings', undefined);
    present();
    present();
    if (settles === 'after') read.resolve(settings);
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot).toMatchObject({ ready: true, credential: settings });
    expect(credential.mock.calls).toEqual([[1, 'settings', undefined], [1, 'unlock', undefined]]);

    f.heartbeat.mockRejectedValueOnce(new Error('CONNECTION_LOST'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(snapshot.ready).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    present();
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot.ready).toBe(true);
    expect(credential).toHaveBeenCalledTimes(2);
  },
);

it('distinguishes unsupported host input from missing permission', async () => {
  await fixture(undefined, false, { caps: { canControl: false } });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'inputUnsupported' });
});

it('shows a device screen as that device: touches, its own buttons and its turns', async () => {
  const requests: RemoteDesktopRequest[] = [];
  const screen = {
    plugin: 'cindy-simulator',
    pluginIdentity: '_ns__acme__cindy-simulator',
    id: 'sim',
    name: 'iPhone',
    platform: 'ios',
    cornerRadius: 0.1,
    maxTouches: 5,
    keyboard: true,
    buttons: [{ id: 'home', icon: 'home', label: 'Home' }],
  };
  await fixture(undefined, false, {
    api: {
      state: async () => ({
        generation: 1,
        active: true,
        target: {
          deviceId: 'host',
          name: 'Computer',
          screen: { plugin: screen.plugin, id: 'sim', pluginIdentity: '_ns__acme__cindy-simulator' },
        },
      }),
      request: async (_generation, request) => {
        requests.push(request);
        switch (request.op) {
          case 'capabilities':
            return {
              version: 1,
              enabled: true,
              canControl: false,
              platform: 'darwin',
              displays: [],
              liveScreens: true,
              autoControl: true,
            };
          case 'start':
            return {
              lease: 'lease',
              controlling: request.control === true,
              display: { id: 'live-screen:sim', name: 'iPhone', width: 390, height: 844 },
              screen,
            };
          case 'heartbeat':
            return { controlling: true };
          case 'screenShape':
            return request.known ? new Promise(() => {}) : { shape: { width: 844, height: 390 } };
          default:
            return {};
        }
      },
    },
  });
  expect(requests.find((request) => request.op === 'start')).toMatchObject({
    displayId: 'live-screen',
    screen: { plugin: 'cindy-simulator', id: 'sim', pluginIdentity: '_ns__acme__cindy-simulator' },
    control: true,
  });
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'deviceTouch',
    enabled: true,
    maxTouches: 5,
    keyboard: true,
  });
  present();
  expect(snapshot.screen?.name).toBe('iPhone');
  expect(snapshot.controlling).toBe(true);
  await vi.advanceTimersByTimeAsync(1100);
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'displayGeometry',
    width: 844,
    height: 390,
    restore: true,
  });
  expect(controller.deviceInput([{ kind: 'press', button: 'home' }])).toBe(true);
  expect(runtime.receive.mock.calls.filter(([message]) => message.type === 'events')).toEqual([
    [{ type: 'events', events: [{ kind: 'press', button: 'home' }] }],
  ]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(requests.some((request) => request.op === 'frame')).toBe(false);
});
