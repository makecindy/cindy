import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease, RemoteDesktopRequest } from '@cindy/device-link';
import { DEFAULT_VIEWER_PREFERENCES } from '../../../../shared/remoteDesktopViewer';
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
  const switchInputSource = vi.fn(async () => ({ switched: true }));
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
            viewerDisplay: !resolutionRestore,
            viewerDisplayRestore: !resolutionRestore,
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
        case 'switchInputSource':
          return switchInputSource();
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
    preferences: async () => ({ ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: false }),
    ...options.api,
  } satisfies RemoteDesktopViewerApi;
  const root = options.root ?? { clientWidth: 960, clientHeight: 1920 };
  controller = new DesktopViewerController(api, root as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
  return { control, heartbeat, clipboard, resolution, memory, api, root, switchDisplay, moveWindowHere, switchInputSource };
}
const present = () => runtime.post?.({ type: 'streaming', epoch: 'lease' });
const mode4k = { id: '4k', width: 3840, height: 2160, current: false };
function resize(root: { clientWidth: number; clientHeight: number }, width: number, height: number) {
  Object.assign(root, { clientWidth: width, clientHeight: height });
  runtime.post?.({ type: 'viewportChanged', width, height, epoch: 'lease' });
}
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

it.each([true, false])(
  'gates manual display reconnect input until the new lease presents (liveDisplaySwitch %s)',
  async (liveDisplaySwitch) => {
    const { api } = await fixture(undefined, false, {
      caps: { platform: 'win32', displays: multiDisplayCaps.displays, liveDisplaySwitch },
    });
    present();
    const original = api.request;
    const request = vi.spyOn(api, 'request').mockImplementation(async (generation, operation) => {
      if (operation.op === 'start') {
        return { lease: 'new', display: multiDisplayCaps.displays[1], controlling: true };
      }
      return original(generation, operation);
    });
    controller.selectDisplay('two');
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.map(([, operation]) => operation.op)).toEqual([
      'stop', 'capabilities', 'start',
    ]);
    const input = (epoch: string, sequence: number) =>
      runtime.post?.({
        type: 'input', epoch, sequence, events: [{ kind: 'move', x: 0.5, y: 0.5 }],
      });
    present();
    input('lease', 1);
    input('new', 2);
    expect(snapshot).toMatchObject({ displayId: 'two', ready: false, controlling: false });
    expect(request.mock.calls.some(([, operation]) => operation.op === 'input')).toBe(false);
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'ack', epoch: 'new', sequence: 2 });
    runtime.post?.({ type: 'input', epoch: 'new', sequence: 3, events: [{ kind: 'release' }] });
    runtime.post?.({ type: 'framePresented', epoch: 'new', displayRevision: 0 });
    input('new', 4);
    expect(snapshot.controlling).toBe(true);
    expect(request.mock.calls.flatMap(([, op]) => op.op === 'input' ? [op.sequence] : []))
      .toEqual([3, 4]);
  },
);

it('does not control a fallback display if the manually selected display disappears', async () => {
  const caps = { platform: 'win32', displays: multiDisplayCaps.displays };
  const { api } = await fixture(undefined, false, { caps });
  present();
  const original = api.request;
  const request = vi.spyOn(api, 'request');
  caps.displays = multiDisplayCaps.displays.slice(0, 1);
  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(6000);
  expect(request.mock.calls.map(([, operation]) => operation.op)).toEqual(['stop', 'capabilities']);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'disconnected' });
  caps.displays = multiDisplayCaps.displays;
  request.mockImplementation(async (generation, operation) => {
    if (operation.op === 'start') {
      return { lease: 'restored', display: caps.displays[1], controlling: true };
    }
    return original(generation, operation);
  });
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.find(([, op]) => op.op === 'start')?.[1]).toMatchObject({
    displayId: 'two',
  });
  runtime.post?.({ type: 'streaming', epoch: 'restored' });
  expect(snapshot).toMatchObject({ displayId: 'two', controlling: true, error: null });
});

it('stops a replacement lease reporting a different display before acquiring control', async () => {
  const { api } = await fixture(undefined, false, { caps: { displays: multiDisplayCaps.displays } });
  present();
  const request = vi.spyOn(api, 'request');
  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.map(([, operation]) => operation.op)).toEqual([
    'stop', 'capabilities', 'start', 'stop',
  ]);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, error: 'disconnected' });
});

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

it('switches displays optimistically without flashing controlPending or losing control', async () => {
  const current = await fixture(undefined, false, { caps: multiDisplayCaps });
  present();
  let resolveSwitch!: (value: {
    lease: string;
    display: (typeof multiDisplayCaps.displays)[number];
    controlling: boolean;
    videoKept: boolean;
  }) => void;
  current.switchDisplay.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSwitch = resolve;
      }),
  );
  controller.selectDisplay('two');
  expect(snapshot).toMatchObject({
    displayId: 'two',
    controlling: true,
    controlPending: false,
    ready: true,
  });
  resolveSwitch({
    lease: 'lease',
    display: multiDisplayCaps.displays[1],
    controlling: true,
    videoKept: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({
    displayId: 'two',
    controlling: true,
    controlPending: false,
    ready: true,
  });
});

