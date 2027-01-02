import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopRequest } from '@cindy/device-link';
import type { RemoteDesktopViewerApi, RemoteViewerState } from '../../../../shared/remoteDesktopViewer';
import { RemoteViewerConnection } from '../../../../main/remote-desktop-viewer/connection';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
  receive: vi.fn(),
}));
const diagnosticLog = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: diagnosticLog, info: vi.fn() }) }));
vi.mock('../../../../shared/remoteDesktopDiagnostics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../shared/remoteDesktopDiagnostics')>()),
  desktopDiagnosticId: async () => 'hashed-session',
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return { receive: runtime.receive, dispose: vi.fn() };
  },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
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
  options: {
    idleLock?: boolean;
    legacyTimeout?: boolean;
    delayStart?: boolean;
    busy?: boolean;
    alwaysTimeout?: boolean;
    portal?: boolean;
    dropChannelHeartbeats?: boolean;
    inputTimeout?: boolean;
    heartbeat?: () => Promise<{ controlling: boolean }>;
    offer?: () => Promise<{ sdp: string }>;
  } = {},
) {
  const start = deferred();
  const stop = deferred();
  const requests: RemoteDesktopRequest[] = [];
  const channelHeartbeats = vi.fn();
  let capabilityAttempts = 0;
  let startAttempts = 0;
  let hostLease: string | null = null;
  const connection = new RemoteViewerConnection({
    owner: () => 'account',
    readClipboard: () => '',
    writeClipboard: () => {},
    channel: (_generation, _id, request) => {
      if (!options.dropChannelHeartbeats || request.op !== 'heartbeat') return false;
      channelHeartbeats(request);
      return true;
    },
    request: async (_device, request, check) => {
      check();
      requests.push(request);
      if (request.op === 'capabilities') {
        if (options.alwaysTimeout) throw new Error('INVOKE_TIMEOUT');
        if (options.legacyTimeout && ++capabilityAttempts === 1) throw new Error('INVOKE_TIMEOUT');
        return {
          version: 1,
          ...(options.dropChannelHeartbeats && { channelRequests: true, signalingContinuity: true }),
          idleLock: options.idleLock,
          enabled: true,
          canControl: true,
          connectionTakeover: true,
          automaticReconnect: options.legacyTimeout ? undefined : true,
          displays: (options.portal ? ['wayland-portal'] : ['one', 'two', 'three']).map((id) => ({
            id,
            name: id,
            width: 1280,
            height: 720,
          })),
        };
      }
      if (request.op === 'start') {
        startAttempts++;
        if (options.busy && !request.takeover) throw new Error('DESKTOP_BUSY');
        if (options.delayStart && startAttempts === 1) await start.promise;
        if (hostLease && !(request.resume && options.idleLock)) throw new Error('DESKTOP_BUSY');
        hostLease = 'lease-' + request.displayId;
        return {
          lease: hostLease,
          controlling: false,
          display: { id: request.displayId, width: 1280, height: 720 },
        };
      }
      if (request.op === 'stop') {
        if (options.delayStart && request.lease === 'lease-one') await stop.promise;
        if (hostLease === request.lease) hostLease = null;
        return {};
      }
      if (request.op === 'offer' && options.offer) return options.offer();
      if (request.op === 'input' && options.inputTimeout) throw new Error('INVOKE_TIMEOUT');
      if (request.op === 'heartbeat' && options.heartbeat) return options.heartbeat();
      if (request.op === 'control' || request.op === 'heartbeat') return { controlling: true };
      return { jpeg: null };
    },
  });
  connection.bind({ deviceId: 'host', name: 'Computer' });
  connection.setActive(true);
  let activityListener: ((scope: RemoteViewerState) => void) | undefined;
  const api = {
    state: async () => connection.snapshot(),
    onActive: (listener) => {
      activityListener = listener;
      return () => {
        activityListener = undefined;
      };
    },
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    ice: async (generation, attempt) => {
      if (attempt) connection.beginMedia(generation, attempt);
      return { kind: 'stun' as const };
    },
    clipboard: async () => {},
    close: async () => {},
    fullscreen: async () => {},
    resize: async () => {},
    rendererReady: async () => {},
    presentationReady: async () => {},
    inputFocus: async () => {},
    request: async (generation, request, attempt) => {
      const reply = await connection.request(generation, request, attempt);
      if (!reply.ok) throw new Error('[PRECONDITION_FAILED] ' + reply.code);
      return reply.result;
    },
  } satisfies RemoteDesktopViewerApi;
  controller = new DesktopViewerController(api, {} as HTMLElement, (value) => {
    snapshot = value;
  });
  await vi.advanceTimersByTimeAsync(0);
  const restart = (rebind = false) => {
    controller.dispose();
    connection.deactivate();
    if (rebind) connection.bind({ deviceId: 'host', name: 'Computer' });
    connection.setActive(true);
    controller = new DesktopViewerController(api, {} as HTMLElement, (value) => {
      snapshot = value;
    });
  };
  const rename = (name: string) => {
    connection.updateTargetName(name);
    activityListener?.(connection.snapshot());
  };
  return { start, stop, requests, channelHeartbeats, restart, rename, hostLease: () => hostLease };
}

