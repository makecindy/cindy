import { beforeAll, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createStepSession } from '../stepSession.js';

type Transport = Parameters<typeof createStepSession>[0];
const click = { action: 'click', x: 159, y: 79, label: '公告', observation: '公告可见', risk: 'routine' };
const context = { goal: '检查公告', width: 160, height: 80, remaining: 1, rules: { stopWhen: '异常' } };
const prompt = (options = {}) => '你是黑盒测试员。仅返回严格 JSON，无代码块、额外字段或工具调用。禁止支付。存在风险时停止。\n' +
  JSON.stringify({ ...context, ...options });
const failed = 'CINDY_TEST_VISION_FAILED';
let image: Buffer;
beforeAll(async () => {
  image = await sharp({ create: { width: 160, height: 80, channels: 3, background: 'red' } }).png().toBuffer();
});

function fixture(stamp?: () => string, stepKeys?: string[], gamepad = false, tracking = false) {
  const parent = new AbortController();
  const final = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<Parameters<Transport['start']>[3]>();
  const start = vi.fn<Transport['start']>((_text, _jpeg, _signal, onStep) => {
    ready.resolve(onStep);
    return final.promise;
  });
  const steer = vi.fn<Transport['steer']>().mockResolvedValue(undefined);
  const metrics = { sent: 0, accepted: 0, confirmed: 0, stale: 0 };
  let id = 12345677;
  const run = createStepSession({ start, steer }, parent.signal, metrics, stamp ?? (() => String(++id)), stepKeys, gamepad, tracking);
  const invoke = (options = {}, signal = parent.signal) => run.invoke(prompt(options), image, signal);
  return { parent, final, ready: ready.promise, start, steer, metrics, run, invoke };
}

it('preserves capacity exhaustion before the first target without advancing the controller', async () => {
  const t = fixture(undefined, undefined, true, true);
  const answer = t.invoke();
  await t.ready;
  t.final.reject(Error('CINDY_TEST_TERRA_BUSY'));
  await expect(answer).rejects.toThrow('CINDY_TEST_TERRA_BUSY');
  expect(t.metrics.confirmed).toBe(0);
  expect(t.steer).not.toHaveBeenCalled();
});

const key = { action: 'key', key: 'W', label: '前进', observation: '道路可见', risk: 'routine' };

const move = { action: 'move', x: -100, y: 100, ms: 1800, risk: 'routine', label: '移动', observation: '空地' };
const target = {
  action: 'target', left: 180, top: 80, right: 400, bottom: 500, footX: 510, footY: 950,
  label: '拱门', observation: '前方空地', risk: 'routine',
};

it.each([
  move, click, key, { ...target, left: -1 }, { ...target, right: 180 }, { ...target, top: 501 },
  { ...target, footX: 1001 }, { ...target, footY: 1.5 }, { ...target, ms: 120 }, { ...target, footY: undefined },
  { ...target, frameId: '00000000' }, { ...target, risk: 'review' },
])('rejects invalid tracking proposal %#', async proposal => {
  const t = fixture(undefined, undefined, true, true);
  const result = expect(t.invoke()).rejects.toThrow(failed);
  const submit = await t.ready;
  await expect(submit({ frameId: '12345678', ...proposal })).rejects.toThrow();
  await result;
  expect(t.metrics.confirmed).toBe(0);
});

it('requires a fresh final frame and rejects repeated targets even if budget remains', async () => {
  expect(() => fixture(undefined, undefined, false, true)).toThrow(failed);
  for (const mode of ['repeated', 'stale', 'missing', 'no-evidence']) {
    const t = fixture(undefined, undefined, true, true);
    const first = t.invoke({ goal: '接近拱门' });
    const submit = await t.ready;
    const ack = submit({ ...target, frameId: '12345678' });
    expect(JSON.parse(await first)).toEqual(target);
    expect(t.start.mock.calls[0][0]).toContain('接近拱门');
    expect(t.start.mock.calls[0][0]).not.toContain('左摇杆');
    const final = expect(t.invoke({ remaining: 1 })).rejects.toThrow(failed);
    await ack;
    expect(t.steer.mock.calls[0][0]).toContain('只读验收');
    if (mode === 'repeated') await expect(submit({ ...target, frameId: '12345679' })).rejects.toThrow(failed);
    else t.final.resolve(JSON.stringify({ action: 'done', observation: mode === 'no-evidence' ? '' : '到达',
      frameId: mode === 'missing' ? undefined : mode === 'stale' ? '12345678' : '12345679' }));
    await final;
    expect(t.metrics.confirmed).toBe(1);
  }
});

