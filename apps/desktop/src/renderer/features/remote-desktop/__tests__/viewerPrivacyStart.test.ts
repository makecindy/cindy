import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopRequest } from '@cindy/device-link';
import { RemoteViewerConnection } from '../../../../main/remote-desktop-viewer/connection';
import { DEFAULT_VIEWER_PREFERENCES, type RemoteViewerState } from '../../../../shared/remoteDesktopViewer';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: vi.fn(),
  receive: vi.fn(),
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return { receive: runtime.receive, dispose: vi.fn() };
  },
}));

let viewer: DesktopViewerController;
let state: ViewerSnapshot;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  viewer.dispose();
  vi.useRealTimers();
});
const flush = () => vi.advanceTimersByTimeAsync(0);
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function setup(options: {
  protected?: boolean;
  platform?: string;
  multiDisplay?: boolean;
  stop?: () => Promise<void>;
  read?: () => Promise<void>;
  save?: () => Promise<void>;
  start?: () => Promise<void>;
  capable?: boolean;
  reply?: Record<string, unknown>;
  heartbeat?: () => boolean;
} = {}) {
  const requests: RemoteDesktopRequest[] = [];
  const openDisplay = vi.fn(async () => {});
  const displays = ['1', '2'].map((id) => ({ id, name: id, width: 1280, height: 720 }));
  const caps = {
    version: 1, platform: options.platform ?? 'win32', enabled: true, canControl: true, autoControl: true,
    automaticReconnect: true, connectionTakeover: true, privacyScreen: true,
    privacyScreenOnStart: options.capable ?? true,
    ...(options.multiDisplay ? { multiDisplay: true } : {}),
    displays,
  };
  let preferences = { ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: options.protected ?? true };
  let serial = 0;
  let active!: (scope: RemoteViewerState) => void;
  const connection = new RemoteViewerConnection({
    owner: () => 'test',
    readClipboard: () => { throw Error('unexpected clipboard'); },
    writeClipboard: () => { throw Error('unexpected clipboard'); },
    preferences: () => preferences,
    savePreferences: async (_, patch) => {
      await options.save?.();
      return preferences = { ...preferences, ...patch };
    },
    request: async (_, request, check) => {
      check();
      requests.push(request);
      if (request.op === 'capabilities') return { ...caps };
      if (request.op === 'start') {
        const lease = 'lease-' + ++serial;
        if (request.privacyScreenOnStart) await options.start?.();
        return {
          lease, controlling: true, display: displays.find((d) => d.id === request.displayId),
          ...(request.privacyScreenOnStart ? { privacyActive: true, ...options.reply } : {}),
        };
      }
      if (request.op === 'stop') await options.stop?.();
      if (request.op === 'heartbeat') return { controlling: options.heartbeat?.() ?? true };
      if (request.op === 'frame') return { jpeg: 'QUJD' };
      if (request.op === 'privacyScreen') return { enabled: request.enabled };
      return { controlling: true };
    },
  });
  connection.bind({ deviceId: 'test', name: 'Test' });
  connection.setActive(true);
  viewer = new DesktopViewerController({
    state: async () => connection.snapshot(),
    onActive: (fn) => { active = fn; return () => {}; },
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    preferences: async (generation, patch) => {
      if (!patch) await options.read?.();
      return connection.preferences(generation, patch);
    },
    safety: (generation, retry) => connection.safety(generation, retry),
    request: async (generation, request, attempt) => {
      const result = await connection.request(generation, request, attempt);
      if (!result.ok) throw Error('[PRECONDITION_FAILED] ' + result.code);
      return result.result;
    },
    ice: async () => ({ kind: 'stun' }),
    clipboard: vi.fn(), close: vi.fn(), fullscreen: vi.fn(), resize: vi.fn(),
    openDisplay,
    rendererReady: vi.fn(), presentationReady: vi.fn(), inputFocus: vi.fn(),
  }, {} as HTMLElement, (snapshot) => { state = snapshot; });
  await flush();
  return {
    connection, caps, requests, openDisplay,
    ops: () => requests.map((r) => r.op),
    activate(enabled: boolean) {
      connection.setActive(enabled);
      active(connection.snapshot());
    },
  };
}

