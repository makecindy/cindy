import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_LEASE_MS, type InputHandoffSnapshot } from '@cindy/device-link';
import { INPUT_HANDOFF_DEFAULT_TIMEOUT_MINUTES, InputHandoffService } from '../../input-handoff/service';
import { fakeDesktop } from '../../input-handoff/__tests__/fakeDesktop';
import { RemoteDesktopController, type DesktopControllerDeps } from '../../remote-desktop/controller';
import { RemoteViewerConnection } from '../connection';
import { settleViewerFailure } from '../requestFailure';

const info = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() }),
}));

const services: InputHandoffService[] = [];
beforeEach(() => {
  info.mockClear();
});
afterEach(() => services.splice(0).forEach((service) => service.cleanupAll()));

async function connect(reportsFinish = true) {
  let latest: InputHandoffSnapshot | undefined;
  let clock = 0;
  const service = new InputHandoffService({
    broadcast: (_channel, payload) => {
      latest = (payload as { request?: InputHandoffSnapshot }).request ?? latest;
    },
    createDriver: () => fakeDesktop({ live: true }).driver,
    hostPid: 1,
    remoteInputAvailable: () => true,
    liveViewAvailable: () => true,
    captureWakeRoute: () => undefined,
    continueAgent: async () => {},
    sessionTiming: { now: () => 0, sleep: async () => {} },
  });
  services.push(service);
  const started = service.start({ sessionId: 'task', purpose: 'Sign in', target: { app: 'Example' } });
  if (!started.ok) throw new Error(started.errorCode);
  const handoff = started.requestId;
  await vi.waitFor(() => expect(latest?.phase).toBe('ready'));
  const deps: DesktopControllerDeps = {
    authorized: () => true,
    now: () => clock,
    capabilities: async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform: 'darwin',
      displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
    }),
    frame: async () => null,
    startInput: async () => {},
    input: () => {},
    stopInput: () => {},
    stopVideo: () => {},
    offer: async () => 'answer',
    changed: () => {},
    handoffWindow: async (requestId) => {
      const live = await service.liveWindow(requestId);
      return live && { requestId, windowId: live.windowId, pid: live.pid, displayId: '1', app: live.app, width: 800, height: 600 };
    },
    handoffCurrent: (requestId) => service.isCurrent(requestId),
    ...(reportsFinish ? { handoffFinished: (requestId) => service.finishedNormally(requestId) } : {}),
  };
  const host = new RemoteDesktopController(deps);
  const connection = new RemoteViewerConnection({
    owner: () => 'account',
    readClipboard: () => '',
    writeClipboard: () => {},
    request: async (_device, message, check) => {
      check();
      return host.request('viewer', message);
    },
  });
  connection.bind({ deviceId: 'host', name: 'Computer', handoff });
  connection.setActive(true);
  const { generation } = connection;
  const send = async (message: object) => {
    const reply = await connection.request(generation, message);
    return reply.ok ? { result: reply.result } : settleViewerFailure(connection, generation, reply.code);
  };
  const start = () => send({ op: 'start', displayId: '1', handoff });
  await send({ op: 'capabilities' });
  const { lease } = ((await start()) as { result: { lease: string } }).result;
  return {
    service, handoff, host, connection, start, lease,
    decide: (action: 'done' | 'cancel') =>
      service.resolve(handoff, { kind: 'input_handoff', action, expectedRevision: latest!.revision }),
    settled: () => vi.waitFor(() => expect(service.isCurrent(handoff)).toBe(false)),
    heartbeat: () => send({ op: 'heartbeat', lease }),
    stop: () => send({ op: 'stop', lease }),
    control: () => send({ op: 'control', lease, enabled: false }),
    advance: (ms: number) => { clock += ms; },
  };
}

it.each(['done', 'cancel'] as const)('settles the view without an error once the user chooses %s', async (action) => {
  const h = await connect();
  h.decide(action);
  await h.settled();
  const ended = { ended: 'DESKTOP_HANDOFF_ENDED' };
  await expect(h.heartbeat()).resolves.toEqual(ended);
  await expect(h.stop()).resolves.toEqual(ended);
  await expect(h.start()).resolves.toEqual(ended);
  expect(info.mock.calls).toEqual([['remote desktop handoff finished']]);
});

it('still fails when the lease really expires, even if the handoff finishes afterwards', async () => {
  const h = await connect();
  h.advance(60_000);
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  h.decide('done');
  await h.settled();
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(h.start()).rejects.toThrow('DESKTOP_HANDOFF_ENDED');
  expect(info).not.toHaveBeenCalled();
});

it('still fails when the lease ran out before the user finished but nobody had checked it yet', async () => {
  const h = await connect();
  h.advance(REMOTE_DESKTOP_LEASE_MS + 1);
  h.decide('done');
  await h.settled();
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(h.start()).rejects.toThrow('DESKTOP_HANDOFF_ENDED');
  expect(info).not.toHaveBeenCalled();
});

it.each<[string, (service: InputHandoffService) => void]>([
  ['the task stops', (service) => service.cleanupForSession('task')],
  ['the user sends a message instead', (service) => service.dismissForOwnerMessage('task')],
  ['another handoff replaces it', (service) => {
    service.start({ sessionId: 'task', purpose: 'Sign in again', target: { app: 'Example' } });
  }],
])('still fails when %s', async (_name, close) => {
  const h = await connect();
  close(h.service);
  await h.settled();
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(h.start()).rejects.toThrow('DESKTOP_HANDOFF_ENDED');
  expect(info).not.toHaveBeenCalled();
});

it('keeps the lease error for other requests after the user finishes', async () => {
  const h = await connect();
  h.decide('done');
  await h.settled();
  await expect(h.control()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(h.stop()).resolves.toEqual({ ended: 'DESKTOP_HANDOFF_ENDED' });
});

it('still fails when the connection drops while the handoff is waiting', async () => {
  const h = await connect();
  await h.host.stop('viewer', false, 'peer-offline');
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(info).not.toHaveBeenCalled();
});

it('still fails when the handoff times out instead of being finished', async () => {
  vi.useFakeTimers();
  try {
    const h = await connect();
    await vi.advanceTimersByTimeAsync(INPUT_HANDOFF_DEFAULT_TIMEOUT_MINUTES * 60_000);
    expect(h.service.isCurrent(h.handoff)).toBe(false);
    await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await expect(h.start()).rejects.toThrow('DESKTOP_HANDOFF_ENDED');
    expect(info).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps failing with a computer that cannot say how the handoff ended', async () => {
  const h = await connect(false);
  h.decide('done');
  await h.settled();
  await expect(h.heartbeat()).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(h.start()).rejects.toThrow('DESKTOP_HANDOFF_ENDED');
  expect(info).not.toHaveBeenCalled();
});
