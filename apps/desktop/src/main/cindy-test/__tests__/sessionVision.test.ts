import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { LOCAL_AGENT_CLIENT, type AgentEvent } from '@cindy/maker-core';
import { createSessionVision, sessionVision } from '../sessionVision.js';
import { createStepSession } from '../stepSession.js';

const app = vi.hoisted(() => ({ start: vi.fn(), directory: '', pick: vi.fn(), delay: vi.fn() }));
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: app.delay,
}));
vi.mock('../terraFrames.js', async importOriginal => {
  const frames = await importOriginal<typeof import('../terraFrames.js')>();
  return {
    ...frames,
    createTerraFrames: (current: () => boolean) =>
      frames.createTerraFrames(current, undefined, () => '58275342'),
  };
});
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@cindy/maker-core', () => ({
  LOCAL_AGENT_CLIENT: Symbol('local-agent-client'),
  assertSendDispatched: (result: { accepted: boolean }) => {
    if (!result.accepted) throw Error('not dispatched');
  },
}));
vi.mock('../../maker-host/index.js', () => ({
  getMaker: () => ({ startLocalAgentSession: app.start }),
}));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: () => app.directory }));
vi.mock('../../provider-group/runtime.js', () => ({
  getProviderGroupRemoteClient: () => ({ pick: app.pick }),
  getProviderGroupRouter: () => ({ pick: app.pick }),
  getProviderGroupApplicationLoad: () => ({ track: () => () => {} }),
}));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'here' }));

const route = {
  model: 'gpt-6.3-astra',
  agentKind: 'codex',
  providerId: 'openai',
  agentDeviceId: 'share:00000000-0000-4000-8000-000000000001',
} as const;

const frame = Buffer.from([255, 216, 255, 217]);
const send = vi.fn();
const steer = vi.fn();
const close = vi.fn();
let deliver: (event: AgentEvent) => void;
beforeEach(async () => {
  vi.clearAllMocks();
  app.directory = await mkdtemp(join(tmpdir(), 'cindy-vision-'));
  app.start.mockResolvedValue({
    getStatus: () => 'active',
    hasRecyclableProjectResourceDrift: () => false,
    setInteractionListener: vi.fn(),
    onEvent: (listener: typeof deliver) => {
      deliver = listener;
      return () => {};
    },
    onStatusChange: vi.fn(),
    beginTurnContinuationWait: () => null,
    getObservedCurrentTurnTerminal: () => ({ kind: 'completed' }),
    send,
    steer,
    close,
  });
});
afterEach(async () => {
  await rm(app.directory, { recursive: true, force: true });
});

async function mcp(method: string, params?: unknown, authorized = true) {
  const bridge = app.start.mock.calls.at(-1)![1][LOCAL_AGENT_CLIENT];
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (authorized ? bridge.token : 'incorrect'),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) return { status: response.status };
  return await response.json() as { result?: unknown, error?: { code: number } };
}

const requestFrame = () => mcp('tools/call', { name: 'request_frame', arguments: {} });
const terraRoute = { ...route, model: 'gpt-6.1-terra' };

async function images() {
  return Promise.all(['#fff', '#111'].map(background =>
    sharp({ create: { width: 512, height: 200, channels: 3, background } }).png().toBuffer()));
}

const click = {
  action: 'click', x: 48, y: 60, label: '公告', risk: 'routine', observation: '可见公告按钮',
};
const submit = (frameId: string, overrides = {}) =>
  mcp('tools/call', { name: 'submit_step', arguments: { ...click, frameId, ...overrides } });

it('applies the advertised lighter effort only to target tracking', async () => {
  const run = createSessionVision(terraRoute, new AbortController().signal, () => true, true, true, 'low');
  try {
    run.prepareTracking();
    await vi.waitFor(() => expect(app.start).toHaveBeenCalledOnce());
    expect(app.start.mock.calls[0][1]).toMatchObject({ effort: 'low', model: terraRoute.model });
    expect(send).not.toHaveBeenCalled();
  } finally {
    await run.close();
  }
});