it('holds media and input through slow preferences and Windows privacy confirmation', async () => {
  const read = gate();
  const start = gate();
  const f = await setup({ read: () => read.wait, start: () => start.wait });
  await vi.advanceTimersByTimeAsync(4000);
  expect(f.ops()).not.toContain('start');
  read.release();
  await flush();
  expect(state.status).toBe('privacyStarting');
  const epoch = 'lease-1';
  runtime.post({ type: 'streaming', epoch });
  runtime.post({ type: 'input', epoch, sequence: 1, events: [{ kind: 'move', x: 0, y: 0 }] });
  await vi.advanceTimersByTimeAsync(4000);
  const generation = f.connection.generation;
  expect(() => f.connection.beginMedia(generation, 'attempt')).toThrow('DESKTOP_VIDEO_STOPPED');
  for (const message of [
    { op: 'frame', lease: epoch },
    { op: 'offer', lease: epoch, sdp: 'synthetic' },
    { op: 'input', lease: epoch, sequence: 1, events: [{ kind: 'move', x: 0, y: 0 }] },
  ]) expect((await f.connection.request(generation, message)).ok).toBe(false);
  expect(f.ops()).toEqual(['capabilities', 'start']);
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'init' }));
  start.release();
  await vi.advanceTimersByTimeAsync(400);
  expect(f.ops()).toContain('frame');
  runtime.post({ type: 'framePresented', epoch, displayRevision: 0 });
  await viewer.refreshSafety(true);
  expect(state).toMatchObject({ ready: true, controlling: true, safety: { privacyActive: true } });
  expect(f.ops()).not.toContain('privacyScreen');
  expect(f.ops()).not.toContain('input');
  runtime.post({ type: 'input', epoch, sequence: 2, events: [{ kind: 'move', x: 0.5, y: 0.5 }] });
  await flush();
  expect(f.ops().filter((op) => op === 'input')).toHaveLength(1);
});

it.each([true, false])('clears protected media on the current channel close before the next heartbeat (streaming=%s)', async (streaming) => {
  const f = await setup();
  expect(runtime.receive).toHaveBeenCalledWith(expect.objectContaining({
    type: 'init', epoch: 'lease-1', privacyActive: true,
  }));
  const channel = { epoch: 'lease-1', attemptId: 'video', type: 'channelClosed' };
  runtime.post({ ...channel, type: 'iceConfig' });
  if (streaming) runtime.post({ ...channel, type: 'streaming' });
  runtime.receive.mockClear();
  runtime.post({ ...channel, epoch: 'retired' });
  runtime.post({ ...channel, attemptId: 'retired' });
  expect(f.ops()).not.toContain('stop');
  runtime.post(channel);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(state).toMatchObject({ status: 'stopped', ready: false, controlling: false });
  runtime.post(channel);
  runtime.post({ ...channel, type: 'streaming' });
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.ops().filter((op) => op === 'start')).toHaveLength(1);
  expect(f.ops().filter((op) => op === 'stop')).toHaveLength(1);
  expect(f.ops()).not.toContain('heartbeat');
  expect(state.ready).toBe(false);
});

it('does not downgrade on an old host and permits an explicit ordinary connection', async () => {
  const f = await setup({ capable: false });
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.ops()).toEqual(['capabilities']);
  expect(state).toMatchObject({ error: 'privacyStartFailed', privacyStartUnsupported: true });
  await viewer.preference({ privacyScreen: false });
  await flush();
  expect(f.ops()).toEqual(['capabilities', 'capabilities', 'start']);
  expect(f.requests.at(-1)).not.toHaveProperty('privacyScreenOnStart');
  expect(state.privacyStartUnsupported).toBe(false);
});

