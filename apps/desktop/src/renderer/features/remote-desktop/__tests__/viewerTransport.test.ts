import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopViewerApi } from '../../../../shared/remoteDesktopViewer';
import { RemoteViewerConnection } from '../../../../main/remote-desktop-viewer/connection';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
  receive: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: runtime.logDebug,
    info: runtime.logInfo,
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return { receive: runtime.receive, dispose: vi.fn() };
  },
}));

let api: RemoteDesktopViewerApi;
let controller: DesktopViewerController;
let snapshot: ViewerSnapshot;
beforeEach(async () => {
  vi.useFakeTimers();
  runtime.receive.mockClear();
  runtime.logInfo.mockClear();
  runtime.logDebug.mockClear();
  api = {
    state: async () => ({
      generation: 1,
      active: true,
      target: { deviceId: 'host', name: 'Computer' },
    }),
    onActive: () => () => {},
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    ice: async () => ({ kind: 'stun' }),
    clipboard: async () => {},
    close: async () => {},
    fullscreen: async () => {},
    resize: async () => {},
    rendererReady: async () => {},
    presentationReady: async () => {},
    inputFocus: async () => {},
    request: async (_generation, request) => {
      if (request.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: true,
          displays: [{ id: 'one', width: 1280, height: 720 }],
        };
      if (request.op === 'start')
        return {
          lease: 'lease',
          controlling: false,
          display: { id: 'one', width: 1280, height: 720 },
        };
      if (request.op === 'control' || request.op === 'heartbeat') return { controlling: true };
      return {};
    },
  } satisfies RemoteDesktopViewerApi;
  controller = new DesktopViewerController(api, {} as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
});
afterEach(() => {
  controller.dispose();
  vi.useRealTimers();
});
const receive = (message: Record<string, unknown>) =>
  runtime.post?.({ epoch: 'lease', ...message });

it('clears a stopped lease immediately and ignores a pending screenshot and later media events', async () => {
  receive({ type: 'framePresented' });
  let finish!: (value: unknown) => void;
  const frame = new Promise((resolve) => { finish = resolve; });
  const original = api.request;
  vi.spyOn(api, 'request').mockImplementation((generation, request, attempt) => {
    if (request.op === 'frame') return frame;
    if (request.op === 'heartbeat') return Promise.reject(new Error('DESKTOP_STOPPED'));
    return original(generation, request, attempt);
  });
  runtime.receive.mockClear();
  await vi.advanceTimersByTimeAsync(3000);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'disconnected', controlling: false });
  finish({ jpeg: 'bGF0ZQ==' });
  receive({ type: 'streaming' });
  receive({ type: 'framePresented' });
  await vi.advanceTimersByTimeAsync(6000);
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'frame' }));
  expect(snapshot).toMatchObject({ ready: false, controlling: false, status: 'stopped' });
});

it('blocks inputs across media recovery, including fallback before the next presentation', async () => {
  const request = vi.spyOn(api, 'request');
  receive({ type: 'streaming' });
  expect(snapshot.controlling).toBe(true);
  receive({ type: 'reconnecting' });
  expect(runtime.receive).toHaveBeenCalledWith(expect.objectContaining({ type: 'control', enabled: false }));
  await vi.advanceTimersByTimeAsync(3000);
  receive({ type: 'input', sequence: 2, events: [{ kind: 'move', x: 0.2, y: 0.7 }] });
  receive({ type: 'fallback', reason: 'disconnected' });
  expect(snapshot).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
  receive({ type: 'input', sequence: 3, events: [{ kind: 'move', x: 0.2, y: 0.7 }] });
  expect(request.mock.calls.some(([, r]) => r.op === 'input')).toBe(false);
  receive({ type: 'framePresented' });
  expect(snapshot).toMatchObject({ controlling: true, ready: true });
});

it.each(['reconnecting', 'fallback'])('releases held input on %s without waiting for a relay acknowledgement', async (type) => {
  const request = vi.spyOn(api, 'request');
  receive({ type: 'streaming' });
  let acknowledge!: () => void;
  request.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
  receive({ type: 'input', sequence: 1, events: [{ kind: 'key', code: 'ArrowLeft', down: true }] });
  expect(request).toHaveBeenCalledOnce();
  runtime.receive.mockClear();
  receive({ type, reason: 'disconnected' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'control', enabled: false, release: true });
  receive({ type: 'input', sequence: 3, events: [{ kind: 'release' }] });
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
    op: 'input', sequence: 3, events: [{ kind: 'release' }],
  });
  acknowledge();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
});