it('overlaps one empty tracking session with startup, then waits for the same runtime to send', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true);
  const handle = await app.start.getMockImplementation()!();
  const gate = Promise.withResolvers<typeof handle>();
  app.start.mockReturnValueOnce(gate.promise);
  try {
    run.prepareTracking();
    run.prepareTracking();
    await vi.waitFor(() => expect(app.start).toHaveBeenCalledOnce());
    expect(app.start.mock.calls[0][1].effort).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
    send.mockResolvedValueOnce({ accepted: true });
    const answer = run.start('test', frame, signal, vi.fn());
    expect(send).not.toHaveBeenCalled();
    gate.resolve(handle);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"stop"}' } } as AgentEvent);
    await expect(answer).resolves.toBe('{"action":"stop"}');
    expect(app.start).toHaveBeenCalledOnce();
  } finally {
    gate.resolve(handle);
    await run.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

it('cancels a waiting first frame immediately and closes a late tracking runtime without sending', async () => {
  const parent = new AbortController();
  const turn = new AbortController();
  const run = createSessionVision(terraRoute, parent.signal, () => true, true, true);
  const handle = await app.start.getMockImplementation()!();
  const gate = Promise.withResolvers<typeof handle>();
  app.start.mockReturnValueOnce(gate.promise);
  try {
    run.prepareTracking();
    await vi.waitFor(() => expect(app.start).toHaveBeenCalledOnce());
    const answer = run.start('test', frame, turn.signal, vi.fn());
    turn.abort(Error('CANCELLED'));
    await expect(answer).rejects.toThrow('CANCELLED');
    await run.close();
    gate.resolve(handle);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
  } finally {
    gate.resolve(handle);
    await run.close();
  }
});

it('handles a failed early connection before a frame arrives and does not open a second session', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true);
  app.start.mockRejectedValueOnce(Error('private failure'));
  try {
    run.prepareTracking();
    await vi.waitFor(() => expect(app.start).toHaveBeenCalledOnce());
    await expect(run.start('test', frame, signal, vi.fn())).rejects.toThrow('CINDY_TEST_VISION_FAILED');
    expect(send).not.toHaveBeenCalled();
    expect(app.start).toHaveBeenCalledOnce();
  } finally {
    await run.close();
  }
});

