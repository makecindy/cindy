import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeChatServer, type ChatSocket } from '@/chat/chatServerSubscription';
const actorId = '00000000-0000-4000-8000-000000000001';
type MockSocket = ChatSocket & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
const sockets: MockSocket[] = [];
function socket(): MockSocket {
  const ws = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
    send: vi.fn(), close: vi.fn(() => ws.onclose?.({} as CloseEvent)) } as ChatSocket & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  sockets.push(ws); return ws;
}
const receive = async (ws: ChatSocket, data: unknown) => {
  ws.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  for (let tick = 0; tick < 8; tick++) await Promise.resolve();
};
let stop = () => {};
it('acknowledges only after the changed projection is persisted and closes on a failed write', async () => {
  let finish!: () => void;
  const changed = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope: `actor:${actorId}`, cursor: '0' }), changed, unavailable: vi.fn() });
  await Promise.resolve(); const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId }); ws.send.mockClear();
  await receive(ws, { type: 'changes', scope: `actor:${actorId}`, cursor: '1', changes: [] });
  expect(ws.send).not.toHaveBeenCalled();
  finish(); for (let tick = 0; tick < 8; tick++) await Promise.resolve();
  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'ack', scope: `actor:${actorId}`, cursor: '1' }));
  changed.mockRejectedValueOnce(new Error('storage full')); ws.send.mockClear();
  await receive(ws, { type: 'changes', scope: `actor:${actorId}`, cursor: '2', changes: [] });
  expect(ws.send).not.toHaveBeenCalled(); expect(ws.close).toHaveBeenCalled();
});
it('waits for reset state before resubscribing and ignores completion after disposal', async () => {
  let finish!: () => void;
  const reset = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope: `actor:${actorId}`, cursor: '0' }), changed: vi.fn(), unavailable: vi.fn(), reset });
  await Promise.resolve(); const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await receive(ws, { type: 'scope_error', scope: `actor:${actorId}`, error: { code: 'RESET_REQUIRED', details: { head: '50' } } });
  expect(reset).toHaveBeenCalledOnce();
  expect(ws.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${actorId}`, after: '50' }));
  stop(); finish(); await Promise.resolve(); await Promise.resolve();
  expect(ws.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${actorId}`, after: '50' }));
});
afterEach(() => { stop(); sockets.length = 0; vi.useRealTimers(); vi.restoreAllMocks(); });
it('authenticates inside the socket, acknowledges string cursors and reconnects without replaying writes', async () => {
  vi.useFakeTimers(); const changed = vi.fn(); const token = vi.fn(async () => 'fixture-token');
  const ready = vi.fn(async () => ({ scope: `actor:${actorId}`, cursor: '9007199254740993' }));
  const create = vi.fn(socket);
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token, current: () => true, socket: create, ready, changed, unavailable: vi.fn() });
  await Promise.resolve(); const first = sockets[0]; first.onopen?.({} as Event);
  expect(create).toHaveBeenCalledWith('wss://chat.example.invalid/v1/ws');
  expect(first.send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth', token: 'fixture-token' }));
  await receive(first, { type: 'ready', actorId });
  await receive(first, { type: 'changes', scope: `actor:${actorId}`, cursor: '9007199254740994', changes: [] });
  expect(changed).toHaveBeenCalledOnce();
  expect(first.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'ack', scope: `actor:${actorId}`, cursor: '9007199254740994' }));
  first.close(); await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(2); expect(token).toHaveBeenCalledTimes(2);
  await receive(sockets[1], { type: 'ready', actorId }); expect(ready).toHaveBeenCalledTimes(2);
});
it('recovers reset cursors and stops revoked scopes instead of retrying membership indefinitely', async () => {
  vi.useFakeTimers(); const changed = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope: `actor:${actorId}`, cursor: '0' }), changed, unavailable: vi.fn() });
  await Promise.resolve(); const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await receive(ws, { type: 'scope_error', scope: `actor:${actorId}`, error: { code: 'RESET_REQUIRED', details: { head: '50' } } });
  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${actorId}`, after: '50' }));
  await receive(ws, { type: 'scope_error', scope: `actor:${actorId}`, error: { code: 'NOT_MEMBER' } });
  await vi.advanceTimersByTimeAsync(60000); expect(sockets).toHaveLength(1); expect(changed).toHaveBeenCalledTimes(2);
});
it('does not authenticate or reconnect after owner change or disposal', async () => {
  let resolve!: (token: string) => void; let current = true;
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: () => new Promise(r => { resolve = r; }), current: () => current,
    socket, ready: vi.fn(), changed: vi.fn(), unavailable: vi.fn() });
  current = false; resolve('old-owner'); await Promise.resolve(); expect(sockets).toHaveLength(0);
});

it('subscribes focused history and the human account scope together, forwarding personal state events', async () => {
  const changed = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true, socket,
    ready: async () => [{ scope: 'conversation:room', cursor: '9' }, { scope: `actor:${actorId}`, cursor: '10' }], changed, unavailable: vi.fn() });
  await Promise.resolve(); const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: 'conversation:room', after: '9' }));
  const changes = [{ type: 'conversation.list.changed', data: { conversationId: actorId, hidden: true, revision: 3 } }];
  await receive(ws, { type: 'changes', scope: `actor:${actorId}`, cursor: '11', changes });
  expect(changed).toHaveBeenCalledWith(changes);
});

it('acknowledges owner work hints without reloading, but still reloads mixed batches', async () => {
  const changed = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope: `actor:${actorId}`, cursor: '0' }), changed, unavailable: vi.fn() });
  await Promise.resolve(); const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  const hint = { type: 'work.available', entityId: actorId, data: { work: [{ botId: actorId, conversationId: actorId }] } };
  await receive(ws, { type: 'changes', scope: `actor:${actorId}`, cursor: '1', changes: [hint] });
  expect(changed).not.toHaveBeenCalled();
  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'ack', scope: `actor:${actorId}`, cursor: '1' }));
  const mixed = [hint, { type: 'notice.created', entityId: actorId, data: {} }];
  await receive(ws, { type: 'changes', scope: `actor:${actorId}`, cursor: '2', changes: mixed });
  expect(changed).toHaveBeenCalledWith(mixed);
});

it.each([
  [7_000, 7_000],
  [31 * 86_400_000, 600_000],
])('forwards contiguous cursors and reconnects after the bounded retry delay (%i ms)', async (requestedMs, waitMs) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-26T04:00:00.000Z'));
  const frames: Array<{ scope: string; cursor: string; subscribedAfter?: string }> = [];
  const onReceive = vi.fn(async (frame: { scope: string; cursor: string; subscribedAfter?: string }) => {
    frames.push({ scope: frame.scope, cursor: frame.cursor, subscribedAfter: frame.subscribedAfter });
  });
  stop = subscribeChatServer({
    baseUrl: 'https://chat.example.invalid',
    token: async () => 'fixture',
    current: () => true,
    socket,
    ready: async () => ({ scope: 'conversation:room', cursor: '10' }),
    changed: vi.fn(),
    receive: onReceive,
    unavailable: vi.fn(),
  });
  await Promise.resolve();
  const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await receive(ws, { type: 'changes', scope: 'conversation:room', cursor: '11', changes: [{ type: 'message.created', data: {} }] });
  await receive(ws, { type: 'changes', scope: 'conversation:room', cursor: '12', changes: [{ type: 'message.created', data: {} }] });
  expect(frames).toEqual([
    { scope: 'conversation:room', cursor: '11', subscribedAfter: '10' },
    { scope: 'conversation:room', cursor: '12', subscribedAfter: '11' },
  ]);
  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'ack', scope: 'conversation:room', cursor: '12' }));

  onReceive.mockRejectedValueOnce(Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + requestedMs }));
  ws.send.mockClear();
  await receive(ws, { type: 'changes', scope: 'conversation:room', cursor: '13', changes: [{ type: 'message.created', data: {} }] });
  expect(ws.send).not.toHaveBeenCalled();
  expect(ws.close).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(waitMs - 1);
  expect(sockets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sockets).toHaveLength(2);
});

it.each(['NOT_MEMBER', 'RESET_REQUIRED'])('ignores late %s after background disposal', async code => {
  let finish!: () => void;
  const changed = () => new Promise<void>(resolve => { finish = resolve; });
  const unavailable = vi.fn();
  const reset = vi.fn(async () => {});
  const scope = `actor:${actorId}`;
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope, cursor: '0' }), changed, unavailable, reset });
  await Promise.resolve();
  const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await receive(ws, { type: 'scope_error', scope, error: { code, details: { head: '50' } } });
  stop();
  finish();
  await Promise.resolve();
  expect(unavailable).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
});

it('keeps the replacement socket subscribed when an old scope error finishes after reconnect', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const changed = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const unavailable = vi.fn();
  const scope = 'conversation:room';
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope, cursor: '0' }), changed, unavailable });
  await Promise.resolve();
  await receive(sockets[0], { type: 'ready', actorId });
  await receive(sockets[0], { type: 'scope_error', scope, error: { code: 'NOT_MEMBER' } });
  sockets[0].close();
  await vi.advanceTimersByTimeAsync(1000);
  await receive(sockets[1], { type: 'ready', actorId });
  finish();
  await Promise.resolve();
  await receive(sockets[1], { type: 'changes', scope, cursor: '1', changes: [] });
  expect(unavailable).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledTimes(2);
  expect(sockets[1].send.mock.calls).toEqual([
    [JSON.stringify({ type: 'subscribe', scope, after: '0' })],
    [JSON.stringify({ type: 'ack', scope, cursor: '1' })],
  ]);
});

it('ignores duplicate ready frames on the same socket before and after initialization', async () => {
  let finish!: () => void;
  const scope = `actor:${actorId}`;
  const ready = vi.fn(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { scope, cursor: '10' };
  });
  const available = vi.fn(), changed = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready, changed, unavailable: vi.fn(), available });
  await Promise.resolve();
  const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await receive(ws, { type: 'ready', actorId });
  expect(ready).toHaveBeenCalledOnce();
  finish();
  await receive(ws, { type: 'changes', scope, cursor: '11', changes: [] });
  await receive(ws, { type: 'ready', actorId });
  expect(ready).toHaveBeenCalledOnce();
  expect(available).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  expect(ws.send.mock.calls).toEqual([
    [JSON.stringify({ type: 'subscribe', scope, after: '10' })],
    [JSON.stringify({ type: 'ack', scope, cursor: '11' })],
  ]);
});

it('bounds hung detail initialization, retries and rejects the late old completion', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  let finish!: () => void;
  let firstCurrent!: () => boolean;
  const scope = `actor:${actorId}`;
  const ready = vi.fn(async (_actor: string, current: () => boolean) => {
    if (ready.mock.calls.length === 1) {
      firstCurrent = current;
      await new Promise<void>(resolve => { finish = resolve; });
      return { scope, cursor: '1' };
    }
    return { scope, cursor: '2' };
  });
  const available = vi.fn(), unavailable = vi.fn(), connecting = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready, readyTimeoutMs: 120_000, changed: vi.fn(), unavailable, available, connecting });
  await Promise.resolve();
  const first = sockets[0];
  await receive(first, { type: 'ready', actorId });
  await vi.advanceTimersByTimeAsync(119_999);
  expect(first.close).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(1);
  expect(available).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(first.close).toHaveBeenCalledOnce();
  expect(firstCurrent()).toBe(false);
  expect(unavailable).toHaveBeenLastCalledWith('retrying');
  await vi.advanceTimersByTimeAsync(999);
  expect(sockets).toHaveLength(1);
  expect(connecting).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(sockets).toHaveLength(2);
  expect(connecting).toHaveBeenCalledTimes(2);
  await receive(sockets[1], { type: 'ready', actorId });
  expect(sockets[1].send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'subscribe', scope, after: '2' }));
  finish();
  await Promise.resolve();
  await Promise.resolve();
  expect(first.send).not.toHaveBeenCalled();
  expect(available).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sockets[1].close).not.toHaveBeenCalled();
});

it('does not let a superseded ready completion clear a replacement socket initialization deadline', async () => {
  vi.useFakeTimers();
  const finishes: Array<() => void> = [];
  const currentChecks: Array<() => boolean> = [];
  const ready = vi.fn(async (_actor: string, current: () => boolean) => {
    currentChecks.push(current);
    await new Promise<void>(resolve => { finishes.push(resolve); });
    return { scope: `actor:${actorId}`, cursor: '1' };
  });
  const available = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready, readyTimeoutMs: 120_000, changed: vi.fn(), unavailable: vi.fn(), available });
  await Promise.resolve();
  const first = sockets[0];
  await receive(first, { type: 'ready', actorId });
  first.close();
  await vi.advanceTimersByTimeAsync(1000);
  const second = sockets[1];
  await receive(second, { type: 'ready', actorId });
  finishes[0]();
  await Promise.resolve();
  await Promise.resolve();
  expect(first.send).not.toHaveBeenCalled();
  expect(currentChecks.map(check => check())).toEqual([false, true]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(second.close).toHaveBeenCalledOnce();
  expect(currentChecks[1]()).toBe(false);
  finishes[1]();
  await Promise.resolve();
  expect(available).not.toHaveBeenCalled();
});

it('preserves unbounded-by-default ready initialization for existing roster callers', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const scope = `actor:${actorId}`;
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => { await new Promise<void>(resolve => { finish = resolve; }); return { scope, cursor: '1' }; },
    changed: vi.fn(), unavailable: vi.fn() });
  await Promise.resolve();
  const ws = sockets[0];
  await receive(ws, { type: 'ready', actorId });
  await vi.advanceTimersByTimeAsync(150_000);
  expect(ws.close).not.toHaveBeenCalled();
  finish();
  await Promise.resolve();
  await Promise.resolve();
  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'subscribe', scope, after: '1' }));
});
it('reports terminal scope failure without another connecting attempt', async () => {
  vi.useFakeTimers();
  const unavailable = vi.fn(), connecting = vi.fn();
  const scope = `actor:${actorId}`;
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready: async () => ({ scope, cursor: '1' }), changed: vi.fn(), unavailable, connecting });
  await Promise.resolve();
  await receive(sockets[0], { type: 'ready', actorId });
  await receive(sockets[0], { type: 'scope_error', scope, error: { code: 'NOT_MEMBER' } });
  expect(unavailable).toHaveBeenCalledWith('terminal');
  expect(connecting).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sockets).toHaveLength(1);
  expect(connecting).toHaveBeenCalledOnce();
});


it.each([1, 2, 3])('retries timed-out initialization when native close arrives late (socket state %i)', async readyState => {
  vi.useFakeTimers();
  const scope = `actor:${actorId}`;
  const ready = vi.fn(async () => {
    if (ready.mock.calls.length === 1) await new Promise<void>(() => {});
    return { scope, cursor: '2' };
  });
  const unavailable = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready, readyTimeoutMs: 120_000, changed: vi.fn(), unavailable });
  await Promise.resolve();
  const first = sockets[0];
  first.close.mockImplementationOnce(() => {});
  await receive(first, { type: 'ready', actorId });
  Object.defineProperty(first, 'readyState', { value: readyState });
  await vi.advanceTimersByTimeAsync(121_000);
  expect(sockets).toHaveLength(2);
  await receive(sockets[1], { type: 'ready', actorId });
  first.onclose?.({} as CloseEvent);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sockets).toHaveLength(2);
  expect(unavailable).toHaveBeenCalledTimes(1);
  expect(sockets[1].send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'subscribe', scope, after: '2' }));
});

it.each(['resolved', 'rejected'] as const)('retires a closing socket whose pending initialization %s before the deadline', async outcome => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const scope = `actor:${actorId}`;
  const ready = vi.fn(async () => {
    if (ready.mock.calls.length === 1) await new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    return { scope, cursor: '2' };
  });
  const unavailable = vi.fn();
  stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
    socket, ready, readyTimeoutMs: 120_000, changed: vi.fn(), unavailable });
  await Promise.resolve();
  const first = sockets[0];
  first.close.mockImplementationOnce(() => {});
  await receive(first, { type: 'ready', actorId });
  Object.defineProperty(first, 'readyState', { value: 2 });
  if (outcome === 'resolved') resolve();
  else reject(Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 60_000 }));
  const wait = outcome === 'resolved' ? 1000 : 60_000;
  await vi.advanceTimersByTimeAsync(wait - 1);
  expect(sockets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sockets).toHaveLength(2);
  expect(unavailable).toHaveBeenCalledOnce();
  expect(first.send).not.toHaveBeenCalled();
  await receive(sockets[1], { type: 'ready', actorId });
  first.onclose?.({} as CloseEvent);
  expect(unavailable).toHaveBeenCalledOnce();
  expect(sockets[1].send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'subscribe', scope, after: '2' }));
});

describe('reconnect pacing', () => {
  const scope = `actor:${actorId}`;
  const subscribe = (ready: () => Promise<{ scope: string; cursor: string }> = async () => ({ scope, cursor: '0' })) => {
    const dispose = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token: async () => 'fixture', current: () => true,
      socket, ready, changed: vi.fn(), unavailable: vi.fn() });
    stop = dispose;
    return dispose;
  };
  const drop = (ws: ChatSocket, code: number) => ws.onclose?.({ code } as CloseEvent);
  const reconnectsAfter = async (waitMs: number) => {
    const before = sockets.length;
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(before + 1);
  };
  const connected = async () => { await receive(sockets.at(-1)!, { type: 'ready', actorId }); };

  it.each([[0, 500], [1, 1_000]])('spreads an ordinary drop without making it slower (random %d)', async (random, waitMs) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await connected();
    await vi.advanceTimersByTimeAsync(30_000);
    drop(sockets[0], 1006);
    await reconnectsAfter(waitMs);
  });

  it.each([[0, 1_000], [0.5, 5_500], [1, 10_000]])('spreads a service restart over one to ten seconds (random %d)', async (random, waitMs) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await connected();
    await vi.advanceTimersByTimeAsync(30_000);
    drop(sockets[0], 1012);
    await reconnectsAfter(waitMs);
  });

  it.each([[9_999, 2_000], [10_000, 1_000]])('resets the backoff only after a stable connection (%d ms)', async (stableMs, waitMs) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    drop(sockets[0], 1006);
    await reconnectsAfter(1_000);
    await connected();
    await vi.advanceTimersByTimeAsync(stableMs);
    drop(sockets[1], 1006);
    await reconnectsAfter(waitMs);
  });

  it('does not count time spent initializing as stable', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    subscribe(() => new Promise(resolve => setTimeout(() => resolve({ scope, cursor: '0' }), 60_000)));
    await vi.advanceTimersByTimeAsync(0);
    drop(sockets[0], 1006);
    await reconnectsAfter(1_000);
    await connected();
    await vi.advanceTimersByTimeAsync(60_000);
    drop(sockets[1], 1006);
    await reconnectsAfter(2_000);
  });

  it('connects at once after returning to the foreground during a service restart wait', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const dispose = subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await connected();
    drop(sockets[0], 1012);
    await vi.advanceTimersByTimeAsync(2_000);
    dispose();
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
  });

  describe('when the close code arrives after the socket was retired', () => {
    const retire = async (cause: 'failed' | 'timed out', failure: object = { status: 503 }, random = 1) => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(random);
      let isCurrent = true, holdToken = false;
      const unavailable = vi.fn();
      const token = vi.fn(async () => { if (holdToken) await new Promise<void>(() => {}); return 'fixture'; });
      const ready = vi.fn(async () => {
        if (ready.mock.calls.length > 1) return { scope, cursor: '0' };
        if (cause === 'failed') throw Object.assign(new Error('UNAVAILABLE'), failure);
        return new Promise<never>(() => {});
      });
      stop = subscribeChatServer({ baseUrl: 'https://chat.example.invalid', token, current: () => isCurrent,
        socket, ready, readyTimeoutMs: 20_000, changed: vi.fn(), unavailable });
      await vi.advanceTimersByTimeAsync(0);
      const retired = sockets[0];
      retired.close.mockImplementation(() => {});
      await connected();
      if (cause === 'timed out') await vi.advanceTimersByTimeAsync(20_000);
      expect(retired.close).toHaveBeenCalledOnce();
      expect(unavailable).toHaveBeenCalledOnce();
      return { retired, token, unavailable, switchAccount: () => { isCurrent = false; }, holdToken: () => { holdToken = true; } };
    };

    it.each([['failed', 0, 1_000], ['failed', 1, 10_000], ['timed out', 0, 1_000], ['timed out', 1, 10_000]] as const)(
      'spreads the pending retry once after initialization %s (random %d)', async (cause, random, waitMs) => {
        const { retired, unavailable } = await retire(cause, undefined, random);
        await vi.advanceTimersByTimeAsync(100);
        drop(retired, 1012);
        await reconnectsAfter(waitMs);
        expect(unavailable).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sockets).toHaveLength(2);
        drop(sockets[1], 1006);
        await reconnectsAfter(random ? 2_000 : 1_000);
      });

    it.each([[60_000, 59_900], [5_000, 10_000]])('never reconnects before a Retry-After of %d ms', async (retryAfterMs, waitMs) => {
      vi.useFakeTimers();
      const { retired } = await retire('failed', { status: 503, retryAt: Date.now() + retryAfterMs });
      await vi.advanceTimersByTimeAsync(100);
      drop(retired, 1012);
      await reconnectsAfter(waitMs);
    });

    it.each([undefined, 1000, 1006])('keeps the pending retry for an ordinary close code (%s)', async code => {
      const { retired } = await retire('failed');
      await vi.advanceTimersByTimeAsync(100);
      retired.onclose?.({ code } as CloseEvent);
      await reconnectsAfter(900);
    });

    it('leaves a retry that has already started alone', async () => {
      const { retired, token, holdToken } = await retire('failed');
      holdToken();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(token).toHaveBeenCalledTimes(2);
      drop(retired, 1012);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(token).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(1);
    });

    it('does not disturb the replacement connection or its own retry', async () => {
      const { retired, unavailable } = await retire('failed');
      await reconnectsAfter(1_000);
      await connected();
      drop(retired, 1012);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(sockets).toHaveLength(2);
      expect(unavailable).toHaveBeenCalledOnce();
      drop(sockets[1], 1006);
      drop(retired, 1012);
      await reconnectsAfter(2_000);
    });

    it.each(['disposal', 'account switch'])('stays disconnected after %s', async reason => {
      const { retired, token, switchAccount } = await retire('failed');
      if (reason === 'disposal') stop(); else switchAccount();
      drop(retired, 1012);
      expect(vi.getTimerCount()).toBe(reason === 'disposal' ? 0 : 1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(token).toHaveBeenCalledOnce();
      expect(sockets).toHaveLength(1);
    });
  });
});