it('ignores an unsupported privacy toggle without saving or stopping the ordinary session', async () => {
  const save = vi.fn(async () => {});
  const f = await setup({ protected: false, capable: false, save });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  const count = runtime.receive.mock.calls.length;
  await viewer.preference({ privacyScreen: true });
  await flush();
  expect(save).not.toHaveBeenCalled();
  expect(f.ops()).toEqual(['capabilities', 'start']);
  expect(runtime.receive.mock.calls.slice(count)).not.toContainEqual(expect.objectContaining({ type: 'stop' }));
  expect(state).toMatchObject({ status: 'live', controlling: true, preferences: { privacyScreen: false } });
});

it('refuses to reconnect unprotected when the host loses support after the toggle', async () => {
  const f = await setup({ protected: false });
  f.caps.privacyScreenOnStart = false;
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  runtime.post({ type: 'framePresented', epoch: 'lease-1', displayRevision: 0 });
  await viewer.preference({ privacyScreen: true });
  await flush();
  expect(state).toMatchObject({
    status: 'stopped',
    error: 'privacyStartFailed',
    privacyStartUnsupported: true,
  });
  expect(f.ops().filter((op) => op === 'start')).toHaveLength(1);
});

it('keeps strict failure wording when saving privacy disable fails after an unsupported start', async () => {
  const save = vi.fn(async () => {
    throw new Error('save failed');
  });
  const f = await setup({ capable: false, save });
  expect(state).toMatchObject({
    status: 'disconnected',
    error: 'privacyStartFailed',
    privacyStartUnsupported: true,
  });
  await viewer.preference({ privacyScreen: false });
  await flush();
  expect(state).toMatchObject({
    status: 'disconnected',
    error: 'privacyStartFailed',
    privacyStartUnsupported: false,
  });
  expect(f.ops()).toEqual(['capabilities']);
});

it.each([
  { privacyActive: 'true' },
  { privacyActive: false },
  { privacyActive: undefined },
  { controlling: false },
  { screen: {} },
  { window: {} },
])('stops an invalid protected lease %j', async (reply) => {
  const f = await setup({ reply });
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.ops()).toEqual(['capabilities', 'start', 'stop']);
  expect(state).toMatchObject({
    ready: false,
    controlling: false,
    error: 'privacyStartFailed',
    privacyStartUnsupported: false,
  });
});

it('rechecks protection on switch and resume, including loss of host capability', async () => {
  const f = await setup();
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  viewer.selectDisplay('2');
  await flush();
  expect(f.requests.filter((r) => r.op === 'start').map((r) => r.privacyScreenOnStart)).toEqual([true, true]);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  f.activate(false);
  f.caps.privacyScreenOnStart = false;
  f.activate(true);
  await vi.advanceTimersByTimeAsync(6000);
  expect(state).toMatchObject({ error: 'privacyStartFailed', privacyStartUnsupported: false });
  expect(f.requests.filter((r) => r.op === 'start')).toHaveLength(2);
});

it('clears an ordinary connection before saving an upgrade and rejects a late frame', async () => {
  const save = gate();
  const stop = gate();
  const f = await setup({ protected: false, save: () => save.wait, stop: () => stop.wait });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  runtime.receive.mockClear();
  const saving = viewer.preference({ privacyScreen: true });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  await vi.advanceTimersByTimeAsync(4000);
  expect(state.ready).toBe(false);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(f.ops()).toEqual(['capabilities', 'start', 'stop']);
  const generation = f.connection.generation;
  expect((await f.connection.request(generation, { op: 'frame', lease: 'lease-1' })).ok).toBe(false);
  expect(() => f.connection.beginMedia(generation, 'attempt')).toThrow('DESKTOP_VIDEO_STOPPED');
  stop.release();
  save.release();
  await saving;
  await flush();
  expect(f.requests.at(-1)).toMatchObject({ op: 'start', privacyScreenOnStart: true });
});