it('refreshes a renamed target without restarting an in-flight or live connection', async () => {
  const current = await fixture({ delayStart: true });
  expect(snapshot.target?.name).toBe('Computer');
  current.rename('Studio');
  expect(snapshot.target?.name).toBe('Studio');

  current.start.resolve();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  expect(snapshot).toMatchObject({ target: { name: 'Studio' }, status: 'live', ready: true });

  current.rename('Studio Pro');
  expect(snapshot).toMatchObject({ target: { name: 'Studio Pro' }, status: 'live', ready: true });
  expect(current.hostLease()).toBe('lease-one');
  expect(current.requests.filter(({ op }) => op === 'start' || op === 'stop')).toEqual([
    { op: 'start', displayId: 'one', lockOnExit: false },
  ]);
});

it('dumps recent heartbeat results only on failure and preserves the timeout/retry policy', async () => {
  let calls = 0;
  const current = await fixture({
    heartbeat: async () => {
      if (++calls === 2) throw new Error('INVOKE_TIMEOUT');
      if (calls === 3) throw new Error('DESKTOP_LEASE_EXPIRED');
      return { controlling: true };
    },
  });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(6000);
  expect(snapshot.status).toBe('live');
  expect(diagnosticLog).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot.status).toBe('reconnecting');
  expect(diagnosticLog).toHaveBeenCalledOnce();
  const data = diagnosticLog.mock.calls[0][1];
  expect(data).toMatchObject({
    source: 'heartbeat',
    code: 'DESKTOP_LEASE_EXPIRED',
    session: 'hashed-session',
    streaming: true,
    lastRequestFailure: { operation: 'heartbeat', code: 'DESKTOP_LEASE_EXPIRED' },
  });
  expect(data.heartbeats.map((sample: { result: string }) => sample.result)).toEqual([
    'controlling',
    'INVOKE_TIMEOUT',
    'DESKTOP_LEASE_EXPIRED',
  ]);
  expect(
    data.heartbeats.every(
      (sample: { requestedAt: number; settledAt: number }) =>
        sample.settledAt >= sample.requestedAt,
    ),
  ).toBe(true);
  expect(JSON.stringify(data)).not.toContain('lease-one');
  await vi.advanceTimersByTimeAsync(3000);
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(2);
});