it('retries only an unsent tracking open with a fresh bridge and bounded backoff', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true, 'low');
  app.start.mockRejectedValueOnce(Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]'))
    .mockRejectedValueOnce(Object.assign(Error('lost socket'), { code: 'ECONNRESET' }));
  send.mockResolvedValueOnce({ accepted: true });
  try {
    run.prepareTracking();
    const answer = run.start('test', frame, signal, vi.fn());
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(app.start).toHaveBeenCalledTimes(3);
    expect(app.delay.mock.calls[0][0]).toBeGreaterThanOrEqual(2000);
    expect(app.delay.mock.calls[0][0]).toBeLessThanOrEqual(2300);
    expect(app.delay.mock.calls[1][0]).toBe(1500);
    const bridges = app.start.mock.calls.map(c => c[1][LOCAL_AGENT_CLIENT]);
    expect(new Set(bridges.map(b => b.token)).size).toBe(3);
    for (const call of app.start.mock.calls) expect(call[1]).toMatchObject({ model: terraRoute.model, effort: 'low' });
    for (const bridge of bridges.slice(0, -1)) {
      if (bridge.url !== bridges.at(-1).url) await expect(fetch(bridge.url)).rejects.toThrow();
    }
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"stop"}' } } as AgentEvent);
    await expect(answer).resolves.toBe('{"action":"stop"}');
    expect(run.resetTracking()).toBe(false);
  } finally {
    await run.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

it.each(['REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED', 'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_ACCOUNT_CHANGED', 'SESSION_CHANGED', 'LOCAL_AGENT_FAILED', 'AUTH_REQUIRED'])(
  'does not retry a terminal open error %s', async code => {
    const signal = new AbortController().signal;
    const run = createSessionVision(terraRoute, signal, () => true, true, true);
    app.start.mockRejectedValueOnce(Object.assign(Error('detail'), { code }));
    await expect(run.start('test', frame, signal, vi.fn())).rejects.toThrow('CINDY_TEST_VISION_FAILED');
    expect(app.start).toHaveBeenCalledOnce();
    expect(app.delay).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it.each([
  { code: 'REMOTE_AGENT_BUSY', waits: [2000, 5000, 12000, 20000], jitter: 300 },
  { code: 'REMOTE_AGENT_LINK_BUSY', waits: [500, 1500], jitter: 0 },
  { code: 'ECONNRESET', waits: [500, 1500], jitter: 0 },
])('bounds backoff and staggers starts only for capacity errors ($code)', async ({ code, waits, jitter }) => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true);
  app.start.mockRejectedValue(Object.assign(Error('connection'), { code }));
  run.prepareTracking();
  await expect(run.start('test', frame, signal, vi.fn())).rejects.toThrow(
    code === 'REMOTE_AGENT_BUSY' ? 'CINDY_TEST_TERRA_BUSY' : 'CINDY_TEST_VISION_FAILED',
  );
  expect(app.start).toHaveBeenCalledTimes(waits.length + 1);
  expect(app.delay).toHaveBeenCalledTimes(waits.length);
  for (const [index, ms] of waits.entries()) {
    const [actual, , options] = app.delay.mock.calls[index];
    expect(actual).toBeGreaterThanOrEqual(ms);
    expect(actual).toBeLessThanOrEqual(ms + jitter);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
  expect(send).not.toHaveBeenCalled();
});

it.each(['cancel', 'stale'])('checks scope during tracking backoff on %s', async mode => {
  let current = true;
  const controller = new AbortController();
  const run = createSessionVision(terraRoute, controller.signal, () => current, true, true);
  app.start.mockRejectedValueOnce(Error('[REMOTE_AGENT_LINK_BUSY]'));
  app.delay.mockImplementationOnce(() => {
    if (mode === 'cancel') controller.abort();
    else current = false;
  });
  await expect(run.start('test', frame, controller.signal, vi.fn())).rejects.toThrow();
  expect(app.start).toHaveBeenCalledOnce();
  expect(app.delay).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it('never retries transport errors after send', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true);
  send.mockRejectedValueOnce(Object.assign(Error('send lost'), { code: 'ECONNRESET' }));
  await expect(run.start('test', frame, signal, vi.fn())).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  expect(app.start).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(app.delay).not.toHaveBeenCalled();
  expect(run.resetTracking()).toBe(false);
});

it('does not prepare a stale, cancelled, or non-tracking session', async () => {
  const controller = new AbortController();
  const runs = [
    createSessionVision(terraRoute, controller.signal, () => false, true, true),
    createSessionVision(terraRoute, controller.signal, () => true, true, false),
    createSessionVision(terraRoute, AbortSignal.abort(), () => true, true, true),
  ];
  for (const run of runs) run.prepareTracking();
  await Promise.all(runs.map(run => run.close()));
  expect(app.start).not.toHaveBeenCalled();
});

it('limits tracking to one normalized target and one read-only verification in the same turn', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true, true);
  const [original, changed] = await images();
  let code = 12345677;
  const steps = createStepSession(run, signal, run.terra!.metrics, () => String(++code), undefined, true, true);
  const next = (frame: Buffer, remaining: number) => steps.invoke(
    '检查窗口\n' + JSON.stringify({ goal: '接近拱门', width: 512, height: 200, remaining }), frame, signal,
  );
  send.mockResolvedValueOnce({ accepted: true });
  steer.mockResolvedValueOnce({ accepted: true });
  const first = next(original, 1);
  const target = { action: 'target', left: 100, right: 200, top: 50, bottom: 300, footX: 500, footY: 900,
    label: '拱门', observation: '空地', risk: 'routine' };
  const propose = (frameId: string, extra = {}) =>
    mcp('tools/call', { name: 'submit_step', arguments: { ...target, frameId, ...extra } });
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await expect(mcp('tools/list')).resolves.toMatchObject({ result: { tools: [{
      name: 'submit_step', inputSchema: { additionalProperties: false, properties: {
        action: { enum: ['target'] }, footX: { type: 'integer', minimum: 0, maximum: 1000 },
      } },
    }] } });
    for (const extra of [{ ms: 20 }, { left: 201 }, { footY: 1001 }, { bottom: 10.1 }])
      await expect(propose('12345678', extra)).resolves.toMatchObject({ result: { isError: true } });
    const ack = propose('12345678');
    expect(JSON.parse(await first)).toEqual(target);
    const final = next(changed, 0);
    await expect(ack).resolves.toMatchObject({ result: { isError: false } });
    await expect(propose('12345679')).resolves.toMatchObject({ result: { isError: true } });
    const result = '{"action":"done","observation":"到达","frameId":"12345679"}';
    deliver({ type: 'done', data: { status: 'completed', result } } as AgentEvent);
    expect(JSON.parse(await final)).toEqual({ action: 'done', observation: '到达' });
    expect(send).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledOnce();
    expect(run.terra!.metrics.confirmed).toBe(2);
  } finally {
    steps.close();
    await run.close();
    await first.catch(() => {});
  }
});

