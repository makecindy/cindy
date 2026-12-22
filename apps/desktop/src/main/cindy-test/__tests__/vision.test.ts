import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createSharedVisionRun, invokeSharedVision } from '../vision.js';

const fallback = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
vi.mock('../sessionVision.js', () => ({ sessionVision: fallback, createSessionVision: create }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock('../../cindy-evaluate/remoteDecisions.js', () => ({ callRemoteDecisions: invoke }));

it.each([
  ['win32', 'gpt-6.1-terra', true, true],
  ['win32', 'gpt-6.1-terra', false, false],
  ['win32', 'gpt-6.3-astra', true, false],
  ['darwin', 'gpt-6.1-terra', true, false],
] as const)('selects continuous vision only for opted-in shared Terra on Windows (%s, %s, %s)', async (platform, model, enabled, active) => {
  const route = { model, agentKind: 'codex' as const, providerId: 'openai', agentDeviceId: 'share:demo' };
  const frame = await sharp({ create: { width: 512, height: 200, channels: 3, background: 'green' } }).png().toBuffer();
  const signal = new AbortController().signal;
  const start = vi.fn().mockResolvedValue('{"action":"stop"}');
  const fallback = vi.fn().mockResolvedValue('old mode');
  const close = vi.fn();
  const metrics = { sent: 0, accepted: 0, confirmed: 0, stale: 0 };
  create.mockReturnValueOnce({ signal, start, steer: vi.fn(), invoke: fallback, close, terra: { metrics } });
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    const run = createSharedVisionRun(route, signal, () => true, enabled);
    const prompt = 'test\n' + JSON.stringify({ goal: 'check', width: 512, height: 200, remaining: 1 });
    await expect(run.invoke(prompt, frame, signal)).resolves.toBe(active ? '{"action":"stop"}' : 'old mode');
    expect(start).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(fallback).toHaveBeenCalledTimes(active ? 0 : 1);
    expect(metrics.sent).toBe(active ? 1 : 0);
    await run.close();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(process, 'platform', original);
    create.mockClear();
  }
});

it('prepares only the authorized Windows tracking runtime before its first frame', async () => {
  const route = { model: 'gpt-6.1-terra', agentKind: 'codex' as const, providerId: 'openai', agentDeviceId: 'share:demo' };
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  try {
    for (const [tracking, current, aborted] of [
      [true, true, false], [true, false, false], [true, true, true], [false, true, false],
    ]) {
      const signal = aborted ? AbortSignal.abort() : new AbortController().signal;
      const prepareTracking = vi.fn();
      const start = vi.fn();
      create.mockReturnValueOnce({ signal, start, steer: vi.fn(), prepareTracking, close: vi.fn(), terra: { metrics: {} } });
      const run = createSharedVisionRun(route, signal, () => current, true, true, tracking);
      expect(prepareTracking).toHaveBeenCalledTimes(tracking && current && !aborted ? 1 : 0);
      expect(start).not.toHaveBeenCalled();
      await run.close();
    }
  } finally {
    Object.defineProperty(process, 'platform', original);
    create.mockClear();
  }
});

it('refuses gamepad mode without continuous shared Terra on Windows', () => {
  const signal = new AbortController().signal;
  const route = { model: 'gpt-6.1-terra', agentKind: 'codex' as const, providerId: 'openai', agentDeviceId: 'share:demo' };
  expect(() => createSharedVisionRun(route, signal, () => true, true, false, true)).toThrow('CINDY_TEST_VISION_FAILED');
  expect(() => createSharedVisionRun(route, signal, () => true, false, true)).toThrow('CINDY_TEST_VISION_FAILED');
  expect(() => createSharedVisionRun({ ...route, model: 'gpt-6.3-astra' }, signal, () => true, true, true))
    .toThrow('CINDY_TEST_VISION_FAILED');
});

it('preserves the selected remote device and visual coordinates, refuses a different model', async () => {
  const route = {
    model: 'gpt-6.3-astra',
    agentDeviceId: 'device-demo',
    providerId: 'openai',
    agentKind: 'codex',
  } as const;
  const frame = await sharp({
    create: { width: 320, height: 240, channels: 3, background: 'green' },
  })
    .png()
    .toBuffer();
  const result = {
    ok: true,
    model: route.model,
    provider_id: route.providerId,
    agent_device_id: route.agentDeviceId,
    answers: { cindyTestVision: { text: '{"action":"stop"}' } },
  };
  invoke.mockResolvedValueOnce(result).mockResolvedValueOnce({ ...result, model: 'other' });
  const run = () =>
    invokeSharedVision(route, 'test', frame, new AbortController().signal, () => true);
  expect(await run()).toBe(result.answers.cindyTestVision.text);
  const payload = invoke.mock.calls[0][0];
  expect(payload).toMatchObject({
    agentDeviceId: route.agentDeviceId,
    modelId: route.model,
    providerId: route.providerId,
    cindyTestVision: true,
  });
  expect(await sharp(Buffer.from(payload.state.image.data, 'base64')).metadata()).toMatchObject({
    width: 320,
    height: 240,
  });
  await expect(run()).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  invoke.mockRejectedValueOnce(Error('TIMEOUT'));
  await expect(run()).rejects.toThrow('TIMEOUT');
  expect(fallback).not.toHaveBeenCalled();
  invoke.mockRejectedValueOnce(Error('CINDY_TEST_VISION_UNAVAILABLE'));
  fallback.mockResolvedValueOnce('stop');
  expect(await run()).toBe('stop');
  expect(fallback).toHaveBeenCalledTimes(1);
});

it('sends the original image directly through the chosen shared session', async () => {
  const route = {
    model: 'gpt-6.3-astra',
    agentDeviceId: 'share:demo',
    providerId: 'openai',
    agentKind: 'codex',
  } as const;
  const frame = await sharp({
    create: { width: 320, height: 240, channels: 3, background: 'green' },
  })
    .png()
    .toBuffer();
  const signal = new AbortController().signal;
  const current = () => true;
  invoke.mockClear();
  fallback.mockResolvedValueOnce('ok');
  expect(await invokeSharedVision(route, 'test', frame, signal, current)).toBe('ok');
  expect(fallback).toHaveBeenCalledWith(route, 'test', frame, signal, current);
  expect(invoke).not.toHaveBeenCalled();
});

it('binds shared screenshots to one immutable route for a single run', async () => {
  const route = {
    model: 'gpt-6.1-terra',
    agentDeviceId: 'share:demo',
    providerId: 'openai',
    agentKind: 'codex' as const,
  };
  const frame = await sharp({
    create: { width: 32, height: 24, channels: 3, background: 'green' },
  })
    .png()
    .toBuffer();
  const { signal } = new AbortController();
  const current = () => true;
  const call = vi.fn().mockResolvedValueOnce('one').mockResolvedValueOnce('two');
  const close = vi.fn().mockResolvedValue(undefined);
  create.mockReturnValueOnce({ invoke: call, close, signal });
  invoke.mockClear();
  const run = createSharedVisionRun(route, signal, current);
  route.model = 'switched';
  route.agentDeviceId = 'switched';
  const first = run.invoke('first', frame, signal);
  await expect(run.invoke('parallel', frame, signal)).rejects.toThrow('CINDY_TEST_VISION_BUSY');
  expect(await first).toBe('one');
  expect(await run.invoke('second', frame, signal)).toBe('two');
  await run.close();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    model: 'gpt-6.1-terra',
    agentDeviceId: 'share:demo',
  });
  expect(call.mock.calls.map(([prompt]) => prompt)).toEqual(['first', 'second']);
  expect(invoke).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it('adds a bounded prior sample only when it differs and matches the current geometry', async () => {
  const route = {
    model: 'gpt-6.1-terra',
    agentDeviceId: 'share:demo',
    providerId: 'openai',
    agentKind: 'codex' as const,
  };
  const image = (background: string, width = 800) =>
    sharp({ create: { width, height: 400, channels: 3, background } })
      .png()
      .toBuffer();
  const [frame, previous, resized] = await Promise.all([
    image('white'),
    image('black'),
    image('black', 600),
  ]);
  const { signal } = new AbortController();
  const call = vi.fn().mockResolvedValue('ok');
  create.mockReturnValueOnce({ invoke: call, close: vi.fn(), signal });
  const run = createSharedVisionRun(route, signal, () => true);
  for (const sample of [
    previous,
    frame,
    resized,
    Buffer.from('invalid'),
    Buffer.alloc(8 * 1024 * 1024 + 1),
  ]) {
    await run.invoke('next', frame, signal, sample);
  }
  await run.close();
  expect(call).toHaveBeenCalledTimes(5);
  expect(call.mock.calls.every(([, current]) => current === frame)).toBe(true);
  const preview = call.mock.calls[0][3];
  expect(preview.length).toBeLessThanOrEqual(96 * 1024);
  expect(await sharp(preview).metadata()).toMatchObject({
    format: 'jpeg',
    width: 384,
    height: 192,
  });
  expect(call.mock.calls.slice(1).every((args) => args.length === 3)).toBe(true);
});