it('bounds unanswered video heartbeats without replaying input or repeatedly restarting a silent lease', async () => {
  const current = await fixture({ idleLock: true, dropChannelHeartbeats: true, inputTimeout: true });
  const present = () => runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  const move = (sequence: number) => runtime.post?.({
    type: 'input', epoch: 'lease-one', sequence, events: [{ kind: 'move', x: 0.2, y: 0.7 }],
  });
  present();
  move(1);
  await vi.advanceTimersByTimeAsync(8000);
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true });
  expect(runtime.receive).toHaveBeenCalledWith({ type: 'ack', epoch: 'lease-one', sequence: 1 });
  await vi.advanceTimersByTimeAsync(12000);
  expect(current.channelHeartbeats).toHaveBeenCalledTimes(3);
  expect(snapshot).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
  expect(current.requests.some((r) => r.op === 'stop' || r.op === 'frame')).toBe(false);
  move(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(current.requests.filter((r) => r.op === 'start').at(-1)).toMatchObject({
    resume: true, idleTimeoutMinutes: 5,
  });
  expect(snapshot).toMatchObject({ ready: false, controlling: false });
  move(3);
  present();
  expect(snapshot).toMatchObject({ ready: true, controlling: true });
  await vi.advanceTimersByTimeAsync(20000);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'connectionTimeout', controlling: false });
  await vi.advanceTimersByTimeAsync(60000);
  expect(current.requests.filter((r) => r.op === 'input').map((r) => r.sequence)).toEqual([1]);
  expect(current.channelHeartbeats).toHaveBeenCalledTimes(6);
  expect(current.requests.some((r) => r.op === 'heartbeat')).toBe(false);
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(2);
  expect(current.requests.some((r) => r.op === 'start' && r.takeover)).toBe(false);
});

it.each([false, true])('does not rearm video recovery on a pre-frame heartbeat (late reply: %s)', async (late) => {
  const reply = deferred();
  let video = true;
  const current = await fixture({ heartbeat: async () => {
    if (video) throw new Error('INVOKE_TIMEOUT');
    if (late) await reply.promise;
    return { controlling: true };
  } });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(15000);
  expect(snapshot.status).toBe('reconnecting');
  video = false;
  await vi.advanceTimersByTimeAsync(6000);
  expect(current.requests.filter((r) => r.op === 'heartbeat')).toHaveLength(6);
  expect(snapshot.controlling).toBe(false);
  video = true;
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  reply.resolve();
  await vi.advanceTimersByTimeAsync(15000);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'connectionTimeout', controlling: false });
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(2);
});

it('restarts the timeout window on each confirmed heartbeat even with a static picture', async () => {
  let calls = 0;
  const current = await fixture({ heartbeat: async () => {
    if (++calls % 5 !== 0) throw new Error('INVOKE_TIMEOUT');
    return { controlling: true };
  } });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(60000);
  expect(calls).toBe(20);
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true });
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(1);
});

it('does not carry timeouts or pending requests across a retry with a reused lease id', async () => {
  const old = deferred();
  const replacement = deferred();
  let calls = 0;
  await fixture({ heartbeat: async () => {
    calls++;
    if (calls === 2) await old.promise;
    if (calls === 3) await replacement.promise;
    throw new Error('INVOKE_TIMEOUT');
  } });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(6000);
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(calls).toBe(3);
  old.resolve();
  await vi.advanceTimersByTimeAsync(3000);
  expect(calls).toBe(3);
  replacement.resolve();
  await vi.advanceTimersByTimeAsync(9000);
  expect(snapshot).toMatchObject({ status: 'live', ready: true, controlling: true });
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toMatchObject({ status: 'reconnecting', ready: false, controlling: false });
});

it('does not attach a late old heartbeat result to a replacement display lease', async () => {
  let reject!: (error: Error) => void;
  let count = 0;
  await fixture({
    heartbeat: async () => {
      if (++count === 1)
        return new Promise((_resolve, fail) => {
          reject = fail;
        });
      throw new Error('DESKTOP_LEASE_EXPIRED');
    },
  });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(3000);
  controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-two' });
  reject(new Error('private old failure'));
  await vi.advanceTimersByTimeAsync(0);
  expect(diagnosticLog).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  const data = diagnosticLog.mock.calls[0][1];
  expect(data.heartbeats).toHaveLength(1);
  expect(data.heartbeats[0].result).toBe('DESKTOP_LEASE_EXPIRED');
  expect(JSON.stringify(data)).not.toContain('private');
});