it('keeps displayId synced on queued switch videoKept:false, rolls back busy queued switches, enforces audioOwner, and aborts detach on switch failure', async () => {
  const threeDisplayCaps = {
    ...multiDisplayCaps,
    multiDisplay: true as const,
    systemAudio: true,
    displays: [
      ...multiDisplayCaps.displays,
      { id: 'three', name: 'Third', width: 1920, height: 1080 },
    ],
  };
  let emitActive!: Parameters<RemoteDesktopViewerApi['onActive']>[0];
  const openDisplay = vi.fn(async () => {});
  const current = await fixture(undefined, false, {
    caps: threeDisplayCaps,
    api: {
      onActive: (callback) => {
        emitActive = callback;
        return () => {};
      },
      openDisplay,
    },
  });
  present();
  emitActive({
    target: { deviceId: 'host', name: 'Host' },
    active: true,
    generation: 1,
    audioOwner: false,
    hasSiblingWindows: true,
    windowRole: 'child',
  });
  controller.settings({ audio: true });
  await vi.advanceTimersByTimeAsync(0);

  let resolveFirst!: (value: {
    lease: string;
    display: (typeof threeDisplayCaps.displays)[number];
    controlling: boolean;
    videoKept: boolean;
  }) => void;
  current.switchDisplay.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
  );
  controller.selectDisplay('two');
  controller.selectDisplay('three');
  expect(snapshot.displayId).toBe('three');
  resolveFirst({
    lease: 'lease',
    display: threeDisplayCaps.displays[1],
    controlling: true,
    videoKept: false,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.displayId).toBe('two');
  expect(current.switchDisplay).toHaveBeenCalledTimes(1);
  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'videoSettings', width: 1736, height: 1133, audio: false }),
  );

  current.switchDisplay.mockResolvedValueOnce({
    lease: 'lease',
    display: threeDisplayCaps.displays[2],
    controlling: true,
    videoKept: true,
  });
  runtime.post?.({ type: 'iceConfig', epoch: 'lease', attemptId: 'after-swap' });
  runtime.post?.({ type: 'streaming', epoch: 'lease', attemptId: 'after-swap' });
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenCalledTimes(2);
  expect(current.switchDisplay).toHaveBeenNthCalledWith(2, 'three', undefined);
  expect(snapshot.displayId).toBe('three');

  let resolveSecond!: (value: {
    lease: string;
    display: (typeof threeDisplayCaps.displays)[number];
    controlling: boolean;
    videoKept: boolean;
  }) => void;
  current.switchDisplay.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSecond = resolve;
      }),
  );
  current.switchDisplay.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_DISPLAY_BUSY'));
  controller.selectDisplay('one');
  controller.selectDisplay('two');
  resolveSecond({
    lease: 'lease',
    display: threeDisplayCaps.displays[0],
    controlling: true,
    videoKept: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenCalledTimes(4);
  expect(snapshot.displayId).toBe('one');

  current.switchDisplay.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_DISPLAY_BUSY'));
  await controller.detachDisplay('one', 'two');
  expect(openDisplay).not.toHaveBeenCalled();
});

it('completes active-display detachment after reconnect fallback once the old lease stops, and aborts if superseded', async () => {
  const linuxMultiCaps = {
    ...multiDisplayCaps,
    multiDisplay: true as const,
    windowDisplay: false,
    displays: [
      ...multiDisplayCaps.displays,
      { id: 'three', name: 'Third', width: 1920, height: 1080 },
    ],
  };
  const openDisplay = vi.fn(async () => {});
  const current = await fixture(undefined, false, {
    caps: linuxMultiCaps,
    api: { openDisplay },
  });
  present();

  const originalRequest = current.api.request;
  let releaseStop = deferred<{ ok: true }>();
  let leaseCounter = 1;
  vi.spyOn(current.api, 'request').mockImplementation((generation, request) => {
    if (request.op === 'stop') return releaseStop.promise;
    if (request.op === 'start') {
      const display =
        linuxMultiCaps.displays.find((item) => item.id === request.displayId) ??
        linuxMultiCaps.displays[0];
      return Promise.resolve({
        lease: `lease-${++leaseCounter}`,
        display,
        controlling: request.control === true,
      });
    }
    return originalRequest(generation, request);
  });

  current.switchDisplay.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_INPUT_UNSUPPORTED'));
  const detachUnsupported = controller.detachDisplay('one', 'two', { screenX: 400, screenY: 180 });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.displayId).toBe('two');
  expect(openDisplay).not.toHaveBeenCalled();

  releaseStop.resolve({ ok: true });
  await detachUnsupported;
  expect(openDisplay).toHaveBeenCalledExactlyOnceWith(1, 'one', { screenX: 400, screenY: 180 });

  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'framePresented', epoch: `lease-${leaseCounter}`, displayRevision: 0 });
  expect(snapshot).toMatchObject({ displayId: 'two', controlling: true });
  openDisplay.mockClear();
  releaseStop = deferred<{ ok: true }>();
  current.switchDisplay.mockResolvedValueOnce(null);
  const detachNull = controller.detachDisplay('two', 'one');
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.displayId).toBe('one');
  expect(openDisplay).not.toHaveBeenCalled();

  releaseStop.resolve({ ok: true });
  await detachNull;
  expect(openDisplay).toHaveBeenCalledExactlyOnceWith(1, 'two', undefined);

  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'framePresented', epoch: `lease-${leaseCounter}`, displayRevision: 0 });
  expect(snapshot).toMatchObject({ displayId: 'one', controlling: true });
  openDisplay.mockClear();
  releaseStop = deferred<{ ok: true }>();
  current.switchDisplay.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_INPUT_UNSUPPORTED'));
  const detachSuperseded = controller.detachDisplay('one', 'two');
  await vi.advanceTimersByTimeAsync(0);
  controller.selectDisplay('three');
  releaseStop.resolve({ ok: true });
  await detachSuperseded;
  expect(openDisplay).not.toHaveBeenCalled();
});

it('preserves queuedDisplaySwitch across a videoKept=false switch and executes it once reconnect becomes ready', async () => {
  const tripleCaps = {
    ...multiDisplayCaps,
    multiDisplay: true as const,
    displays: [
      ...multiDisplayCaps.displays,
      { id: 'three', name: 'Third', width: 1920, height: 1080 },
    ],
  };
  const current = await fixture(undefined, false, { caps: tripleCaps });
  const post = (type: string, attemptId?: string) => runtime.post?.({ type, epoch: 'lease', attemptId });
  post('iceConfig', 'attempt-1');
  post('streaming', 'attempt-1');
  expect(snapshot).toMatchObject({ displayId: 'one', ready: true, controlling: true });

  const firstSwitch = deferred<{
    lease: string;
    display: { id: string; name: string; width: number; height: number };
    controlling: boolean;
    videoKept: boolean;
  }>();
  current.switchDisplay.mockReturnValueOnce(firstSwitch.promise);
  current.switchDisplay.mockResolvedValueOnce({
    lease: 'lease',
    display: tripleCaps.displays[2],
    controlling: true,
    videoKept: true,
  });

  controller.selectDisplay('two');
  controller.selectDisplay('three');
  firstSwitch.resolve({
    lease: 'lease',
    display: tripleCaps.displays[1],
    controlling: true,
    videoKept: false,
  });
  await vi.advanceTimersByTimeAsync(0);

  expect(snapshot).toMatchObject({ displayId: 'two', ready: false, status: 'reconnecting' });
  expect(current.switchDisplay).toHaveBeenCalledTimes(1);

  post('iceConfig', 'attempt-2');
  post('streaming', 'attempt-2');
  await vi.advanceTimersByTimeAsync(0);

  expect(current.switchDisplay).toHaveBeenCalledTimes(2);
  expect(current.switchDisplay).toHaveBeenNthCalledWith(2, 'three', undefined);
  expect(snapshot).toMatchObject({ displayId: 'three', ready: true, controlling: true });
});