it('allows refusal but never success before the final tracking frame', async () => {
  for (const action of ['stop', 'done']) {
    const t = fixture(undefined, undefined, true, true);
    const first = t.invoke();
    await t.ready;
    t.final.resolve(JSON.stringify({ action, observation: '无法辨认', frameId: '12345678' }));
    if (action === 'stop') expect(JSON.parse(await first).action).toBe('stop');
    else await expect(first).rejects.toThrow(failed);
    expect(t.metrics.confirmed).toBe(0);
  }
});

it('reduces only gamepad images and keeps the verification footer at full height', async () => {
  const frame = await sharp({ create: { width: 1152, height: 888, channels: 3, background: 'orange' } })
    .png().toBuffer();
  for (const gamepad of [true, false]) {
    const t = fixture(undefined, undefined, gamepad);
    const result = t.run.invoke(prompt({ width: 1152, height: 888 }), frame, t.parent.signal);
    await t.ready;
    const encoded = t.start.mock.calls[0][1];
    expect(await sharp(encoded).metadata()).toMatchObject(gamepad
      ? { width: 768, height: 652 } : { width: 1152, height: 948 });
    const { channels } = await sharp(encoded).extract({ left: 0, top: gamepad ? 592 : 888,
      width: gamepad ? 768 : 1152, height: 60 }).png().toBuffer().then(b => sharp(b).stats());
    expect(channels[0].max).toBeGreaterThan(220);
    expect(channels[0].min).toBeLessThan(20);
    t.final.resolve('{"action":"done","frameId":"12345678","observation":"checked"}');
    await expect(result).resolves.toContain('done');
  }
});

it('keeps the joystick in one verified multi-frame turn', async () => {
  const t = fixture(undefined, undefined, true);
  const first = t.invoke();
  const submit = await t.ready;
  expect(t.start.mock.calls[0][0]).toContain('左摇杆');
  const ack = submit({ ...move, frameId: '12345678' });
  expect(JSON.parse(await first)).toEqual(move);
  const final = t.invoke({ remaining: 0 });
  await ack;
  expect(t.steer.mock.calls[0][0]).toContain('剩余移动次数 0');
  t.final.resolve('{"action":"done","observation":"已到达","frameId":"12345679"}');
  expect(JSON.parse(await final).action).toBe('done');
  expect(t.start).toHaveBeenCalledOnce();
  expect(t.metrics).toEqual({ sent: 2, accepted: 2, confirmed: 2, stale: 0 });
  expect(() => fixture(undefined, ['A'], true)).toThrow(failed);
});
it.each([
  [click], [key], [{ ...move, x: 101 }], [{ ...move, ms: 99 }], [{ ...move, ms: 1801 }],
  [{ ...move, x: 0, y: 0 }], [{ ...move, y: 0.5 }], [{ ...move, ms: 300.1 }], [{ ...move, extra: 2 }],
  [{ ...move, frameId: '00000000' }], [{ ...move, risk: 'review' }],
])('rejects non-current or invalid joystick proposal #%#', async proposal => {
  const t = fixture(undefined, undefined, true);
  const result = expect(t.invoke()).rejects.toThrow(failed);
  const submit = await t.ready;
  await expect(submit({ frameId: '12345678', ...proposal })).rejects.toThrow();
  await result;
  expect(t.metrics.confirmed).toBe(0);
});

it('pins key choices, verifies each frame and requires explicit keyboard mode', async () => {
  const keys = ['W', 'S'];
  const t = fixture(undefined, keys);
  keys.push('B');
  const first = t.invoke({ remaining: 2 });
  const submit = await t.ready;
  expect(t.start.mock.calls[0][0]).toContain('["W","S"]');
  const waitFirst = submit({ ...key, frameId: '12345678' });
  expect(JSON.parse(await first)).toEqual(key);
  const second = t.invoke();
  await waitFirst;
  expect(t.steer.mock.calls[0][0]).toContain('剩余按键次数 1');
  const waitSecond = submit({ ...key, key: 'S', frameId: '12345679' });
  expect(JSON.parse(await second)).toEqual({ ...key, key: 'S' });
  const last = t.invoke({ remaining: 0 });
  await waitSecond;
  t.final.resolve('{"action":"done","frameId":"12345680","observation":"已返回"}');
  expect(JSON.parse(await last).action).toBe('done');
  expect(t.metrics).toEqual({ sent: 3, accepted: 3, confirmed: 3, stale: 0 });
  expect(t.start).toHaveBeenCalledOnce();
  for (const list of [[], ['w'], ['W', 'W'], ['Enter']]) expect(() => fixture(undefined, list)).toThrow(failed);
});