it('retries an initial capabilities timeout on a legacy host without inventing a resume', async () => {
  const current = await fixture({ legacyTimeout: true });
  await vi.advanceTimersByTimeAsync(3001);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  expect(snapshot).toMatchObject({ ready: true, controlling: true, error: null });
  expect(current.requests.filter((request) => request.op === 'start')).toEqual([
    { op: 'start', displayId: 'one', lockOnExit: false },
  ]);
});

it('stops repeated connection failures at the total deadline and allows manual retry', async () => {
  const options = { alwaysTimeout: true };
  const current = await fixture(options);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(snapshot).toMatchObject({ status: 'disconnected', error: 'connectionTimeout', ready: false });
  const attempts = current.requests.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(current.requests).toHaveLength(attempts);
  options.alwaysTimeout = false;
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'framePresented', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(snapshot).toMatchObject({ error: null, ready: true });
});

it('times out a lease that never presents a frame and releases only that lease', async () => {
  const current = await fixture();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(snapshot).toMatchObject({ error: 'connectionTimeout', ready: false });
  expect(current.requests.filter((r) => r.op === 'stop')).toEqual([
    { op: 'stop', lease: 'lease-one' },
  ]);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  expect(snapshot.error).toBe('connectionTimeout');
});

it.each(['streaming', 'framePresented'])(
  'allows portal consent after 60 seconds before %s',
  async (type) => {
    const current = await fixture({ portal: true });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(snapshot).toMatchObject({ error: null, ready: false });
    expect(current.hostLease()).toBe('lease-wayland-portal');
    runtime.post?.({ type, epoch: 'lease-wayland-portal' });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(snapshot).toMatchObject({ error: null, ready: true });
    expect(current.requests.filter((r) => r.op === 'stop')).toEqual([]);
  },
);

it('keeps the portal deadline bounded across fallback and rejects a late frame', async () => {
  const current = await fixture({ portal: true });
  await vi.advanceTimersByTimeAsync(90_000);
  runtime.post?.({ type: 'fallback', epoch: 'lease-wayland-portal' });
  await vi.advanceTimersByTimeAsync(89_999);
  expect(snapshot.error).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(snapshot.error).toBe('connectionTimeout');
  expect(current.hostLease()).toBeNull();
  runtime.post?.({ type: 'streaming', epoch: 'lease-wayland-portal' });
  expect(snapshot.ready).toBe(false);
});

it('retires a portal start arriving after the extended deadline', async () => {
  const current = await fixture({ portal: true, delayStart: true });
  await vi.advanceTimersByTimeAsync(180_000);
  expect(snapshot.error).toBe('connectionTimeout');
  current.start.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.hostLease()).toBeNull();
  expect(snapshot).toMatchObject({ error: 'connectionTimeout', ready: false });
});