it('retains sibling activateDisplaySeq received while connecting and applies it once ready', async () => {
  let pushActive!: Parameters<RemoteDesktopViewerApi['onActive']>[0];
  const current = await fixture(undefined, false, {
    caps: { ...multiDisplayCaps, multiDisplay: true as const },
    api: {
      onActive: (listener) => {
        pushActive = listener;
        return () => {};
      },
    },
  });
  expect(snapshot).toMatchObject({ displayId: 'one', ready: false });

  current.switchDisplay.mockResolvedValueOnce({
    lease: 'lease',
    display: multiDisplayCaps.displays[1],
    controlling: true,
    videoKept: true,
  });

  pushActive({
    active: true,
    generation: 1,
    target: { deviceId: 'mac', name: 'Mac' },
    activateDisplayId: 'two',
    activateDisplaySeq: 7,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).not.toHaveBeenCalled();

  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenCalledExactlyOnceWith('two', undefined);
  expect(snapshot).toMatchObject({ displayId: 'two', ready: true, controlling: true });

  pushActive({
    active: true,
    generation: 1,
    target: { deviceId: 'mac', name: 'Mac' },
    activateDisplayId: 'one',
    activateDisplaySeq: 7,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(current.switchDisplay).toHaveBeenCalledTimes(1);
});

it('defers media settings and sibling audio-owner updates until display switching settles', async () => {
  let pushActive!: Parameters<RemoteDesktopViewerApi['onActive']>[0];
  const current = await fixture(undefined, false, {
    caps: { ...multiDisplayCaps, multiDisplay: true as const, systemAudio: true },
    api: {
      onActive: (listener) => {
        pushActive = listener;
        return () => {};
      },
    },
  });
  const post = (type: string, attemptId?: string) => runtime.post?.({ type, epoch: 'lease', attemptId });
  post('iceConfig', 'attempt-1');
  post('streaming', 'attempt-1');
  expect(snapshot).toMatchObject({ displayId: 'one', ready: true, controlling: true });

  const pendingSwitch = deferred<{
    lease: string;
    display: { id: string; name: string; width: number; height: number };
    controlling: boolean;
    videoKept: boolean;
  }>();
  current.switchDisplay.mockReturnValueOnce(pendingSwitch.promise);

  runtime.receive.mockClear();
  controller.selectDisplay('two');
  controller.settings({ audio: true });
  pushActive({
    active: true,
    generation: 1,
    target: { deviceId: 'mac', name: 'Mac' },
    audioOwner: true,
  });
  await vi.advanceTimersByTimeAsync(500);

  expect(
    runtime.receive.mock.calls.some(([msg]) => (msg as { type?: string }).type === 'videoSettings'),
  ).toBe(false);

  pendingSwitch.resolve({
    lease: 'lease',
    display: multiDisplayCaps.displays[1],
    controlling: true,
    videoKept: true,
  });
  await vi.advanceTimersByTimeAsync(0);

  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'videoSettings', audio: true }),
  );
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
    [{ type: 'frame', epoch: 'lease', jpeg: 'bmV3', displayRevision: 1 }],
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
  await controller.followWindow();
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

it('suspends input and host resolution changes while floating without restarting the stream', async () => {
  const { root, api } = await fixture();
  present();
  await controller.followWindow();
  const request = vi.spyOn(api, 'request');
  resize(root, 850, 600);
  controller.setFloating(true);
  expect(inputEnabled()).toBe(false);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'control', enabled: false, release: true });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'fit' });
  resize(root, 400, 225);
  runtime.post?.({ type: 'input', epoch: 'lease', sequence: 3, events: [{ kind: 'move', x: 0.5, y: 0.5 }] });
  await vi.advanceTimersByTimeAsync(500);
  expect(request.mock.calls.map(([, req]) => req.op)).not.toContain('input');
  expect(request.mock.calls.map(([, req]) => req.op)).not.toContain('viewerDisplay');
  resize(root, 960, 1920);
  controller.setFloating(false);
  expect(inputEnabled()).toBe(true);
  resize(root, 1080, 1200);
  await vi.advanceTimersByTimeAsync(300);
  expect(request.mock.calls.map(([, req]) => req.op)).toContain('viewerDisplay');
  expect(runtime.receive.mock.calls.filter(([m]) => m.type === 'init')).toHaveLength(1);
});