function holdRecoveryRelease() {
  let finish!: () => void;
  let reject!: (error: Error) => void;
  const release = new Promise<void>((resolve, fail) => {
    finish = resolve;
    reject = fail;
  });
  const original = api.request;
  const request = vi.spyOn(api, 'request').mockImplementation((generation, message, attempt) =>
    message.op === 'input' && message.sequence === 5 ? release : original(generation, message, attempt),
  );
  receive({ type: 'streaming' });
  receive({ type: 'input', sequence: 3, events: [{ kind: 'release' }] });
  receive({ type: 'reconnecting' });
  receive({ type: 'input', sequence: 5, events: [{ kind: 'release' }], recoveryRelease: true });
  expect(request.mock.calls.at(-1)?.[1]).toEqual({
    op: 'input', lease: 'lease', sequence: 5, events: [{ kind: 'release' }],
  });
  return { finish, reject, request };
}

it.each(['streaming', 'framePresented'])('waits for the recovery release even after %s', async (type) => {
  const { finish, request } = holdRecoveryRelease();
  if (type === 'framePresented') receive({ type: 'fallback', reason: 'disconnected' });
  runtime.receive.mockClear();
  receive({ type });
  await vi.advanceTimersByTimeAsync(3000);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'ack', epoch: 'lease', sequence: 3 });
  expect(runtime.receive).not.toHaveBeenCalledWith({ type: 'control', enabled: true });
  expect(snapshot).toMatchObject({ ready: false, controlling: false, status: 'reconnecting' });
  receive({ type: 'input', sequence: 6, events: [{ kind: 'key', code: 'ArrowDown', down: true }] });
  expect(request.mock.calls.filter(([, r]) => r.op === 'input')).toHaveLength(2);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'ack', epoch: 'lease', sequence: 5 });
  expect(snapshot).toMatchObject({ ready: true, controlling: true });
  receive({ type: 'input', sequence: 7, events: [{ kind: 'move', x: 0.3, y: 0.5 }] });
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({ op: 'input', sequence: 7 });
});

it('waits for a new presentation if media is lost again during the release', async () => {
  const { finish } = holdRecoveryRelease();
  receive({ type: 'streaming' });
  receive({ type: 'reconnecting' });
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false });
  receive({ type: 'streaming' });
  expect(snapshot).toMatchObject({ ready: true, controlling: true });
});

it('does not mistake a release timeout for permission to resume input', async () => {
  const { reject } = holdRecoveryRelease();
  receive({ type: 'streaming' });
  reject(new Error('[PRECONDITION_FAILED] INVOKE_TIMEOUT'));
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, status: 'stopped', error: 'controlUnavailable' });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
});

it('does not restore an expired release when the reconnect deadline elapses', async () => {
  const { finish } = holdRecoveryRelease();
  receive({ type: 'streaming' });
  await vi.advanceTimersByTimeAsync(60_000);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: false, controlling: false, status: 'stopped', error: 'connectionTimeout' });
});

it('clears the retained image at the reconnect deadline and ignores a late video notification', async () => {
  receive({ type: 'streaming' });
  runtime.receive.mockClear();
  receive({ type: 'reconnecting' });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(snapshot).toMatchObject({ status: 'reconnecting', controlling: false });
  expect(runtime.receive).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'stop' }));
  await vi.advanceTimersByTimeAsync(1);
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'stop', preserveFrame: false });
  receive({ type: 'streaming' });
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'connectionTimeout', ready: false, controlling: false });
});

it('identifies the first screenshot before video negotiation settles', () => {
  receive({ type: 'framePresented' });
  expect(snapshot).toMatchObject({ ready: true, transport: 'screenshots', latency: null });
});