it('reuses a verified tracking runtime only when explicitly reset between completed turns', async () => {
  const parent = new AbortController();
  const signal = parent.signal;
  let current = true;
  const run = createSessionVision(terraRoute, signal, () => current, true, true);
  const [original, changed] = await images();
  const target = { action: 'target', left: 100, right: 200, top: 50, bottom: 300, footX: 500, footY: 900,
    label: 'arch', observation: 'clear', risk: 'routine' };
  let code = 12345677;
  expect(run.resetTracking()).toBe(false);
  try {
    for (let turn = 1; turn <= 2; turn++) {
      const steps = createStepSession(run, signal, run.terra!.metrics, () => String(++code), undefined, true, true);
      const next = (frame: Buffer, remaining: number) => steps.invoke(
        'test\n' + JSON.stringify({ goal: 'arch', width: 512, height: 200, remaining }), frame, signal,
      );
      send.mockResolvedValueOnce({ accepted: true });
      steer.mockResolvedValueOnce({ accepted: true });
      const first = next(original, 1);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(turn));
      const ack = mcp('tools/call', { name: 'submit_step', arguments: { ...target, frameId: String(code) } });
      expect(JSON.parse(await first)).toEqual(target);
      expect(run.resetTracking()).toBe(false);
      const final = next(changed, 0);
      await expect(ack).resolves.toMatchObject({ result: { isError: false } });
      expect(run.resetTracking()).toBe(false);
      const result = JSON.stringify({ action: 'done', observation: 'arrived', frameId: String(code) });
      deliver({ type: 'done', data: { status: 'completed', result } } as AgentEvent);
      expect(JSON.parse(await final)).toEqual({ action: 'done', observation: 'arrived' });
      steps.close();
      if (turn === 1) {
        current = false;
        expect(run.resetTracking()).toBe(false);
        current = true;
        expect(run.resetTracking()).toBe(true);
        expect(run.resetTracking()).toBe(false);
      }
    }
    expect(app.start).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledTimes(2);
    parent.abort();
    expect(run.resetTracking()).toBe(false);
  } finally {
    await run.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

it('exposes only one bounded move per new image in gamepad sessions', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true, true);
  const [original, changed] = await images();
  let code = 12345677;
  const steps = createStepSession(run, signal, run.terra!.metrics, () => String(++code), undefined, true);
  const next = (frame: Buffer, remaining: number) => steps.invoke(
    '检查窗口\n' + JSON.stringify({ goal: '走进屋内', width: 512, height: 200, remaining }), frame, signal,
  );
  send.mockResolvedValueOnce({ accepted: true });
  steer.mockResolvedValueOnce({ accepted: true });
  const first = next(original, 1);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await expect(mcp('tools/list')).resolves.toMatchObject({ result: { tools: [{
      name: 'submit_step', inputSchema: { additionalProperties: false, properties: {
        action: { enum: ['move'] }, x: { minimum: -100, maximum: 100 }, ms: { minimum: 100, maximum: 1800 },
      } },
    }] } });
    const move = { action: 'move', x: -80, y: 0, ms: 100 };
    for (const invalid of [{}, { ...move, ms: 1801 }, { ...move, x: 0 }, { ...move, y: 101 }])
      await expect(submit('12345678', invalid)).resolves.toMatchObject({ result: { isError: true } });
    const ack = submit('12345678', move);
    expect(JSON.parse(await first)).toEqual({ ...click, ...move });
    const final = next(changed, 0);
    await expect(ack).resolves.toMatchObject({ result: { isError: false } });
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"done","frameId":"12345679"}' } } as AgentEvent);
    await expect(final).resolves.toBe('{"action":"done"}');
    expect(send).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledOnce();
    expect(run.terra!.metrics.confirmed).toBe(2);
  } finally {
    steps.close();
    await run.close();
    await first.catch(() => {});
  }
});