it('changes portrait resolution using the same temporary screen lease', async () => {
  const { root } = await fixture();
  present();
  await controller.followWindow();
  resize(root, 640, 1242);
  await vi.advanceTimersByTimeAsync(250);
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
    caps: { clipboardSync: true },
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
        localIme: false,
        smartKeyMapping: true,
        captureSystemShortcuts: true,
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
  expect(clipboardSync).toHaveBeenCalledExactlyOnceWith(1, 'paste');
  expect(gateReleases()).toBe(0);
  sync.resolve({ ...idle, notice: 'clipboardSyncTooLarge' });
  await vi.advanceTimersByTimeAsync(0);
  expect(gateReleases()).toBe(1);
  expect(snapshot.safety.notice).toBe('clipboardSyncTooLarge');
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
    caps: { clipboardSync: true },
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
        localIme: false,
        smartKeyMapping: true,
        captureSystemShortcuts: true,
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

it('a copy shortcut pulls the computer clipboard shortly after; paste never waits when host lacks clipboardSync', async () => {
  const clipboardSync = vi.fn(async () => idle);
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(199);
  expect(clipboardSync).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(clipboardSync).toHaveBeenCalledExactlyOnceWith(1, 'copy');
  controller.dispose();
  const off = vi.fn(async () => idle);
  await fixture(undefined, false, { caps: { clipboardSync: false }, api: { clipboardSync: off } });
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

it('counts all advertised Mac displays before a sibling viewer opens for input-only paste', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'win32' } });
  try {
    await fixture(undefined, false, {
      caps: { ...multiDisplayCaps, multiDisplay: true, platform: 'darwin', clipboardText: false },
    });
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      ctrlPasteAsInput: true, fallbackDisplayCount: 2,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])('uses input when a Mac offers no clipboard service with desktopFiles=%s', async desktopFiles => {
  vi.stubGlobal('window', { electronAPI: { platform: 'win32' } });
  try {
    const files = vi.fn(async () => false);
    await fixture(undefined, false, {
      caps: { platform: 'darwin', desktopFiles, clipboardSync: false, clipboardContent: false, clipboardText: false },
      api: { files },
    });
    present();
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      ctrlPasteAsInput: true, ctrlPasteOnHost: false, desktopFiles,
    });
    runtime.post?.({ type: 'pasteTooLong', epoch: 'lease' });
    expect(snapshot.pasteFailure?.code).toBe('CLIPBOARD_TOO_LONG');
    expect(snapshot.controlling).toBe(true);
    if (desktopFiles) {
      runtime.post?.({ type: 'fileIntent', action: 'paste', pasteId: 3, epoch: 'lease' });
      await vi.advanceTimersByTimeAsync(0);
      expect(files).toHaveBeenCalledExactlyOnceWith(1, 'paste');
      expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 3, pasteText: false });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('copies selected Mac text on demand after ruling out files without enabling background sync', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'win32' } });
  try {
    const files = vi.fn(async () => false);
    const clipboard = vi.fn(async () => {});
    const clipboardSync = vi.fn(async () => idle);
    await fixture(undefined, false, {
      caps: { platform: 'darwin', desktopFiles: true, clipboardContent: true, clipboardSync: false },
      api: { files, clipboard, clipboardSync },
    });
    present();
    runtime.post?.({ type: 'fileIntent', action: 'copy', pasteId: 5, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(files).toHaveBeenCalledExactlyOnceWith(1, 'copy');
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(1, 'copy');
    expect(clipboardSync).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])('waits for the Mac to write and paste once with desktopFiles=%s', async desktopFiles => {
  vi.stubGlobal('window', { electronAPI: { platform: 'win32' } });
  try {
    const files = vi.fn(async () => false);
    const clipboardSync = vi.fn(async () => idle);
    const ack = deferred<void>();
    const clipboard = vi.fn(() => ack.promise);
    await fixture(undefined, false, {
      caps: { platform: 'darwin', desktopFiles, clipboardSync: true, clipboardContent: true },
      api: { files, clipboard, clipboardSync },
    });
    present();
    await vi.advanceTimersByTimeAsync(0);
    runtime.post?.({ type: desktopFiles ? 'fileIntent' : 'clipboardIntent',
      action: 'paste', pasteId: 7, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(files).toHaveBeenCalledTimes(desktopFiles ? 1 : 0);
    expect(runtime.receive.mock.calls.filter(([m]) => m.type === 'hostPasteDone')).toEqual([]);
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(1, 'paste');
    expect(clipboardSync).not.toHaveBeenCalled();
    ack.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.receive.mock.calls.filter(([m]) => m.type === 'hostPasteDone')).toEqual([
      [expect.objectContaining({ pasteId: 7 })],
    ]);
    expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ pasteText: true }));
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      ctrlPasteOnHost: true, clipboardModifier: 'meta', desktopFiles,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('never replays a Mac paste after a failed write or a completed file transfer', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'win32' } });
  try {
    const files = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const clipboard = vi.fn().mockRejectedValue(new Error('[PRECONDITION_FAILED] DESKTOP_CLIPBOARD_WRITE_FAILED'));
    const clipboardSync = vi.fn(async () => idle);
    await fixture(undefined, false, {
      caps: { platform: 'darwin', desktopFiles: true, clipboardSync: true, clipboardContent: true },
      api: { files, clipboard, clipboardSync },
    });
    present();
    for (const pasteId of [1, 2]) {
      runtime.post?.({ type: 'fileIntent', action: 'paste', pasteId, epoch: 'lease' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId, pasteText: false });
    }
    expect(snapshot.pasteFailure?.code).toBe('DESKTOP_CLIPBOARD_WRITE_FAILED');
    expect(snapshot.fileNotice?.key).toBe('filePasted');
    expect(clipboard).toHaveBeenCalledOnce();
    expect(clipboardSync).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses the file bridge once per gesture and only replays plain paste when no files were offered', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'darwin' } });
  try {
    const files = vi.fn<NonNullable<RemoteDesktopViewerApi['files']>>().mockResolvedValue(true);
    const clipboardSync = vi.fn(async () => idle);
    await fixture(undefined, false, { caps: { desktopFiles: true, clipboardSync: true },
      api: { files, clipboardSync } });
    present();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      desktopFiles: true, fileClipboard: true,
    });
    runtime.post?.({ type: 'fileIntent', action: 'copy', pasteId: 1, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(files).toHaveBeenCalledWith(1, 'copy');
    expect(snapshot.fileNotice?.key).toBe('fileCopied');
    expect(clipboardSync).not.toHaveBeenCalled();
    files.mockResolvedValueOnce(false);
    runtime.post?.({ type: 'fileIntent', action: 'paste', pasteId: 2, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(clipboardSync).toHaveBeenCalledExactlyOnceWith(1, 'paste');
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 2, pasteText: true });
    files.mockResolvedValueOnce('cancelled');
    runtime.post?.({ type: 'fileIntent', action: 'paste', pasteId: 3, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 3, pasteText: false });
    expect(clipboardSync).toHaveBeenCalledOnce();
    files.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_CLIPBOARD_COPY_FAILED'));
    runtime.post?.({ type: 'fileIntent', action: 'copy', pasteId: 4, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot.fileNotice?.key).toBe('clipboardCopyFailed');
    files.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_FILE_TRANSFER_FAILED'));
    runtime.post?.({ type: 'fileIntent', action: 'paste', pasteId: 5, epoch: 'lease' });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'hostPasteDone', pasteId: 5, pasteText: false });
    expect(clipboardSync).toHaveBeenCalledOnce();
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

it('enables swapCmdCtrl across darwin/non-darwin peers, updates on preference change, and forwards systemKey events', async () => {
  vi.stubGlobal('window', { electronAPI: { platform: 'darwin' } });
  const systemKey = {
    emit: null as
      | ((event: import('../../../../shared/remoteDesktopViewer').RemoteViewerSystemKeyEvent) => void)
      | null,
  };
  const openShortcutPermission = vi.fn(async () => true);
  let savedPrefs = { ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: false };
  try {
    await fixture(undefined, false, {
      caps: { platform: 'win32' },
      api: {
        onSystemKey: (listener) => {
          systemKey.emit = listener;
          return () => {
            systemKey.emit = null;
          };
        },
        openShortcutPermission,
        preferences: async (_generation, patch) => {
          if (patch) savedPrefs = { ...savedPrefs, ...patch };
          return savedPrefs;
        },
      },
    });
    present();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      swapCmdCtrl: true,
    });

    await controller.preference({ smartKeyMapping: false });
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'keyMapping', swapCmdCtrl: false });

    await controller.preference({ smartKeyMapping: true });
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'keyMapping', swapCmdCtrl: true });

    systemKey.emit?.({ kind: 'status', status: 'permission' });
    expect(snapshot.shortcutCaptureStatus).toBe('permission');

    const keyEvent = {
      kind: 'key' as const,
      code: 'Tab',
      down: true,
      ctrl: false,
      alt: false,
      shift: false,
      meta: true,
    };
    systemKey.emit?.(keyEvent);
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'systemKey', ...keyEvent });

    systemKey.emit?.({ kind: 'escape' });
    expect(runtime.receive).toHaveBeenCalledWith({ type: 'systemKey', kind: 'escape' });

    await controller.openShortcutPermission();
    expect(openShortcutPermission).toHaveBeenCalledExactlyOnceWith();
    expect(snapshot.shortcutCaptureStatus).toBe('idle');

    controller.dispose();
    runtime.receive.mockClear();
    await fixture(undefined, false, { caps: { platform: 'darwin' } });
    expect(runtime.receive.mock.calls.find(([m]) => m.type === 'init')?.[0]).toMatchObject({
      swapCmdCtrl: false,
    });
  } finally {
    vi.unstubAllGlobals();
  }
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