it('clears reception statistics for JPEG and rejects a retired attempt on the recovered lease', () => {
  receive({ type: 'iceConfig', attemptId: 'first' });
  receive({ type: 'streaming', attemptId: 'first' });
  receive({ type: 'network', attemptId: 'first', transport: 'direct', latencyMs: 23, decodedFps: 1.4 });
  expect(snapshot).toMatchObject({ transport: 'direct', latency: 23, videoQuality: { decodedFps: 1.4 } });
  receive({ type: 'framePresented' });
  expect(snapshot.transport).toBe('direct');
  receive({ type: 'fallback', attemptId: 'first' });
  expect(snapshot).toMatchObject({ transport: 'screenshots', latency: null, videoQuality: null });
  receive({ type: 'network', attemptId: 'first', transport: 'direct', latencyMs: 24, decodedFps: 60 });
  expect(snapshot).toMatchObject({ transport: 'screenshots', latency: null, videoQuality: null });
  receive({ type: 'iceConfig', attemptId: 'second' });
  receive({ type: 'streaming', attemptId: 'second' });
  receive({ type: 'network', attemptId: 'first', transport: 'direct', latencyMs: 24, decodedFps: 60 });
  expect(snapshot).toMatchObject({ transport: 'video', latency: null, videoQuality: null });
  receive({ type: 'network', attemptId: 'second', transport: 'relay', latencyMs: 96 });
  expect(snapshot).toMatchObject({ transport: 'relay', latency: 96, videoQuality: null });
});

it('does not present unrecognized routes or invalid latency as confirmed measurements', () => {
  receive({ type: 'streaming' });
  receive({ type: 'network', transport: 'unknown', latencyMs: 10 });
  expect(snapshot).toMatchObject({ transport: 'video', latency: null });
  receive({ type: 'network', transport: 'direct', latencyMs: Number.NaN });
  expect(snapshot).toMatchObject({ transport: 'direct', latency: null });
});

it('keeps recovered video when the obsolete screenshot times out', async () => {
  const original = api.request;
  let rejectFrame!: (cause: unknown) => void;
  const request = vi.spyOn(api, 'request').mockImplementation((generation, message) =>
    message.op === 'frame'
      ? new Promise((_resolve, reject) => { rejectFrame = reject; })
      : original(generation, message),
  );
  await vi.advanceTimersByTimeAsync(350);
  receive({ type: 'streaming' });
  rejectFrame(new Error('[PRECONDITION_FAILED] INVOKE_TIMEOUT'));
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ ready: true, transport: 'video' });
  expect(request.mock.calls.filter(([, message]) => message.op === 'stop')).toEqual([]);
});

it('logs privacy-safe route transitions once per path change and resets after fallback', () => {
  receive({ type: 'streaming' });
  receive({
    type: 'network',
    transport: 'direct',
    latencyMs: 12.4,
    route: {
      localType: 'prflx',
      remoteType: 'host',
      localNetwork: 'wifi',
      protocol: 'udp',
      relayProtocol: null,
      address: '192.168.68.59',
    },
  });
  receive({
    type: 'network',
    transport: 'direct',
    latencyMs: 15.1,
    route: {
      localType: 'prflx',
      remoteType: 'host',
      localNetwork: 'wifi',
      protocol: 'udp',
      relayProtocol: null,
    },
  });
  receive({
    type: 'network',
    transport: 'relay',
    latencyMs: 88.6,
    route: {
      localType: 'relay',
      remoteType: 'srflx',
      localNetwork: 'ethernet',
      protocol: 'udp',
      relayProtocol: 'udp',
    },
  });
  receive({ type: 'fallback' });
  receive({ type: 'streaming' });
  receive({
    type: 'network',
    transport: 'relay',
    latencyMs: 91,
    route: {
      localType: 'relay',
      remoteType: 'srflx',
      localNetwork: 'ethernet',
      protocol: 'udp',
      relayProtocol: 'udp',
    },
  });
  expect(runtime.logInfo.mock.calls).toEqual([
    [
      'remote-desktop route',
      {
        transport: 'direct',
        localType: 'prflx',
        remoteType: 'host',
        localNetwork: 'wifi',
        protocol: 'udp',
        relayProtocol: null,
        latencyMs: 12,
      },
    ],
    [
      'remote-desktop route',
      {
        transport: 'relay',
        localType: 'relay',
        remoteType: 'srflx',
        localNetwork: 'ethernet',
        protocol: 'udp',
        relayProtocol: 'udp',
        latencyMs: 89,
      },
    ],
    [
      'remote-desktop route',
      {
        transport: 'relay',
        localType: 'relay',
        remoteType: 'srflx',
        localNetwork: 'ethernet',
        protocol: 'udp',
        relayProtocol: 'udp',
        latencyMs: 91,
      },
    ],
  ]);
});