it.each([
  [click], [{ ...key, key: 'B' }], [{ ...key, key: 'w' }], [{ ...key, key: ['W'] }],
  [{ ...key, holdMs: 10 }], [{ ...key, modifiers: [] }], [{ ...key, risk: 'review' }],
])('rejects unauthorized input in keyboard mode #%#', async proposal => {
  const t = fixture(undefined, ['W']);
  const result = expect(t.invoke()).rejects.toThrow(failed);
  const submit = await t.ready;
  await expect(submit({ ...proposal, frameId: '12345678' })).rejects.toThrow(failed);
  await result;
  expect(t.metrics.confirmed).toBe(0);
});

it('does not acknowledge stale keyboard proposals or resume cancelled requests', async () => {
  const t = fixture(undefined, ['Tab', 'Escape']);
  const result = expect(t.invoke()).rejects.toThrow(failed);
  const submit = await t.ready;
  await expect(submit({ ...key, key: 'Tab', frameId: '00000000' })).rejects.toThrow('CINDY_TEST_TERRA_STALE');
  await result;
  expect(t.metrics.stale).toBe(1);
  const cancelled = fixture(undefined, ['M']);
  const first = cancelled.invoke();
  const send = await cancelled.ready;
  const waiting = expect(send({ ...key, key: 'M', frameId: '12345678' })).rejects.toThrow(failed);
  await first;
  cancelled.parent.abort();
  await waiting;
  expect(cancelled.steer).not.toHaveBeenCalled();
});

it('suspends the proposal until a new screenshot arrives, then verifies only that frame', async () => {
  const t = fixture();
  const first = t.invoke();
  await expect(t.invoke()).rejects.toThrow('CINDY_TEST_VISION_BUSY');
  const submit = await t.ready;
  const [text, jpeg, signal] = t.start.mock.calls[0];
  expect(text).toContain('禁止支付');
  expect(text).toContain('submit_step');
  expect(text).not.toContain('额外字段或工具调用');
  expect(text).not.toContain('12345678');
  expect(JSON.parse(text.split('\n')[1])).toEqual(context);
  expect(await sharp(jpeg).metadata()).toMatchObject({ width: 400, height: 140, format: 'jpeg' });
  const ack = vi.fn();
  const waiting = submit({ ...click, frameId: '12345678' }).then(ack);
  expect(JSON.parse(await first)).toEqual(click);
  expect(ack).not.toHaveBeenCalled();
  const result = t.invoke({ remaining: 0, previousProposal: 'discarded' });
  await waiting;
  expect(t.steer).toHaveBeenCalledOnce();
  expect(t.steer.mock.calls[0][0]).toContain('未执行');
  expect(t.steer.mock.calls[0][0]).not.toContain('12345679');
  t.final.resolve('{"action":"done","frameId":"12345679","observation":"已关闭"}');
  expect(JSON.parse(await result)).toEqual({ action: 'done', observation: '已关闭' });
  expect(t.metrics).toEqual({ sent: 2, accepted: 2, confirmed: 2, stale: 0 });
  expect(signal.aborted).toBe(true);
  t.run.close();
  await expect(t.invoke()).rejects.toThrow('CINDY_TEST_VISION_BUSY');
  await expect(submit({ ...click, frameId: '12345679' })).rejects.toThrow(failed);
  expect(t.start).toHaveBeenCalledOnce();
});

it('accepts an immediate stop without crediting visual verification', async () => {
  const t = fixture();
  t.final.resolve('{"action":"stop"}');
  await expect(t.invoke()).resolves.toBe('{"action":"stop"}');
  expect(t.metrics).toEqual({ sent: 1, accepted: 1, confirmed: 0, stale: 0 });
  expect(t.steer).not.toHaveBeenCalled();
});