it('keeps two proposals and three verified screenshots in the same isolated Terra turn', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true);
  const [original, changed] = await images();
  let code = 12345677;
  const steps = createStepSession(run, signal, run.terra!.metrics, () => String(++code));
  const next = (frame: Buffer, remaining: number) => steps.invoke(
    '检查窗口\n' + JSON.stringify({ goal: '打开并关闭公告', width: 512, height: 200, remaining }), frame, signal,
  );
  const received: Buffer[] = [];
  const capture = async ({ content }: { content: { path: string }[] }) => {
    received.push(await readFile(content[1].path));
    return { accepted: true };
  };
  send.mockImplementationOnce(capture);
  steer.mockImplementationOnce(capture).mockImplementationOnce(capture);
  const first = next(original, 2);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(app.start.mock.calls[0][1][LOCAL_AGENT_CLIENT].hostToolsOnly).toBe(true);
    await expect(mcp('tools/list')).resolves.toMatchObject({ result: { tools: [{
      name: 'submit_step', inputSchema: { additionalProperties: false, properties: {
        action: { enum: ['click'] }, risk: { enum: ['routine'] }, frameId: { pattern: '^[0-9]{8}$' },
      } },
    }] } });
    await expect(requestFrame()).resolves.toMatchObject({ result: { isError: true } });
    for (const invalid of [{ risk: 'unsafe' }, { action: 'done' }, { x: 0.5 }, { extra: true }, { label: '' }])
      await expect(submit('12345678', invalid)).resolves.toMatchObject({ result: { isError: true } });
    await expect(run.steer('late', changed, signal)).rejects.toThrow('CINDY_TEST_VISION_FAILED');
    const firstAck = submit('12345678');
    expect(JSON.parse(await first)).toEqual(click);
    await expect(submit('12345678')).resolves.toMatchObject({ result: { isError: true } });
    expect(steer).not.toHaveBeenCalled();
    const second = next(changed, 1);
    await expect(firstAck).resolves.toMatchObject({ result: { isError: false } });
    const secondAck = submit('12345679', { label: '关闭' });
    expect(JSON.parse(await second)).toEqual({ ...click, label: '关闭' });
    const final = next(original, 0);
    await expect(secondAck).resolves.toMatchObject({ result: { isError: false } });
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"done","frameId":"12345680"}' } } as AgentEvent);
    await expect(final).resolves.toBe('{"action":"done"}');
    expect(app.start).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledTimes(2);
    for (const [request] of [...send.mock.calls, ...steer.mock.calls]) {
      expect(request.content[0].text).not.toMatch(/123456(?:78|79|80)/);
      expect(request.content[1].mimeType).toBe('image/jpeg');
    }
    expect(received).toHaveLength(3);
    for (const image of received) expect(await sharp(image).metadata()).toMatchObject({ width: 512, height: 260 });
    expect(run.terra!.metrics).toEqual({ sent: 3, accepted: 3, confirmed: 3, stale: 0 });
    await expect(run.steer('late', changed, signal)).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  } finally {
    steps.close();
    await run.close();
    await first.catch(() => {});
  }
  for (const [request] of [...send.mock.calls, ...steer.mock.calls]) {
    await expect(access(request.content[1].path)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('rejects a proposal acknowledgement with no delivered frame and cannot start steps on Astra', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true);
  const onStep = vi.fn().mockResolvedValue(undefined);
  send.mockResolvedValueOnce({ accepted: true });
  const answer = run.start('inspect', frame, signal, onStep);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await expect(submit('12345678')).resolves.toMatchObject({ result: { isError: true } });
    expect(onStep).toHaveBeenCalledOnce();
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"stop"}' } } as AgentEvent);
    await expect(answer).resolves.toBe('{"action":"stop"}');
    const astra = createSessionVision(route, signal, () => true);
    await expect(astra.start('inspect', frame, signal, onStep)).rejects.toThrow('CINDY_TEST_VISION_FAILED');
    expect(app.start).toHaveBeenCalledOnce();
  } finally {
    await run.close();
    await answer.catch(() => {});
  }
});

