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

it('selects dynamic ICE nodes bilaterally and auto-reroutes on sustained media degradation', async () => {
  controller.dispose();
  const requests: Array<Record<string, unknown>> = [];
  const telemetry: Array<Record<string, unknown>> = [];
  let probeRound = 0;
  const catalog = {
    version: 1 as const,
    ttlSec: 300,
    nodes: [
      {
        id: 'hk-1',
        probe: { stun: 'hk-1.turn.cindy.app:3478', https: 'https://hk-1.turn.cindy.app/probe' },
        transports: ['udp' as const, 'tcp' as const, 'tls' as const],
        status: 'healthy' as const,
        loadPenaltyMs: 0,
      },
      {
        id: 'sg-1',
        probe: { stun: 'sg-1.turn.cindy.app:3478', https: 'https://sg-1.turn.cindy.app/probe' },
        transports: ['udp' as const, 'tcp' as const, 'tls' as const],
        status: 'healthy' as const,
        loadPenaltyMs: 0,
      },
    ],
  };
  const ice = vi.fn(async (_gen: number, _attempt: string, _direct?: boolean, nodeIds?: readonly string[]) => {
    const requested = nodeIds ?? ['hk-1', 'sg-1'];
    return {
      kind: 'grouped' as const,
      expiresAt: Date.now() + 3_600_000,
      groups: requested.map((region) => ({
        region,
        iceServers: [
          { urls: [`turn:${region}.turn.cindy.app:3478`], username: 'u', credential: 'c' },
        ],
        iceTransportPolicy: 'all' as const,
      })),
    };
  });
  const iceProbes = vi.fn(async () => {
    probeRound += 1;
    return {
      catalog,
      report: {
        ageMs: 500,
        nodes:
          probeRound === 1
            ? [
                { id: 'hk-1', udpMs: 30, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
                { id: 'sg-1', udpMs: 80, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
              ]
            : [
                { id: 'hk-1', udpMs: 180, udpLoss: 5, udpJitterMs: 20, bigUdpOk: true },
                { id: 'sg-1', udpMs: 40, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
              ],
      },
      proxiedHint: false,
      networkGeneration: 1,
    };
  });
  api = {
    ...api,
    ice,
    iceProbes,
    iceTelemetry: async (_gen, event) => {
      telemetry.push(event as unknown as Record<string, unknown>);
    },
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
          iceNodeSelection: true,
          displays: [{ id: 'one', width: 1280, height: 720 }],
        };
      if (request.op === 'start')
        return {
          lease: 'lease',
          controlling: true,
          display: { id: 'one', width: 1280, height: 720 },
          iceProbes: {
            ageMs: 1_000,
            nodes: [
              { id: 'hk-1', udpMs: 30, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
              { id: 'sg-1', udpMs: 50, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
            ],
          },
        };
      if (request.op === 'iceProbes')
        return {
          iceProbes: {
            ageMs: 200,
            nodes: [
              { id: 'hk-1', udpMs: 120, udpLoss: 5, udpJitterMs: 15, bigUdpOk: true },
              { id: 'sg-1', udpMs: 35, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
            ],
          },
        };
      if (request.op === 'offer') return { sdp: 'answer' };
      return { controlling: true };
    },
  };
  controller = new DesktopViewerController(api, {} as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);

  receive({ type: 'iceConfig', attemptId: 'dyn-1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(ice).toHaveBeenLastCalledWith(1, 'dyn-1', undefined, ['hk-1', 'sg-1']);
  receive({ type: 'offer', attemptId: 'dyn-1', sdp: 'offer-1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.findLast((r) => r.op === 'offer')).toMatchObject({
    op: 'offer',
    iceRegion: 'hk-1',
    iceRoute: 'relay',
  });
  receive({ type: 'streaming', attemptId: 'dyn-1' });
  expect(telemetry.findLast((e) => e.event === 'connected')).toMatchObject({
    event: 'connected',
    nodeId: 'hk-1',
  });

  await vi.advanceTimersByTimeAsync(16_000);
  runtime.receive.mockClear();
  for (let i = 0; i < 5; i++) {
    receive({
      type: 'network',
      attemptId: 'dyn-1',
      transport: 'relay',
      latencyMs: 260,
      packetLossPercent: 6,
      bytesPerSecond: 120_000,
    });
    await vi.advanceTimersByTimeAsync(2_000);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.some((r) => r.op === 'iceProbes' && r.refresh === true)).toBe(true);
  expect(runtime.receive).toHaveBeenCalledWith(expect.objectContaining({ type: 'videoSettings' }));
  expect(telemetry.findLast((e) => e.event === 'rerouted')).toMatchObject({
    event: 'rerouted',
    prevNodeId: 'hk-1',
    nodeId: 'sg-1',
    switchReason: 'loss',
  });

  receive({ type: 'iceConfig', attemptId: 'dyn-2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(ice).toHaveBeenLastCalledWith(1, 'dyn-2', undefined, ['sg-1']);
  receive({ type: 'offer', attemptId: 'dyn-2', sdp: 'offer-2' });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.findLast((r) => r.op === 'offer')).toMatchObject({
    op: 'offer',
    iceRegion: 'sg-1',
    iceRoute: 'relay',
  });
  expect(requests.filter((r) => r.op === 'stop')).toEqual([]);
});