it('rebuilds media without stopping the lease when connectionRoute changes between relay and direct', async () => {
  controller.dispose();
  const requests: Array<Record<string, unknown>> = [];
  const ice = vi.fn(async () => ({
    kind: 'grouped' as const,
    expiresAt: Date.now() + 3_600_000,
    groups: [
      {
        region: 'sg',
        iceServers: [
          { urls: ['turns:relay.example.test:5349?transport=tcp'], username: 'u', credential: 'c' },
        ],
        iceTransportPolicy: 'all' as const,
      },
    ],
  }));
  const preferences = vi.fn(async (_generation: number, patch?: Record<string, unknown>) => ({
    audio: true,
    idleTimeoutMinutes: 5 as const,
    privacyScreen: false,
    hostMute: false,
    clipboardSync: false,
    lockOnExit: false,
    connectionRoute: (patch?.connectionRoute as 'auto' | 'direct' | 'relay') ?? 'auto',
    localIme: false,
    smartKeyMapping: true,
    captureSystemShortcuts: true,
  }));
  api = {
    ...api,
    ice,
    preferences,
    request: async (_generation, request) => {
      requests.push(request as unknown as Record<string, unknown>);
      if (request.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: true,
          trickleIce: true,
          iceRegion: true,
          iceTransportPolicy: true,
          displays: [{ id: 'one', width: 1280, height: 720 }],
        };
      if (request.op === 'start')
        return {
          lease: 'lease',
          controlling: false,
          display: { id: 'one', width: 1280, height: 720 },
        };
      if (request.op === 'offer') return { sdp: 'answer' };
      if (request.op === 'control' || request.op === 'heartbeat') return { controlling: true };
      return {};
    },
  };
  controller = new DesktopViewerController(api, {} as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'iceConfig', attemptId: '1' });
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'streaming', attemptId: '1' });
  runtime.receive.mockClear();
  ice.mockClear();
  requests.length = 0;

  controller.connectionRoute('relay');
  await vi.advanceTimersByTimeAsync(0);
  expect(preferences).toHaveBeenLastCalledWith(1, { connectionRoute: 'relay' });
  expect(runtime.receive).toHaveBeenCalledWith(expect.objectContaining({ type: 'videoSettings' }));
  expect(requests.filter((r) => r.op === 'stop')).toEqual([]);

  receive({ type: 'iceConfig', attemptId: '2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(ice).toHaveBeenCalledTimes(1);
  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'iceConfig',
      attemptId: '2',
      iceTransportPolicy: 'relay',
    }),
  );
  expect(snapshot.turnAvailable).toBe(true);
  receive({ type: 'offer', attemptId: '2', sdp: 'offer-2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.findLast((r) => r.op === 'offer')).toMatchObject({
    op: 'offer',
    iceRegion: 'sg',
    iceRoute: 'relay',
  });

  receive({ type: 'streaming', attemptId: '2' });
  ice.mockClear();
  runtime.receive.mockClear();

  controller.connectionRoute('direct');
  await vi.advanceTimersByTimeAsync(0);
  expect(preferences).toHaveBeenLastCalledWith(1, { connectionRoute: 'direct' });
  expect(snapshot.turnAvailable).toBeNull();
  receive({ type: 'iceConfig', attemptId: '3' });
  await vi.advanceTimersByTimeAsync(0);
  expect(ice).toHaveBeenCalledExactlyOnceWith(1, '3', true);
  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'iceConfig',
      attemptId: '3',
    }),
  );
  const directConfig = runtime.receive.mock.calls.findLast(([m]) => m.type === 'iceConfig')?.[0];
  expect(directConfig).not.toHaveProperty('iceTransportPolicy');
  receive({ type: 'offer', attemptId: '3', sdp: 'offer-3' });
  await vi.advanceTimersByTimeAsync(0);
  const directOffer = requests.findLast((r) => r.op === 'offer');
  expect(directOffer).toMatchObject({ op: 'offer', iceRoute: 'direct' });
  expect(directOffer).not.toHaveProperty('iceRegion');
  expect(requests.filter((r) => r.op === 'stop')).toEqual([]);
});