it('cancels a blocked continuous update without acknowledging or replaying the click', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const run = createSessionVision(terraRoute, signal, () => true);
  const blocked = Promise.withResolvers<void>();
  steer.mockReturnValueOnce(blocked.promise);
  send.mockResolvedValueOnce({ accepted: true });
  const onStep = vi.fn(() => run.steer('next', frame, signal));
  const answer = run.start('inspect', frame, signal, onStep);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const ack = submit('12345678').then(reply => reply, () => 'closed');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    controller.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
    await expect(ack).resolves.toBe('closed');
    expect(close).toHaveBeenCalledOnce();
    expect(onStep).toHaveBeenCalledOnce();
  } finally {
    blocked.resolve();
    await run.close();
    await answer.catch(() => {});
  }
});

it('steers the open Terra turn on request and rejects an answer without the new image code', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true);
  const [original, changed] = await images();
  let update = '';
  send.mockResolvedValueOnce({ accepted: true });
  steer.mockImplementationOnce(async ({ content }) => {
    update = content[1].path;
    expect(content[1].mimeType).toBe('image/jpeg');
    expect(await sharp(await readFile(update)).metadata()).toMatchObject({width:512, height:260});
  });
  const answer = run.invoke('watch', original, signal, undefined, vi.fn());
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    run.terra?.pushFrame(changed);
    expect(steer).not.toHaveBeenCalled();
    await expect(requestFrame()).resolves.toMatchObject({ result: { isError: false } });
    expect(run.terra?.metrics.accepted).toBe(1);
    deliver({ type:'done', data:{status:'completed',result:'{"action":"done","frameId":"00000000"}'} } as AgentEvent);
    await expect(answer).rejects.toThrow('CINDY_TEST_TERRA_STALE');
    expect(run.terra?.pushFrame(changed)).toBe(false);
    expect(run.terra?.metrics).toEqual({sent:1,accepted:1,confirmed:0,stale:1});
    expect(app.start).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledTimes(1);
  } finally {
    await run.close();
    await answer.catch(() => {});
  }
  await expect(access(update)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('exposes only a read-only, empty request on streaming turns and never reveals the code in text', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true);
  const [original, latest] = await images();
  const observe = vi.fn();
  const instruction = '你是黑盒测试员。仅返回严格 JSON，无代码块、额外字段或工具调用。检查画面。';
  send.mockResolvedValue({ accepted: true });
  const answer = run.invoke(instruction, original, signal, undefined, observe);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const message = send.mock.calls[0][0].content[0].text;
    expect(message).toContain('request_frame');
    expect(message).not.toContain('或工具调用');
    const bridge = app.start.mock.calls[0][1][LOCAL_AGENT_CLIENT];
    expect(bridge.hostToolsOnly).toBe(true);
    await expect(mcp('tools/list', {}, false)).resolves.toMatchObject({ status: 403 });
    await expect(mcp('tools/list')).resolves.toMatchObject({
      result: { tools: [{
        name: 'request_frame',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false },
      }] },
    });
    run.terra?.pushFrame(original);
    run.terra?.pushFrame(latest);
    for (const params of [
      { name: 'click', arguments: {} },
      { name: 'request_frame', arguments: { x: 5 } },
      { name: 'request_frame', arguments: [] },
    ]) {
      await expect(mcp('tools/call', params)).resolves.toMatchObject({ result: { isError: true } });
    }
    expect(steer).not.toHaveBeenCalled();
    const ack = await requestFrame();
    expect(ack).toMatchObject({ result: { isError: false, content: [{ type: 'text' }] } });
    expect(JSON.stringify([ack, message, steer.mock.calls[0][0].content[0].text])).not.toContain('58275342');
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"done","frameId":"58275342"}' } } as AgentEvent);
    await expect(answer).resolves.toBe('{"action":"done"}');
    expect(observe).toHaveBeenCalledWith(latest, expect.any(Number));
    await expect(requestFrame()).resolves.toMatchObject({ result: { isError: true } });
    expect(steer).toHaveBeenCalledOnce();
    const next = run.invoke('inspect', original, signal);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(app.start).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    await expect(mcp('tools/list')).resolves.toMatchObject({ result: { tools: [] } });
    await expect(requestFrame()).resolves.toMatchObject({ error: { code: -32601 } });
    deliver({ type: 'done', data: { status: 'completed', result: 'ok' } } as AgentEvent);
    await expect(next).resolves.toBe('ok');
  } finally {
    await run.close();
    await answer.catch(() => {});
  }
});