it.each([
  ['stale frame', { frameId: '00000000' }, 1],
  ['padded column', { x: 160 }, 1],
  ['footer', { y: 80 }, 1],
  ['negative coordinate', { x: -1 }, 1],
  ['fractional coordinate', { y: 12.5 }, 1],
  ['out of clicks', {}, 0],
  ['unsafe', { risk: 'review' }, 1],
  ['extra argument', { key: 'Space' }, 1],
  ['empty label', { label: ' ' }, 1],
  ['missing evidence', { observation: undefined }, 1],
  ['wrong action', { action: 'done' }, 1],
] as const)('stops before returning a proposal for %s', async (reason, overrides, remaining) => {
  const t = fixture();
  const result = expect(t.invoke({ remaining })).rejects.toThrow(failed);
  const submit = await t.ready;
  const stale = reason === 'stale frame';
  await expect(submit({ ...click, frameId: '12345678', ...overrides }))
    .rejects.toThrow(stale ? 'CINDY_TEST_TERRA_STALE' : failed);
  await result;
  expect(t.metrics).toEqual({ sent: 1, accepted: 1, confirmed: 0, stale: stale ? 1 : 0 });
  expect(t.steer).not.toHaveBeenCalled();
});

it.each([
  'invalid JSON', 'null', '[]', '{"action":["done"],"frameId":"12345678"}',
  '{"action":"done","frameId":"12345678","x":12}', '{"action":"stop","observation":123}',
  '{"action":"click","frameId":"12345678"}', '{"action":"done","frameId":"11111111"}',
  '{"action":"done"}', '{"action":"stop"}' + ' '.repeat(8192),
])('rejects malformed or unverified final data #%#', async raw => {
  const t = fixture();
  t.final.resolve(raw);
  await expect(t.invoke()).rejects.toThrow(failed);
  expect(t.metrics.confirmed).toBe(0);
  expect(t.start.mock.calls[0][2].aborted).toBe(true);
});

it('rejects invalid input locally before opening the model', async () => {
  for (const [text, frame, expected] of [
    ['test\nsensitive invalid JSON', image, failed], [prompt({ remaining: 1.5 }), image, failed],
    [prompt({ remaining: 101 }), image, failed], [prompt({ width: 161 }), image, 'WINDOW_RESIZED'],
    [prompt(), Buffer.from('not an image'), failed], [prompt(), Buffer.alloc(0), 'CINDY_TEST_VISION_SIZE'],
  ] as const) {
    const t = fixture();
    await expect(t.run.invoke(text, frame, t.parent.signal)).rejects.toThrow(expected);
    expect(t.start).not.toHaveBeenCalled();
    expect(t.metrics.sent).toBe(0);
  }
});

it('never acknowledges a reused frame identifier', async () => {
  const t = fixture(() => '12345678');
  const result = t.invoke();
  const submit = await t.ready;
  const waiting = expect(submit({ ...click, frameId: '12345678' })).rejects.toThrow(failed);
  await result;
  await expect(t.invoke()).rejects.toThrow(failed);
  await waiting;
  expect(t.steer).not.toHaveBeenCalled();
});

it('cancels a stalled transport even if it ignores the frame signal and finishes later', async () => {
  const t = fixture();
  const cancel = new AbortController();
  const stalled = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  t.steer.mockImplementationOnce(() => {
    started.resolve();
    return stalled.promise;
  });
  const first = t.invoke();
  const submit = await t.ready;
  const waiting = expect(submit({ ...click, frameId: '12345678' })).rejects.toThrow(failed);
  await first;
  const second = t.invoke({ remaining: 0 }, cancel.signal);
  await started.promise;
  cancel.abort();
  await expect(second).rejects.toMatchObject({ name: 'AbortError' });
  await waiting;
  stalled.resolve();
  t.final.resolve('{"action":"done","frameId":"12345679"}');
  await expect(t.invoke()).rejects.toThrow('CINDY_TEST_VISION_BUSY');
  expect(t.metrics).toEqual({ sent: 2, accepted: 1, confirmed: 1, stale: 0 });
});

it('rejects a pending answer when the owning test is cancelled', async () => {
  const t = fixture();
  const result = t.invoke();
  const submit = await t.ready;
  t.parent.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await expect(submit({ ...click, frameId: '12345678' })).rejects.toThrow(failed);
  expect(t.metrics.confirmed).toBe(0);
});