it('reconnects after a local input queue overflow and resumes control on the rebuilt connection', async () => {
  const f = await fixture();
  present();
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true });
  const request = vi.spyOn(f.api, 'request');
  runtime.receive.mockClear();
  runtime.post?.({ type: 'inputOverflow', epoch: 'lease' });
  expect(snapshot).toMatchObject({ status: 'reconnecting', ready: false, controlling: false, error: null });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: true });
  expect(runtime.receive).not.toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  await vi.advanceTimersByTimeAsync(3000);
  expect(request.mock.calls.filter(([, operation]) => operation.op === 'start')).toHaveLength(1);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true, error: null });
  expect(inputEnabled()).toBe(true);
  runtime.post?.({
    type: 'input', epoch: 'lease', sequence: 1, events: [{ kind: 'move', x: 0.4, y: 0.6 }],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    request.mock.calls.flatMap(([, operation]) =>
      operation.op === 'input' ? [operation.sequence] : [],
    ),
  ).toEqual([1]);
});

it('still stops control when the host reports input unavailable', async () => {
  const f = await fixture();
  present();
  const original = f.api.request;
  vi.spyOn(f.api, 'request').mockImplementation(async (generation, request) => {
    if (request.op === 'input') throw new Error('[PRECONDITION_FAILED] DESKTOP_INPUT_UNAVAILABLE');
    return original(generation, request);
  });
  runtime.receive.mockClear();
  runtime.post?.({
    type: 'input', epoch: 'lease', sequence: 1, events: [{ kind: 'release' }],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ status: 'stopped', ready: false, controlling: false, error: 'controlUnavailable' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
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
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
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
  const f = await fixture(undefined, false, { root: { clientWidth: 1920, clientHeight: 1420 } });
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
  const request = f.api.request;
  await controller.followWindow();
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'videoSettings',
    width: 960,
    height: 710,
    restore: false,
    audio: false,
  });
  expect(snapshot.controlling).toBe(true);
  expect(f.control).toHaveBeenLastCalledWith(true);
  expect(snapshot.fittedDisplay).toEqual({ width: 960, height: 710 });
  resize(f.root, 1920, 1420);
  await vi.advanceTimersByTimeAsync(1000);
  expect(vi.mocked(request).mock.calls.filter(([, r]) => r.op === 'viewerDisplay')).toHaveLength(1);
});

const sent = (type: string) =>
  runtime.receive.mock.calls.filter(([message]) => message.type === type).map(([m]) => m);