it('retires a start reply arriving after the connection deadline', async () => {
  const current = await fixture({ delayStart: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(snapshot.error).toBe('connectionTimeout');
  current.start.resolve();
  current.stop.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.hostLease()).toBeNull();
  expect(snapshot).toMatchObject({ error: 'connectionTimeout', ready: false });
});

it('releases the lease and cancels the deadline when the viewer is disposed', async () => {
  const current = await fixture();
  controller.dispose();
  await vi.advanceTimersByTimeAsync(150_000);
  expect(current.hostLease()).toBeNull();
  expect(current.requests.filter((r) => r.op === 'stop')).toEqual([
    { op: 'stop', lease: 'lease-one' },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a healthy viewer on the same host connected when another viewer times out', async () => {
  const leases = new Set<string>();
  const snapshots = new Map<string, ViewerSnapshot>();
  const createViewer = (peer: string) => {
    const api = {
      state: async () => ({
        target: { deviceId: 'host', name: 'Computer' },
        active: true,
        generation: 1,
      }),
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
      request: async (_generation: number, request: RemoteDesktopRequest) => {
        if (request.op === 'capabilities')
          return {
            version: 1,
            enabled: true,
            canControl: true,
            automaticReconnect: true,
            displays: [{ id: 'one', width: 1280, height: 720 }],
          };
        if (request.op === 'start') {
          leases.add(peer);
          return {
            lease: peer,
            controlling: false,
            display: { id: 'one', width: 1280, height: 720 },
          };
        }
        if (request.op === 'stop') leases.delete(request.lease);
        if (request.op === 'control' || request.op === 'heartbeat') return { controlling: true };
        return { controlling: false, jpeg: null };
      },
    } satisfies RemoteDesktopViewerApi;
    return new DesktopViewerController(api, {} as HTMLElement, (value) =>
      snapshots.set(peer, value),
    );
  };
  const stalled = createViewer('stalled');
  try {
    controller = createViewer('healthy');
    await vi.advanceTimersByTimeAsync(0);
    runtime.post?.({ type: 'streaming', epoch: 'healthy' });
    await vi.advanceTimersByTimeAsync(150_000);
    expect(snapshots.get('stalled')?.error).toBe('connectionTimeout');
    expect(snapshots.get('healthy')).toMatchObject({ ready: true, error: null });
    expect([...leases]).toEqual(['healthy']);
  } finally {
    stalled.dispose();
  }
});

it.each([['two'], ['two', 'three']])(
  'connects only the final display after a cancelled start and its stop settle: %j',
  async (...displays) => {
    const current = await fixture({ delayStart: true });
    for (const display of displays) controller.selectDisplay(display);
    await vi.advanceTimersByTimeAsync(0);
    expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(1);
    current.start.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.requests.filter((request) => request.op === 'stop')).toEqual([
      { op: 'stop', lease: 'lease-one' },
    ]);
    expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(1);
    current.stop.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const latest = displays.at(-1)!;
    runtime.post?.({ type: 'streaming', epoch: 'lease-' + latest });
    await vi.advanceTimersByTimeAsync(9000);
    expect(snapshot).toMatchObject({
      ready: true,
      controlling: true,
      error: null,
      displayId: latest,
    });
    expect(current.hostLease()).toBe('lease-' + latest);
    expect(current.requests.filter((request) => request.op === 'start')).toEqual([
      { op: 'start', displayId: 'one', lockOnExit: false },
      { op: 'start', displayId: latest, lockOnExit: false },
    ]);
  },
);

it.each([false, true])('keeps takeover explicit on a busy first connection (initial timeout: %s)', async (legacyTimeout) => {
  const current = await fixture({ busy: true, legacyTimeout });
  await vi.advanceTimersByTimeAsync(15000);
  expect(snapshot).toMatchObject({
    status: 'disconnected', error: 'connectionBusy', ready: false, caps: { connectionTakeover: true },
  });
  expect(current.requests.filter((request) => request.op === 'start')).toEqual([
    { op: 'start', displayId: 'one', lockOnExit: false },
  ]);
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.requests.filter((request) => request.op === 'start').at(-1)).toEqual({
    op: 'start',
    displayId: 'one',
    takeover: true,
    lockOnExit: false,
  });
});

it.each(['streaming', 'framePresented'])('ends a busy reconnect after %s without offering takeover', async (type) => {
  const options = {
    busy: false,
    heartbeat: async () => { throw new Error('DESKTOP_LEASE_EXPIRED'); },
  };
  const current = await fixture(options);
  runtime.post?.({ type, epoch: 'lease-one' });
  expect(snapshot.ready).toBe(true);
  options.busy = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot.status).toBe('reconnecting');
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'connectionBusy', ready: false });
  expect(runtime.receive).toHaveBeenLastCalledWith({ type: 'stop', preserveFrame: false });
  expect(current.requests.filter((r) => r.op === 'start').at(-1)).toMatchObject({ resume: true });
});

it.each([false, true])(
  'waits across Renderer replacement or window reuse before restarting: rebind=%s',
  async (rebind) => {
    const current = await fixture({ delayStart: true });
    current.restart(rebind);
    await vi.advanceTimersByTimeAsync(0);
    expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(1);
    current.start.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(1);
    expect(current.requests.filter((request) => request.op === 'stop')).toEqual([
      { op: 'stop', lease: 'lease-one' },
    ]);
    current.stop.resolve();
    await vi.advanceTimersByTimeAsync(0);
    runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
    await vi.advanceTimersByTimeAsync(9000);
    expect(snapshot).toMatchObject({ ready: true, error: null, controlling: true });
    expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(2);
    expect(current.hostLease()).toBe('lease-one');
  },
);