it.each(['missing', 'duplicate', 'steer failed'])('rejects %s refresh without replaying', async mode => {
  const signal = new AbortController().signal;
  const run = createSessionVision(terraRoute, signal, () => true);
  const [original, changed] = await images();
  send.mockResolvedValueOnce({ accepted: true });
  if (mode === 'steer failed') steer.mockRejectedValueOnce(Error('private failure'));
  const answer = run.invoke('watch', original, signal, undefined, vi.fn());
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    if (mode !== 'missing') run.terra?.pushFrame(changed);
    if (mode === 'duplicate') await expect(requestFrame()).resolves.toMatchObject({ result: { isError: false } });
    const ack = await requestFrame();
    expect(ack).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(ack)).not.toContain('private failure');
    deliver({ type: 'done', data: { status: 'completed', result: '{"action":"done","frameId":"58275342"}' } } as AgentEvent);
    await expect(answer).rejects.toThrow('CINDY_TEST_VISION_FAILED');
    expect(steer).toHaveBeenCalledTimes(mode === 'missing' ? 0 : 1);
    expect(run.terra?.metrics.confirmed).toBe(0);
  } finally {
    await run.close();
    await answer.catch(() => {});
  }
});

it('revokes a pending frame request on cancellation and discards a late acknowledgement', async () => {
  const controller = new AbortController();
  const turn = new AbortController();
  const run = createSessionVision(terraRoute, controller.signal, () => true);
  const [original, changed] = await images();
  const observe = vi.fn();
  const pending = Promise.withResolvers<void>();
  send.mockResolvedValueOnce({ accepted: true });
  steer.mockReturnValueOnce(pending.promise);
  const answer = run.invoke('watch', original, turn.signal, undefined, observe);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    run.terra?.pushFrame(changed);
    const ack = requestFrame().then(() => 'delivered', () => 'closed');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    turn.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
    pending.resolve();
    await expect(ack).resolves.toBe('closed');
    expect(observe).not.toHaveBeenCalled();
    expect(run.terra?.metrics).toEqual({ sent: 1, accepted: 0, confirmed: 0, stale: 0 });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    pending.resolve();
    await run.close();
    await answer.catch(() => {});
  }
});