it('keeps the running video when the host confirms a live display switch', async () => {
  const f = await fixture(undefined, false, { caps: { liveDisplaySwitch: true } });
  const request = vi.spyOn(f.api, 'request');
  present();
  runtime.receive.mockClear();
  await controller.followWindow();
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

it('coalesces dragging and cancels a pending resize when restoring the original display', async () => {
  const f = await fixture();
  const request = vi.spyOn(f.api, 'request');
  const changes = () => request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay');
  present();
  resize(f.root, 1200, 900);
  await vi.advanceTimersByTimeAsync(300);
  expect(changes()).toHaveLength(0);
  await controller.followWindow();
  const resizeWindow = vi.spyOn(f.api, 'resize');
  controller.actualSize();
  expect(resizeWindow).not.toHaveBeenCalled();
  expect(sent('actualSize')).toHaveLength(1);
  expect(changes()).toHaveLength(1);
  resize(f.root, 1210, 920);
  await vi.advanceTimersByTimeAsync(200);
  resize(f.root, 1501, 971);
  await vi.advanceTimersByTimeAsync(249);
  expect(changes()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(changes()).toHaveLength(2);
  expect(snapshot.fittedDisplay).toEqual({ width: 1501, height: 971 });
  expect(f.memory.mock.calls.filter((args) => args.length === 3)).toHaveLength(1);
  expect(snapshot.displayId).toBe('one');
  resize(f.root, 500, 1000);
  await controller.restoreDisplay();
  resize(f.root, 1350, 810);
  await vi.advanceTimersByTimeAsync(500);
  expect(changes()).toHaveLength(2);
  expect(request.mock.calls.some(([, r]) => r.op === 'restoreViewerDisplay')).toBe(true);
  expect(snapshot.fittedDisplay).toBeNull();
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', null);
});

it('pins an exact size until follow is selected again, including a queued drag', async () => {
  const f = await fixture();
  const request = vi.spyOn(f.api, 'request');
  const sizes = () => request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay');
  present();
  await controller.followWindow();
  resize(f.root, 1102, 720);
  const fixed = { width: 1920, height: 1080 };
  await controller.fixedResolution(fixed);
  resize(f.root, 1060, 738);
  await vi.advanceTimersByTimeAsync(500);
  expect(sizes()).toHaveLength(2);
  expect(snapshot.fittedDisplay).toEqual({ ...fixed, fixed: true });
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', { kind: 'fixed', ...fixed });
  await controller.fixedResolution({ width: 900, height: 1600 });
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', { kind: 'fixed', width: 900, height: 1600 });
  await controller.followWindow();
  expect(f.memory).toHaveBeenLastCalledWith(1, 'one', { kind: 'fit', width: 1060, height: 738 });
  resize(f.root, 1111, 763);
  await vi.advanceTimersByTimeAsync(300);
  expect(snapshot.fittedDisplay).toEqual({ width: 1111, height: 763 });
});

it('reconnects at the exact saved size, rejects invalid input and restores the source', async () => {
  const f = await fixture(undefined, false, {
    remembered: { kind: 'fixed', width: 1537, height: 946 },
  });
  const request = vi.spyOn(f.api, 'request');
  present();
  await vi.advanceTimersByTimeAsync(500);
  expect(snapshot.fittedDisplay).toEqual({ fixed: true, width: 1537, height: 946 });
  await expect(controller.fixedResolution({ width: 2561, height: 960 })).rejects.toThrow(
    'DESKTOP_DISPLAY_MODE_MISSING',
  );
  expect(request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay')).toHaveLength(1);
  await controller.restoreDisplay();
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

it('reapplies a remembered fit using this window instead of the previous dimensions', async () => {
  const f = await fixture(undefined, false, {
    remembered: { kind: 'fit', width: 1280, height: 960 },
    root: { clientWidth: 1000, clientHeight: 500 },
  });
  const request = vi.spyOn(f.api, 'request');
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ op: 'viewerDisplay', width: 1000, height: 500 }),
    undefined,
  );
  expect(snapshot.fittedDisplay).toEqual({ width: 1000, height: 500 });
});

it('applies only the final size after an in-flight change and ignores hidden windows', async () => {
  const f = await fixture();
  const pending = deferred<void>();
  const original = f.api.request;
  const request = vi.spyOn(f.api, 'request').mockImplementation(async (generation, r) => {
    if (r.op === 'viewerDisplay') await pending.promise;
    return original(generation, r);
  });
  const changes = () => request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay');
  present();
  const first = controller.followWindow();
  resize(f.root, 980, 800);
  await vi.advanceTimersByTimeAsync(400);
  resize(f.root, 1200, 680);
  expect(changes()).toHaveLength(1);
  pending.resolve();
  await first;
  await vi.advanceTimersByTimeAsync(300);
  expect(changes()).toHaveLength(2);
  expect(snapshot.fittedDisplay).toEqual({ width: 1200, height: 680 });
  controller.setHidden(true);
  resize(f.root, 1350, 810);
  await vi.advanceTimersByTimeAsync(500);
  expect(changes()).toHaveLength(2);
  controller.setHidden(false);
  await vi.advanceTimersByTimeAsync(300);
  expect(snapshot.fittedDisplay).toEqual({ width: 1350, height: 810 });
});

it('leaves the original display untouched for a stale system preset', async () => {
  const f = await fixture(undefined, true, {
    caps: { viewerDisplay: true, viewerDisplayRestore: true },
    remembered: { kind: 'mode', modeId: '4k', width: 3840, height: 2160 },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).not.toHaveBeenCalled();
  expect(snapshot.fittedDisplay).toBeNull();
});

it('never starts window matching without the ability to restore the display', async () => {
  const f = await fixture(undefined, false, {
    caps: { viewerDisplayRestore: false },
    remembered: { kind: 'fit', width: 1200, height: 700 },
  });
  const request = vi.spyOn(f.api, 'request');
  present();
  await controller.followWindow();
  resize(f.root, 1120, 960);
  await vi.advanceTimersByTimeAsync(500);
  expect(request.mock.calls.some(([, r]) => r.op === 'viewerDisplay')).toBe(false);
});

it.each(['resize', 'fixed resolution'])(
  'does not replay a timed-out %s or carry its failure into a new connection',
  async (operation) => {
    const f = await fixture();
    present();
    await controller.followWindow();
    const original = f.api.request;
    const request = vi.spyOn(f.api, 'request').mockImplementation(async (generation, r) => {
      if (r.op === 'viewerDisplay') throw new Error('[PRECONDITION_FAILED] INVOKE_TIMEOUT');
      return original(generation, r);
    });
    if (operation === 'resize') {
      resize(f.root, 1024, 768);
    } else {
      await expect(controller.fixedResolution({ width: 1024, height: 768 })).rejects.toThrow(
        'INVOKE_TIMEOUT',
      );
    }
    await vi.advanceTimersByTimeAsync(300);
    present();
    await vi.advanceTimersByTimeAsync(1000);
    expect(request.mock.calls.filter(([, r]) => r.op === 'start')).toHaveLength(1);
    expect(request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay')).toHaveLength(1);
    expect(snapshot).toMatchObject({ ready: true, fittedDisplay: null, displayChangeFailed: false });
  },
);

it('clears before the close acknowledgement and leaves stop and exit protection to the main process', async () => {
  const pending = deferred<void>();
  const f = await fixture(undefined, false, { api: { close: () => pending.promise } });
  present();
  const request = vi.spyOn(f.api, 'request');
  runtime.receive.mockClear();
  const closing = controller.close();
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  present();
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, closing: true });
  expect(request.mock.calls.some(([, r]) => r.op === 'stop')).toBe(false);
  pending.resolve();
  await closing;
});

it('discards a pending window resize on disconnect and requires an explicit retry after close fails', async () => {
  const pending = deferred<void>();
  const f = await fixture(undefined, false, {
    api: {
      close: async () => {
        await pending.promise;
        throw new Error('DESKTOP_CLOSE_FAILED');
      },
    },
  });
  present();
  await controller.followWindow();
  const request = vi.spyOn(f.api, 'request');
  resize(f.root, 1154, 711);
  const closing = controller.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(request.mock.calls.some(([, r]) => r.op === 'viewerDisplay')).toBe(false);
  pending.resolve();
  await expect(closing).rejects.toThrow('DESKTOP_CLOSE_FAILED');
  await vi.advanceTimersByTimeAsync(3600);
  expect(snapshot).toMatchObject({ error: 'disconnected', ready: false, controlling: false });
  expect(request.mock.calls.some(([, r]) => r.op === 'viewerDisplay' || r.op === 'start')).toBe(false);
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  await controller.followWindow();
  await vi.advanceTimersByTimeAsync(600);
  expect(snapshot.fittedDisplay).toEqual({ width: 1154, height: 711 });
  expect(request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay')).toHaveLength(1);
});

it('keeps the saved resolution after a failed switch and retries on a new connection', async () => {
  const f = await fixture();
  present();
  await controller.fixedResolution({ width: 1440, height: 900 });
  const original = f.api.request;
  const request = vi.spyOn(f.api, 'request').mockImplementation(async (generation, r) => {
    if (r.op === 'viewerDisplay' && r.width === 1920) throw new Error('DESKTOP_DISPLAY_FAILED');
    return original(generation, r);
  });
  await expect(controller.fixedResolution({ width: 1920, height: 1080 })).rejects.toThrow();
  expect(snapshot.displayChangeFailed).toBe(true);
  expect(snapshot.fittedDisplay).toEqual({ width: 1440, height: 900, fixed: true });
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.filter(([, r]) => r.op === 'viewerDisplay')).toHaveLength(2);
  expect(snapshot.displayChangeFailed).toBe(false);
  expect(snapshot.fittedDisplay).toEqual({ width: 1440, height: 900, fixed: true });
});

it('tries a failed remembered mode once per connection even if control changes', async () => {
  const f = await fixture(undefined, true, {
    remembered: { kind: 'mode', modeId: '4k', width: 3840, height: 2160 },
  });
  f.resolution.mockRejectedValueOnce(new Error('DESKTOP_DISPLAY_FAILED'));
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledOnce();
  f.heartbeat.mockResolvedValueOnce({ controlling: false });
  await vi.advanceTimersByTimeAsync(3000);
  expect(f.resolution).toHaveBeenCalledOnce();
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.resolution).toHaveBeenCalledTimes(2);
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

it('checks the current lease when the media channel closes and clears on a confirmed stop', async () => {
  const f = await fixture();
  const closed = { type: 'channelClosed', epoch: 'lease', attemptId: 'video' };
  runtime.post?.({ ...closed, type: 'iceConfig' });
  runtime.post?.({ ...closed, type: 'streaming' });
  runtime.post?.({ ...closed, epoch: 'previous' });
  runtime.post?.({ ...closed, attemptId: 'retired' });
  expect(f.heartbeat).not.toHaveBeenCalled();
  f.heartbeat.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DESKTOP_STOPPED'));
  runtime.receive.mockClear();
  runtime.post?.(closed);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.heartbeat).toHaveBeenCalledOnce();
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(snapshot).toMatchObject({ status: 'stopped', ready: false, controlling: false });
});

it('keeps video and control when only the data channel closes and the host is still active', async () => {
  const f = await fixture();
  const channel = { epoch: 'lease', attemptId: 'video' };
  runtime.post?.({ ...channel, type: 'iceConfig' });
  runtime.post?.({ ...channel, type: 'streaming' });
  runtime.receive.mockClear();
  runtime.post?.({ ...channel, type: 'channelClosed' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.heartbeat).toHaveBeenCalledOnce();
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true });
});

it('returns only the pending heartbeat to signaling when its media channel closes', async () => {
  const f = await channelFixture({ channelRequests: true, signalingContinuity: true });
  const channel = { epoch: 'lease', attemptId: 'video' };
  runtime.post?.({ ...channel, type: 'iceConfig' });
  runtime.post?.({ ...channel, type: 'streaming' });
  f.ask(control, 'action');
  f.ask({ op: 'heartbeat', lease: 'lease' }, 'beat');
  runtime.post?.({ ...channel, type: 'channelClosed' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenCalledExactlyOnceWith(1, 'beat', { kind: 'relay' });
  expect(f.heartbeat).not.toHaveBeenCalled();
  runtime.post?.({ ...channel, type: 'channelReply', id: 'action', ok: true, result: { controlling: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenLastCalledWith(1, 'action', { kind: 'result', value: { controlling: true } });
});

it('clears on a matching channel stop before the main process receives the reply', async () => {
  const f = await channelFixture();
  present();
  f.ask(control);
  const stopped = { type: 'channelReply', id: 'id-1', ok: false, error: 'DESKTOP_STOPPED' };
  runtime.post?.({ ...stopped, epoch: 'previous' });
  runtime.post?.({ ...stopped, epoch: 'lease', id: 'unknown' });
  expect(snapshot.controlling).toBe(true);
  runtime.receive.mockClear();
  runtime.post?.({ ...stopped, epoch: 'lease' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(snapshot.status).toBe('stopped');
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channelReply).toHaveBeenCalledWith(1, 'id-1', { kind: 'error', code: 'DESKTOP_STOPPED' });
});

it('clears on a clipboard stop and ignores an old safety response on a new lease', async () => {
  const safety = deferred<void>();
  const current = deferred<void>();
  let response = safety.promise;
  const stopped = new Error('[PRECONDITION_FAILED] DESKTOP_STOPPED');
  const f = await fixture(undefined, false, {
    api: { safety: async () => { await response; throw stopped; } },
  });
  present();
  const refresh = controller.refreshSafety();
  f.clipboard.mockRejectedValueOnce(stopped);
  await expect(controller.clipboard('copy')).rejects.toThrow(/^DESKTOP_STOPPED$/);
  expect(snapshot.status).toBe('stopped');
  response = current.promise;
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  present();
  safety.resolve();
  await refresh;
  expect(snapshot.controlling).toBe(true);
  current.resolve();
  await controller.refreshSafety();
  expect(snapshot.status).toBe('stopped');
  expect(snapshot.controlling).toBe(false);
});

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
  await controller.followWindow();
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

it('releases paste gate immediately without calling clipboardSync on legacy hosts lacking clipboardSync capability', async () => {
  const clipboardSync = vi.fn(async () => idle);
  await fixture(undefined, false, { api: { clipboardSync } });
  present();
  await vi.advanceTimersByTimeAsync(0);
  const before = gateReleases();
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(300);
  expect(gateReleases()).toBe(before + 1);
  expect(clipboardSync).not.toHaveBeenCalled();
});

it('starts the copy sync timer only after an active paste gate releases', async () => {
  const paste = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn((_generation: number, intent?: string) =>
    intent === 'paste' ? paste.promise : Promise.resolve(idle),
  );
  await syncOn(clipboardSync);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(500);
  expect(clipboardSync).toHaveBeenCalledTimes(1);
  expect(clipboardSync).toHaveBeenCalledWith(1, 'paste');
  paste.resolve(idle);
  await vi.advanceTimersByTimeAsync(199);
  expect(clipboardSync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(clipboardSync).toHaveBeenCalledTimes(2);
  expect(clipboardSync).toHaveBeenLastCalledWith(1, 'copy');
});

it('waits for the newest paste gate before starting copy sync when another paste supersedes an earlier gate', async () => {
  const paste = deferred<RemoteViewerSafety>();
  const clipboardSync = vi.fn((_generation: number, intent?: string) =>
    intent === 'paste' ? paste.promise : Promise.resolve(idle),
  );
  await syncOn(clipboardSync);
  const before = gateReleases();
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  runtime.post?.({ type: 'clipboardIntent', action: 'copy', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(500);
  runtime.post?.({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  await vi.advanceTimersByTimeAsync(700);
  expect(gateReleases()).toBe(before);
  expect(clipboardSync).toHaveBeenCalledTimes(1);
  expect(clipboardSync).toHaveBeenCalledWith(1, 'paste');
  await vi.advanceTimersByTimeAsync(300);
  expect(gateReleases()).toBe(before + 1);
  await vi.advanceTimersByTimeAsync(199);
  expect(clipboardSync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(clipboardSync).toHaveBeenCalledTimes(2);
  expect(clipboardSync).toHaveBeenLastCalledWith(1, 'copy');
});

it('uses native switchInputSource when supported, falls back by host platform otherwise, and restores focus', async () => {
  const { switchInputSource } = await fixture(undefined, false, {
    caps: { switchInputSource: true, extendedKeys: true },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'init', extendedKeys: true, localIme: false }),
  );
  runtime.receive.mockClear();
  await expect(controller.switchInputSource()).resolves.toBe(true);
  expect(switchInputSource).toHaveBeenCalledOnce();
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'focusInput' });
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'events' }));

  controller.dispose();
  const fallback = await fixture(undefined, false, {
    caps: { switchInputSource: false, platform: 'darwin' },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  runtime.receive.mockClear();
  await expect(controller.switchInputSource()).resolves.toBe(true);
  expect(fallback.switchInputSource).not.toHaveBeenCalled();
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'events',
    events: [
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'Space', down: true },
      { kind: 'key', code: 'Space', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ],
  });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'focusInput' });

  controller.dispose();
  const winFallback = await fixture(undefined, false, {
    caps: { switchInputSource: false, platform: 'win32' },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  runtime.receive.mockClear();
  await expect(controller.switchInputSource()).resolves.toBe(true);
  expect(winFallback.switchInputSource).not.toHaveBeenCalled();
  expect(runtime.receive).toHaveBeenCalledWith({
    type: 'events',
    events: [
      { kind: 'key', code: 'MetaLeft', down: true },
      { kind: 'key', code: 'Space', down: true },
      { kind: 'key', code: 'Space', down: false },
      { kind: 'key', code: 'MetaLeft', down: false },
    ],
  });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'focusInput' });
});

it('syncs localIme preference to runtime, publishes composition updates, and clears composition when returning to remote IME', async () => {
  let savedLocalIme = false;
  await fixture(undefined, false, {
    api: {
      preferences: async (_generation, patch) => {
        if (typeof patch?.localIme === 'boolean') savedLocalIme = patch.localIme;
        return {
          audio: true,
          idleTimeoutMinutes: 5,
          privacyScreen: false,
          hostMute: false,
          clipboardSync: false,
          lockOnExit: false,
          connectionRoute: 'auto',
          localIme: savedLocalIme,
          smartKeyMapping: true,
          captureSystemShortcuts: true,
        };
      },
    },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  await controller.preference({ localIme: true });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'inputMode', localIme: true });
  await expect(controller.switchInputSource()).resolves.toBe(false);
  runtime.post?.({ type: 'composition', active: true, text: 'ni hao', epoch: 'lease' });
  expect(snapshot.composition).toEqual({ active: true, text: 'ni hao' });
  await controller.preference({ localIme: false });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'inputMode', localIme: false });
  expect(snapshot.composition).toBeNull();
});

it('applies synchronized preferences pushed via active scope updates without re-saving', async () => {
  let emitActive!: Parameters<RemoteDesktopViewerApi['onActive']>[0];
  const safety = vi.fn(async () => idle);
  const preferences = vi.fn(async () => ({ ...DEFAULT_VIEWER_PREFERENCES }));
  await fixture(undefined, false, {
    caps: { ...multiDisplayCaps, systemAudio: true, hostMute: true },
    api: {
      onActive: (callback) => {
        emitActive = callback;
        return () => {};
      },
      safety,
      preferences,
    },
  });
  present();
  await vi.advanceTimersByTimeAsync(0);
  safety.mockClear();
  preferences.mockClear();
  runtime.receive.mockClear();

  const updated = {
    ...DEFAULT_VIEWER_PREFERENCES,
    hostMute: true,
    audio: false,
    clipboardSync: false,
    connectionRoute: 'relay' as const,
  };
  emitActive({
    generation: 1,
    active: true,
    target: { deviceId: 'host', name: 'Computer' },
    hasSiblingWindows: true,
    preferences: updated,
  });
  await vi.advanceTimersByTimeAsync(0);

  expect(snapshot.preferences).toEqual(updated);
  expect(snapshot.settings.audio).toBe(false);
  expect(preferences).not.toHaveBeenCalled();
  expect(safety).toHaveBeenCalledTimes(1);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'fileClipboard', enabled: false });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'videoSettings', audio: false });
});

