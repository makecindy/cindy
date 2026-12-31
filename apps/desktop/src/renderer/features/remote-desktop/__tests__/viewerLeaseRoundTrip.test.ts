import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopRequest } from '@cindy/device-link';
import type { RemoteDesktopViewerApi } from '../../../../shared/remoteDesktopViewer';
import { RemoteDesktopController } from '../../../../main/remote-desktop/controller';
import { RemoteViewerConnection } from '../../../../main/remote-desktop-viewer/connection';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
  carry: null as ((id: string, request: RemoteDesktopRequest) => void) | null,
}));
const viewerInfo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: viewerInfo }) }));
vi.mock('../../../../main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return {
      receive: (message: { type: string; id: string; request: RemoteDesktopRequest }) => {
        if (message.type === 'channelRequest') runtime.carry?.(message.id, message.request);
      },
      dispose: vi.fn(),
    };
  },
}));

const ONE_WAY_MS = 160;
type Delivery = 'ok' | 'lost' | number;
let viewer: DesktopViewerController;
let snapshot: ViewerSnapshot;
let hostTick: ReturnType<typeof setInterval>;
let networkSample: ReturnType<typeof setInterval>;

beforeEach(() => {
  vi.useFakeTimers();
  viewerInfo.mockClear();
});
afterEach(() => {
  viewer.dispose();
  clearInterval(hostTick);
  clearInterval(networkSample);
  vi.useRealTimers();
});

async function connect(
  reply: (heartbeat: number) => Delivery,
  request = reply,
  viewerDispatchMs = 0,
) {
  const travel = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const stopInput = vi.fn();
  const host = new RemoteDesktopController({
    authorized: () => true,
    now: Date.now,
    capabilities: async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      channelRequests: true,
      signalingContinuity: true,
      displays: [{ id: 'one', name: 'Main', width: 1280, height: 720 }],
    }),
    frame: async () => null,
    startInput: async () => {},
    input: () => {},
    stopInput,
    stopVideo: () => {},
    offer: async () => 'answer',
    changed: () => {},
  });
  hostTick = setInterval(() => host.tick(), 1000);
  const accepted: number[] = [];
  const starts: number[] = [];
  let heartbeat = 0;
  const connection = new RemoteViewerConnection({
    owner: () => 'account',
    readClipboard: () => '',
    writeClipboard: () => {},
    channel: (generation, id, message) => {
      const dispatch = () => runtime.carry?.(`${generation}/${id}`, message);
      if (viewerDispatchMs) setTimeout(dispatch, viewerDispatchMs);
      else dispatch();
      return true;
    },
    request: async (_device, message, check) => {
      check();
      if (message.op === 'start') starts.push(Date.now());
      return host.request('viewer', message);
    },
  });
  let forward: Parameters<NonNullable<RemoteDesktopViewerApi['onChannelRequest']>>[0] | null = null;
  connection.bind({ deviceId: 'host', name: 'Computer' });
  connection.setActive(true);
  runtime.carry = (id, message) => {
    if (id.includes('/')) {
      const [generation, requestId] = id.split('/');
      forward?.({ generation: Number(generation), id: requestId, request: message });
      return;
    }
    const lease = 'lease' in message ? message.lease : '';
    const index = message.op === 'heartbeat' ? ++heartbeat : 0;
    const outbound = index ? request(index) : 'ok';
    const inbound = index ? reply(index) : 'ok';
    if (outbound === 'lost') return;
    void (async () => {
      await travel(ONE_WAY_MS + (typeof outbound === 'number' ? outbound : 0));
      const answer = await host.request('viewer', message, 'media').then(
        (result) => ({ ok: true, result }),
        (error: Error) => ({ ok: false, error: error.message }),
      );
      if (index && answer.ok) accepted.push(Date.now());
      if (inbound === 'lost') return;
      await travel(ONE_WAY_MS + (typeof inbound === 'number' ? inbound : 0));
      runtime.post?.({ type: 'channelReply', epoch: lease, id, ...answer });
    })();
  };
  const api = {
    state: async () => connection.snapshot(),
    onActive: () => () => {},
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    ice: async () => ({ kind: 'stun' as const }),
    clipboard: async () => {},
    close: async () => {},
    fullscreen: async () => {},
    resize: async () => {},
    rendererReady: async () => {},
    presentationReady: async () => {},
    inputFocus: async () => {},
    onChannelRequest: (listener) => {
      forward = listener;
      return () => {};
    },
    channelReply: async (generation, id, outcome) =>
      connection.channelReply(generation, id, outcome),
    request: async (generation, message, attempt) => {
      const result = await connection.request(generation, message, attempt);
      if (!result.ok) throw new Error('[PRECONDITION_FAILED] ' + result.code);
      return result.result;
    },
  } satisfies RemoteDesktopViewerApi;
  viewer = new DesktopViewerController(api, {} as HTMLElement, (value) => {
    snapshot = value;
  });
  await vi.advanceTimersByTimeAsync(2000);
  const lease = host.leaseId;
  runtime.post?.({ type: 'streaming', epoch: lease });
  networkSample = setInterval(
    () =>
      runtime.post?.({
        type: 'network',
        epoch: lease,
        transport: 'direct',
        latencyMs: 320,
        bytesPerSecond: 50_000,
      }),
    1000,
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ status: 'live', controlling: true });
  stopInput.mockClear();
  return { host, lease, accepted, starts, stopInput };
}
const timeouts = () =>
  viewerInfo.mock.calls.filter(([message]) => message === 'remote-desktop request timed out');