it('stops a late privacy confirmation after timeout without requesting lock or reconnect', async () => {
  const start = gate();
  const f = await setup({ start: () => start.wait });
  await vi.advanceTimersByTimeAsync(61000);
  expect(state).toMatchObject({ error: 'privacyStartTimeout', ready: false });
  start.release();
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.ops()).toEqual(['capabilities', 'start', 'stop']);
  expect(f.requests.at(-1)).toEqual({ op: 'stop', lease: 'lease-1' });
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'init' }));
});

it('blocks on preference read failure instead of quietly starting without protection', async () => {
  const f = await setup({
    protected: false,
    capable: false,
    read: async () => {
      throw new Error('read failed');
    },
  });
  await vi.advanceTimersByTimeAsync(9000);
  expect(state).toMatchObject({ error: 'privacyStartFailed', privacyStartUnsupported: false });
  expect(f.ops()).toEqual(['capabilities']);
});

it.each([
  ['DESKTOP_PRIVACY_TIMEOUT', 'privacyStartTimeout'],
  ['DESKTOP_PRIVACY_UNAVAILABLE', 'privacyStartFailed'],
])('terminates on %s without fallback or retries', async (code, error) => {
  const f = await setup({ start: async () => { throw new Error(code); } });
  await vi.advanceTimersByTimeAsync(15000);
  expect(state).toMatchObject({ error, privacyStartUnsupported: false, ready: false, controlling: false });
  expect(f.ops()).toEqual(['capabilities', 'start']);
});

it('never retries an unsuccessful privacy upgrade as an ordinary session', async () => {
  const save = vi.fn(async () => {}).mockRejectedValueOnce(new Error('write failed'));
  const f = await setup({ protected: false, save });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  await viewer.preference({ privacyScreen: true });
  expect(state).toMatchObject({ error: 'privacyStartFailed', privacyStartUnsupported: false });
  viewer.retry();
  await vi.advanceTimersByTimeAsync(7000);
  expect(state).toMatchObject({ error: 'privacyStartFailed', privacyStartUnsupported: false });
  expect(f.ops().filter((op) => op === 'start')).toHaveLength(1);
  await viewer.preference({ privacyScreen: false });
  await flush();
  expect(f.ops().filter((op) => op === 'start')).toHaveLength(2);
});

it('keeps the existing Mac safety path without requesting the Windows handshake', async () => {
  const f = await setup({ platform: 'darwin', capable: false });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  await viewer.refreshSafety();
  expect(f.requests.find((r) => r.op === 'start')).not.toHaveProperty('privacyScreenOnStart');
  expect(f.requests).toContainEqual(expect.objectContaining({ op: 'privacyScreen', enabled: true }));
});

it('requires explicit takeover and keeps privacy required on takeover and resume', async () => {
  const start = vi.fn(async () => {}).mockRejectedValueOnce(new Error('DESKTOP_BUSY'));
  const f = await setup({ start });
  expect(state.error).toBe('connectionBusy');
  viewer.retry();
  await flush();
  expect(f.requests.at(-1)).toMatchObject({ op: 'start', takeover: true, privacyScreenOnStart: true });
  f.activate(false);
  f.activate(true);
  await flush();
  expect(f.requests.at(-1)).toMatchObject({ op: 'start', resume: true, privacyScreenOnStart: true });
});

it('does not publish a late covered lease to a replacement scope', async () => {
  const start = gate();
  const f = await setup({ start: () => start.wait });
  f.activate(false);
  f.connection.bind({ deviceId: 'next', name: 'Next' });
  f.caps.privacyScreenOnStart = false;
  f.activate(true);
  start.release();
  await vi.advanceTimersByTimeAsync(6000);
  expect(state).toMatchObject({ ready: false, target: { deviceId: 'next' }, error: 'privacyStartFailed' });
  expect(f.ops().filter((op) => op === 'stop')).toHaveLength(1);
  expect(f.ops()).not.toContain('frame');
});