it('waits for an established lease to stop before a replacement Renderer starts', async () => {
  const current = await fixture({ delayStart: true });
  current.start.resolve();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  current.restart();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.requests.filter((request) => request.op === 'start')).toHaveLength(1);
  current.stop.resolve();
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  expect(snapshot).toMatchObject({ ready: true, error: null, controlling: true });
  expect(current.hostLease()).toBe('lease-one');
});

it('never automatically reconnects after the host idle deadline', async () => {
  const current = await fixture({ heartbeat: async () => { throw new Error('DESKTOP_IDLE_TIMEOUT'); } });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'idleDisconnected', ready: false });
  await vi.advanceTimersByTimeAsync(60000);
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(1);
});

it('reconnects cleanly on manual retry after an idle disconnect', async () => {
  let idle = true;
  const options = {
    busy: false,
    heartbeat: async () => {
      if (idle) throw new Error('DESKTOP_IDLE_TIMEOUT');
      return { controlling: true };
    },
  };
  const current = await fixture(options);
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'idleDisconnected', ready: false });
  idle = false;
  options.busy = true;
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot).toMatchObject({ status: 'stopped', error: 'connectionBusy', ready: false });
  expect(current.requests.filter((r) => r.op === 'start').at(-1)).toEqual({
    op: 'start',
    displayId: 'one',
    lockOnExit: false,
  });
  options.busy = false;
  controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.requests.filter((r) => r.op === 'start').at(-1)).toEqual({
    op: 'start',
    displayId: 'one',
    takeover: true,
    lockOnExit: false,
  });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  expect(snapshot).toMatchObject({ status: 'live', error: null, ready: true, controlling: true });
});

it('retains the protected host lease while retrying a transient connection failure', async () => {
  let first = true;
  const current = await fixture({ idleLock: true, heartbeat: async () => {
    if (first) { first = false; throw new Error('DESKTOP_LEASE_EXPIRED'); }
    return { controlling: true };
  } });
  runtime.post?.({ type: 'streaming', epoch: 'lease-one' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot.error).toBeNull();
  expect(current.requests.filter((r) => r.op === 'stop')).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(3000);
  expect(current.requests.filter((r) => r.op === 'start').at(-1)).toMatchObject({ resume: true, idleTimeoutMinutes: 5 });
});

it('fails immediately with lockScreenServiceRequired instead of polling frames or auto-reconnecting', async () => {
  const current = await fixture({
    offer: async () => {
      throw new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
    },
  });
  runtime.receive.mockImplementation((message: Record<string, unknown>) => {
    if (message.type === 'fallback')
      runtime.post?.({
        type: 'fallback',
        epoch: message.epoch,
        attemptId: message.attemptId,
        reason: 'host',
      });
  });
  runtime.post?.({ type: 'iceConfig', epoch: 'lease-one', attemptId: 'attempt-1' });
  await vi.advanceTimersByTimeAsync(0);
  runtime.post?.({ type: 'offer', epoch: 'lease-one', attemptId: 'attempt-1', sdp: 'sdp' });
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.error).toBe('lockScreenServiceRequired');
  expect(snapshot.transport).toBe('');
  expect(current.requests.filter((r) => r.op === 'stop')).toEqual([
    { op: 'stop', lease: 'lease-one' },
  ]);
  expect(diagnosticLog).toHaveBeenCalledWith(
    'viewer failure',
    expect.objectContaining({
      source: 'media',
      code: 'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
      lastRequestFailure: expect.objectContaining({
        operation: 'offer',
        code: 'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
      }),
    }),
  );
  await vi.advanceTimersByTimeAsync(60000);
  expect(snapshot.error).toBe('lockScreenServiceRequired');
  expect(current.requests.filter((r) => r.op === 'start')).toHaveLength(1);
  expect(current.requests.filter((r) => r.op === 'frame')).toHaveLength(0);
});