it('sends the original frame through the pinned tool-free share and cleans up the image', async () => {
  let file = '';
  let bytes: Buffer | undefined;
  send.mockImplementationOnce(async ({ content }) => {
    file = content[1].path;
    bytes = await readFile(file);
    deliver({
      type: 'done',
      data: { status: 'completed', result: '  {"action":"stop"}  ' },
    } as AgentEvent);
    return { accepted: true };
  });
  await expect(
    sessionVision(route, 'inspect', frame, new AbortController().signal, () => true),
  ).resolves.toBe('{"action":"stop"}');
  expect(app.pick).not.toHaveBeenCalled();
  expect(app.start).toHaveBeenCalledTimes(1);
  const [engine, opts] = app.start.mock.calls[0];
  expect(engine).toBe(route.agentKind);
  expect(opts).toMatchObject({
    providerId: route.providerId,
    model: route.model,
    makerMemoryEnabled: false,
  });
  expect(opts[LOCAL_AGENT_CLIENT]).toMatchObject({
    agentDeviceId: route.agentDeviceId,
    hostToolsOnly: true,
  });
  expect(send.mock.calls[0][0].content).toMatchObject([
    { type: 'text', text: 'inspect' },
    { type: 'image', mimeType: 'image/jpeg', pathOrigin: 'desktop-host' },
  ]);
  expect(bytes).toEqual(frame);
  expect(close).toHaveBeenCalledTimes(1);
  await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('discards partial results from a failed turn without replaying the request', async () => {
  send.mockImplementationOnce(async () => {
    deliver({
      type: 'done',
      data: { status: 'failed', result: '{"action":"click"}' },
    } as AgentEvent);
    return { accepted: true };
  });
  await expect(
    sessionVision(route, 'inspect', frame, new AbortController().signal, () => true),
  ).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  expect(send).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it('delivers the earlier thumbnail and then the full frame in one turn and releases both files', async () => {
  const signal = new AbortController().signal;
  const run = createSessionVision(route, signal, () => true);
  const previous = Buffer.from([255, 216, 1, 255, 217]);
  const files: string[] = [];
  const bytes: Buffer[] = [];
  send.mockImplementationOnce(async ({ content }) => {
    for (const part of content) {
      if (part.type !== 'image') continue;
      files.push(part.path);
      bytes.push(await readFile(part.path));
    }
    deliver({ type: 'done', data: { status: 'completed', result: 'stop' } } as AgentEvent);
    return { accepted: true };
  });
  await expect(run.invoke('inspect', frame, signal, previous)).resolves.toBe('stop');
  await run.close();
  expect(send).toHaveBeenCalledTimes(1);
  expect(bytes).toEqual([previous, frame]);
  for (const file of files) await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('closes a cancelled turn and refuses a stale owner before opening a session', async () => {
  const controller = new AbortController();
  await expect(
    sessionVision(route, 'inspect', frame, controller.signal, () => false),
  ).rejects.toThrow('SESSION_CHANGED');
  expect(app.start).not.toHaveBeenCalled();
  send.mockImplementationOnce(async () => {
    controller.abort();
    return { accepted: true };
  });
  await expect(
    sessionVision(route, 'inspect', frame, controller.signal, () => true),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(close).toHaveBeenCalledTimes(1);
});

it('keeps one tool-free session for sequential screenshots and isolates subsequent runs', async () => {
  const controller = new AbortController();
  const next = () => createSessionVision(route, controller.signal, () => true);
  const run = next();
  const paths: string[] = [];
  for (const result of ['first', 'second', 'new-run']) {
    send.mockImplementationOnce(async ({ content }) => {
      paths.push(content[1].path);
      deliver({ type: 'done', data: { status: 'completed', result } } as AgentEvent);
      return { accepted: true };
    });
  }
  const firstTurn = new AbortController();
  await expect(run.invoke('one', frame, firstTurn.signal)).resolves.toBe('first');
  firstTurn.abort();
  await expect(run.invoke('two', frame, controller.signal)).resolves.toBe('second');
  expect(app.start).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await Promise.all([run.close(), run.close()]);
  expect(close).toHaveBeenCalledTimes(1);
  await expect(run.invoke('again', frame, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  const another = next();
  await expect(another.invoke('three', frame, controller.signal)).resolves.toBe('new-run');
  expect(app.start).toHaveBeenCalledTimes(2);
  expect(app.start.mock.calls[0][1].sessionId).not.toEqual(app.start.mock.calls[1][1].sessionId);
  controller.abort();
  await another.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(new Set(paths).size).toBe(3);
  for (const p of paths) await expect(access(p)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('stops the live session before dispatching a new frame after owner invalidation', async () => {
  const signal = new AbortController().signal;
  let current = true;
  const run = createSessionVision(route, signal, () => current);
  send.mockImplementationOnce(async () => {
    deliver({ type: 'done', data: { status: 'completed', result: 'ok' } } as AgentEvent);
    return { accepted: true };
  });
  await run.invoke('one', frame, signal);
  current = false;
  await expect(run.invoke('two', frame, signal)).rejects.toThrow('SESSION_CHANGED');
  expect(send).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it('refuses concurrent frames and closes the run on turn cancellation without replay', async () => {
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  const turn = new AbortController();
  const run = createSessionVision(route, controller.signal, () => true);
  send.mockImplementationOnce(async () => {
    entered.resolve();
    return { accepted: true };
  });
  const first = run.invoke('one', frame, turn.signal);
  await entered.promise;
  await expect(run.invoke('two', frame, controller.signal)).rejects.toThrow(
    'CINDY_TEST_VISION_BUSY',
  );
  turn.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});