it('authorizes direct-route offers through RemoteViewerConnection without hitting TURN API', async () => {
  controller.dispose();
  const forwarded: Array<Record<string, unknown>> = [];
  const loadTurn = vi.fn(async () => ({
    kind: 'grouped' as const,
    expiresAt: Date.now() + 3_600_000,
    groups: [
      {
        region: 'sg',
        iceServers: [
          { urls: ['turns:relay.example.test:5349?transport=tcp'], username: 'u', credential: 'c' },
        ],
        iceTransportPolicy: 'relay' as const,
      },
    ],
  }));
  let savedRoute: 'auto' | 'direct' | 'relay' = 'direct';
  const connection = new RemoteViewerConnection({
    owner: () => 'owner:1',
    request: async (_device, message, check) => {
      check();
      forwarded.push(message as unknown as Record<string, unknown>);
      if (message.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: true,
          trickleIce: true,
          iceRegion: true,
          iceTransportPolicy: true,
          displays: [{ id: 'one', width: 1280, height: 720 }],
        };
      if (message.op === 'start')
        return {
          lease: 'lease',
          controlling: true,
          display: { id: 'one', width: 1280, height: 720 },
        };
      if (message.op === 'offer') return { sdp: 'answer-direct' };
      return { controlling: true };
    },
    readClipboard: () => '',
    writeClipboard: () => {},
    preferences: () => ({
      audio: true,
      idleTimeoutMinutes: 5,
      privacyScreen: false,
      hostMute: false,
      clipboardSync: false,
      lockOnExit: false,
      connectionRoute: savedRoute,
      localIme: false,
      smartKeyMapping: true,
      captureSystemShortcuts: true,
    }),
    savePreferences: async (_device, patch) => {
      if (patch.connectionRoute) savedRoute = patch.connectionRoute;
      return {
        audio: true,
        idleTimeoutMinutes: 5,
        privacyScreen: false,
        hostMute: false,
        clipboardSync: false,
        lockOnExit: false,
        connectionRoute: savedRoute,
        localIme: false,
        smartKeyMapping: true,
        captureSystemShortcuts: true,
      };
    },
  });
  connection.bind({ deviceId: 'host', name: 'Host' });
  connection.setActive(true);
  api = {
    ...api,
    state: async () => connection.snapshot(),
    preferences: (generation, patch) => connection.preferences(generation, patch),
    ice: async (generation, attempt, direct) => {
      connection.beginMedia(generation, attempt);
      if (direct === true) return { kind: 'stun' };
      return loadTurn();
    },
    request: async (generation, request, attempt) => {
      const reply = await connection.request(generation, request, attempt);
      if (!reply.ok) throw new Error(`[PRECONDITION_FAILED] ${reply.code}`);
      return reply.result;
    },
  };
  controller = new DesktopViewerController(api, {} as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'iceConfig', attemptId: 'd1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(loadTurn).not.toHaveBeenCalled();
  receive({ type: 'offer', attemptId: 'd1', sdp: 'offer-d1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(forwarded.findLast((r) => r.op === 'offer')).toMatchObject({
    op: 'offer',
    iceRoute: 'direct',
    sdp: 'offer-d1',
  });
  expect(runtime.receive).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'answer', attemptId: 'd1', sdp: 'answer-direct' }),
  );
  receive({ type: 'streaming', attemptId: 'd1' });

  controller.connectionRoute('relay');
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'iceConfig', attemptId: 'r1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(loadTurn).toHaveBeenCalledTimes(1);
  receive({ type: 'offer', attemptId: 'r1', sdp: 'offer-r1' });
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'streaming', attemptId: 'r1' });

  loadTurn.mockClear();
  controller.connectionRoute('direct');
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'iceConfig', attemptId: 'd2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(loadTurn).not.toHaveBeenCalled();
  await expect(
    connection.request(
      connection.generation,
      { op: 'ice', lease: 'lease', attemptId: 'r1', after: 0, candidates: [] },
      'r1',
    ),
  ).resolves.toEqual({ ok: false, code: 'DESKTOP_VIDEO_STOPPED' });
  receive({ type: 'offer', attemptId: 'd2', sdp: 'offer-d2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(forwarded.findLast((r) => r.op === 'offer')).toMatchObject({
    op: 'offer',
    iceRoute: 'direct',
    sdp: 'offer-d2',
  });
  connection.deactivate();
});
