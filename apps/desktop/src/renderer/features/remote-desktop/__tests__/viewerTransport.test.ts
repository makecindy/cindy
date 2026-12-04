import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopViewerApi } from '../../../../shared/remoteDesktopViewer';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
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
    return { receive: vi.fn(), dispose: vi.fn() };
  },
}));

let api: RemoteDesktopViewerApi;
let controller: DesktopViewerController;
let snapshot: ViewerSnapshot;
beforeEach(async () => {
  vi.useFakeTimers();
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