it('renews the host lease on time over a 320 ms round trip', async () => {
  const link = await connect(() => 'ok');
  await vi.advanceTimersByTimeAsync(60_000);
  const gaps = link.accepted.slice(1).map((at, index) => at - link.accepted[index]);
  expect(Math.max(...gaps)).toBe(3000);
  expect(snapshot).toMatchObject({ status: 'live', controlling: true });
  expect(link.host.leaseId).toBe(link.lease);
  expect(timeouts()).toEqual([]);
});

it('survives sporadic stalled replies and records how each timed-out renewal ended', async () => {
  const link = await connect(
    (index) => (index === 3 ? 6000 : index === 8 ? 'lost' : 'ok'),
    () => 'ok',
  );
  await vi.advanceTimersByTimeAsync(80_000);
  expect(link.host.leaseId).toBe(link.lease);
  expect(link.starts).toHaveLength(1);
  expect(link.stopInput).not.toHaveBeenCalled();
  expect(snapshot).toMatchObject({ status: 'live', controlling: true });
  expect(timeouts().map(([, detail]) => detail)).toEqual([
    expect.objectContaining({
      operation: 'heartbeat',
      path: 'channel',
      reason: 'late-reply',
      elapsedMs: 6320,
      latencyMs: 320,
      receivingVideo: true,
    }),
    expect.objectContaining({ operation: 'heartbeat', reason: 'no-reply', elapsedMs: 35_000 }),
  ]);
});

it('still ends host input within the lease once renewals stop arriving', async () => {
  const link = await connect((index) => (index > 2 ? 'lost' : 'ok'));
  await vi.advanceTimersByTimeAsync(7000);
  expect(link.accepted).toHaveLength(2);
  const deadline = link.accepted[1] + 12_000;
  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(link.stopInput).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1001);
  expect(link.stopInput).toHaveBeenCalled();
  expect(link.host.leaseId).not.toBe(link.lease);
});

it('does not record a timeout when the viewer closes with a renewal in flight', async () => {
  await connect((index) => (index > 1 ? 'lost' : 'ok'));
  await vi.advanceTimersByTimeAsync(5500);
  viewer.dispose();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(timeouts()).toEqual([]);
});

it('records a renewal that timed out just before the viewer received its reply', async () => {
  const link = await connect(
    (index) => (index === 3 ? 4580 : 'ok'),
    () => 'ok',
    200,
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(link.host.leaseId).toBe(link.lease);
  expect(timeouts().map(([, detail]) => detail)).toEqual([
    expect.objectContaining({ operation: 'heartbeat', reason: 'late-reply', elapsedMs: 4900 }),
  ]);
});

it('limits repeated timeout records and marks the ones cut short by a reconnect', async () => {
  const link = await connect(
    (index) => (index > 1 && index < 6 ? 5000 : 'ok'),
    () => 'ok',
  );
  await vi.advanceTimersByTimeAsync(40_000);
  expect(link.starts).toHaveLength(2);
  expect(timeouts().map(([, detail]) => [detail.reason, detail.skipped])).toEqual([
    ['late-reply', 0],
    ['connection-ended', 0],
  ]);
});