it('reconnects instead of sending switchDisplay when switching or detaching displays on a Windows protected multiDisplay session', async () => {
  const winMultiCaps = {
    version: 1 as const,
    enabled: true,
    platform: 'win32' as const,
    canControl: true,
    autoControl: true,
    automaticReconnect: true,
    privacyScreen: true,
    privacyScreenOnStart: true,
    multiDisplay: true as const,
    displays: multiDisplayCaps.displays,
  };
  const requests: RemoteDesktopRequest[] = [];
  const openDisplay = vi.fn(async () => {});
  let leaseSeq = 0;
  let holdStop: ReturnType<typeof deferred<{ ok: true }>> | null = null;
  await fixture(undefined, false, {
    caps: winMultiCaps,
    api: {
      openDisplay,
      preferences: async () => ({ ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: true }),
      request: async (_generation, req) => {
        requests.push(req);
        if (req.op === 'capabilities') return winMultiCaps;
        if (req.op === 'start') {
          const display =
            winMultiCaps.displays.find((item) => item.id === req.displayId) ??
            winMultiCaps.displays[0];
          return {
            lease: `lease-${++leaseSeq}`,
            display,
            controlling: req.control === true,
            privacyActive: req.privacyScreenOnStart === true ? true : undefined,
          };
        }
        if (req.op === 'switchDisplay') {
          throw new Error('[PRECONDITION_FAILED] DESKTOP_PRIVACY_UNAVAILABLE');
        }
        if (req.op === 'stop') {
          if (holdStop) return holdStop.promise;
          return { ok: true };
        }
        if (req.op === 'heartbeat') return { controlling: true };
        return {};
      },
    },
  });
  runtime.post?.({ type: 'streaming', epoch: 'lease-1' });
  expect(snapshot).toMatchObject({
    displayId: 'one',
    controlling: true,
    status: 'live',
    error: null,
  });

  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-2' });
  expect(requests.some((req) => req.op === 'switchDisplay')).toBe(false);
  expect(snapshot).toMatchObject({
    displayId: 'two',
    controlling: true,
    status: 'live',
    error: null,
  });
  expect(
    requests.filter((req) => req.op === 'start').map((req) => ({
      displayId: req.displayId,
      privacyScreenOnStart: req.privacyScreenOnStart,
    })),
  ).toEqual([
    { displayId: 'one', privacyScreenOnStart: true },
    { displayId: 'two', privacyScreenOnStart: true },
  ]);

  holdStop = deferred<{ ok: true }>();
  const detaching = controller.detachDisplay('two', 'one', { screenX: 400, screenY: 180 });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.some((req) => req.op === 'switchDisplay')).toBe(false);
  expect(openDisplay).not.toHaveBeenCalled();

  holdStop.resolve({ ok: true });
  holdStop = null;
  await detaching;
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-3' });

  expect(requests.some((req) => req.op === 'switchDisplay')).toBe(false);
  expect(openDisplay).toHaveBeenCalledExactlyOnceWith(1, 'two', { screenX: 400, screenY: 180 });
  expect(snapshot).toMatchObject({
    displayId: 'one',
    controlling: true,
    status: 'live',
    error: null,
  });
});