it('stops when the host reports loss of coverage instead of reconnecting', async () => {
  const f = await setup({ heartbeat: () => { throw Error('DESKTOP_PRIVACY_UNAVAILABLE'); } });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  await vi.advanceTimersByTimeAsync(15000);
  expect(state).toMatchObject({
    ready: false,
    controlling: false,
    error: 'privacyStartFailed',
    privacyStartUnsupported: false,
  });
  expect(f.ops()).toEqual(['capabilities', 'start', 'heartbeat', 'stop']);
});

it('clears the picture and stops sending after protected control is lost', async () => {
  const f = await setup({ heartbeat: () => false });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  runtime.receive.mockClear();
  await vi.advanceTimersByTimeAsync(6100);
  expect(state).toMatchObject({ ready: false, controlling: false, status: 'stopped' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(f.ops().at(-1)).toBe('stop');
});

it('clears protected video on sustained heartbeat loss and requires protection again before input', async () => {
  let silent = true;
  const f = await setup({ heartbeat: () => {
    if (silent) throw Error('INVOKE_TIMEOUT');
    return true;
  } });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  await vi.advanceTimersByTimeAsync(15000);
  expect(state).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  await vi.advanceTimersByTimeAsync(3000);
  expect(f.requests.at(-1)).toMatchObject({ op: 'start', resume: true, privacyScreenOnStart: true });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  expect(state.controlling).toBe(false);
  runtime.post({ type: 'streaming', epoch: 'lease-2' });
  expect(state).toMatchObject({ controlling: true, safety: { privacyActive: true } });
  silent = false;
  await vi.advanceTimersByTimeAsync(3000);
  silent = true;
  await vi.advanceTimersByTimeAsync(15000);
  expect(state).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
});

it('preserves a protected start on transport recovery without retaining a stale frame', async () => {
  const f = await setup({ heartbeat: () => { throw Error('DESKTOP_UNAVAILABLE'); } });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  runtime.receive.mockClear();
  await vi.advanceTimersByTimeAsync(6000);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(f.requests.at(-1)).toMatchObject({ op: 'start', resume: true, privacyScreenOnStart: true });
});

it('reconnects protected Windows multiDisplay leases on display switch and detach instead of calling switchDisplay', async () => {
  let stopGate: ReturnType<typeof gate> | null = null;
  const f = await setup({
    multiDisplay: true,
    stop: async () => {
      if (stopGate) await stopGate.wait;
    },
  });
  runtime.post({ type: 'streaming', epoch: 'lease-1' });
  runtime.receive.mockClear();

  viewer.selectDisplay('2');
  await flush();
  expect(f.ops()).not.toContain('switchDisplay');
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(f.requests.filter((r) => r.op === 'start').map((r) => ({
    displayId: r.displayId,
    privacyScreenOnStart: r.privacyScreenOnStart,
  }))).toEqual([
    { displayId: '1', privacyScreenOnStart: true },
    { displayId: '2', privacyScreenOnStart: true },
  ]);

  runtime.post({ type: 'streaming', epoch: 'lease-2' });
  runtime.receive.mockClear();
  stopGate = gate();
  const detaching = viewer.detachDisplay('2', '1');
  await flush();
  expect(f.ops()).not.toContain('switchDisplay');
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(f.openDisplay).not.toHaveBeenCalled();

  stopGate.release();
  await detaching;
  await flush();
  expect(f.openDisplay).toHaveBeenCalledWith(f.connection.generation, '2', undefined);
  expect(f.requests.filter((r) => r.op === 'start').at(-1)).toMatchObject({
    displayId: '1',
    privacyScreenOnStart: true,
  });
});
