import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopViewerApi } from '../../../../shared/remoteDesktopViewer';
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

it('identifies the first screenshot before video negotiation settles', () => {
  receive({ type: 'framePresented' });
  expect(snapshot).toMatchObject({ ready: true, transport: 'screenshots', latency: null });
});

// Unit, controller's transport transition (§3.2): retry can reuse the lease,
// but must not reuse the replaced peer's snapshot or accept its late metrics.
it('clears reception statistics for JPEG and rejects a retired attempt on the recovered lease', () => {
  receive({ type: 'iceConfig', attemptId: 'first' });
  receive({ type: 'streaming', attemptId: 'first' });
  receive({ type: 'network', attemptId: 'first', transport: 'direct', latencyMs: 23, decodedFps: 1.4 });
  expect(snapshot).toMatchObject({ transport: 'direct', latency: 23, videoQuality: { decodedFps: 1.4 } });
  receive({ type: 'framePresented' }); // A late JPEG must not replace presented video.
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

// Unit: a relay frame can outlive recovery of the same lease's video path.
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

// Unit (§3.2): switching connectionRoute must persist the override, rebuild media without
// ending the lease, enforce relay when TURN exists, and skip ICE fetch on direct.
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
  expect(ice).not.toHaveBeenCalled();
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
