import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createChatWorkPolling, createWorkRequestGate, WorkRequestDeferred, type WorkActor, type WorkAvailability } from '../chatWorkPolling.js';

const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
type Execution = { actor: string };
const errorInfo = (error: unknown) => error as { status?: number; retryAt?: number };
const cleanups: Array<() => void> = [];
function fixture(count = 2) {
  let active = true, probeEnabled = true, longIdle = true;
  let actorReads = 0;
  const actors: WorkActor[] = Array.from({ length: count }, (_, index) => ({ id: `actor-${index}`, busy: false, ready: true }));
  const gate = createWorkRequestGate(errorInfo);
  const probe = vi.fn(async (ids: string[]): Promise<WorkAvailability[]> => ids.map(botId => ({ botId, pending: false, enabled: true })));
  const claim = vi.fn(async (_id: string): Promise<Execution | null> => null);
  const scan = vi.fn(async (_id: string) => {});
  const accept = vi.fn((execution: Execution) => { actors.find(actor => actor.id === execution.actor)!.busy = true; });
  const empty = vi.fn(), disabled = vi.fn(), failed = vi.fn(), unnoticed = vi.fn();
  const poller = createChatWorkPolling({ current: () => active, actors: () => { actorReads++; return actors; }, gate, errorInfo,
    canProbe: () => probeEnabled, longIdle: () => longIdle, probe, claim, scan, unnoticed, accept, empty, disabled, failed });
  const timer = setInterval(poller.tick, 2000);
  cleanups.push(() => { clearInterval(timer); poller.dispose(); });
  return { actors, gate, probe, claim, scan, unnoticed, accept, empty, failed, poller, actorReads: () => actorReads,
    stop: () => { active = false; }, legacy: () => { probeEnabled = false; poller.reset(); },
    disconnect: () => { longIdle = false; poller.shortenIdle(); } };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-29T00:00:00Z')); });
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.useRealTimers(); });

const mention = (mentions: string[], extra = {}) => ({
  type: 'message.created',
  data: { message: { origin: 'bot', authorId: 'peer', author: { kind: 'bot' }, mentions, ...extra } },
});

it('remembers the mentioned room for a busy local companion when no work event arrives', async () => {
  const f = fixture(2);
  f.actors[0]!.busy = true;
  const noteBusyRoom = vi.fn();
  f.poller.recheckTeammateMentions([mention(['actor-0', 'remote']), mention(['actor-0'])], null, noteBusyRoom);
  expect(noteBusyRoom.mock.calls).toEqual([['actor-0']]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.scan.mock.calls).toEqual([['actor-0']]);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.accept).not.toHaveBeenCalled();
});

it('shortens long idle only for the mentioned companion and still requires server work', async () => {
  const f = fixture(2);
  await vi.advanceTimersByTimeAsync(90_000);
  f.probe.mockClear();
  const onBusy = vi.fn();
  for (let i = 0; i < 50; i++) f.poller.recheckTeammateMentions([mention(['actor-1'])], null, onBusy);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.probe.mock.calls).toEqual([[['actor-1']]]);
  expect(f.claim).not.toHaveBeenCalled();
  expect(onBusy).not.toHaveBeenCalled();

  f.probe.mockResolvedValueOnce([{ botId: 'actor-1', enabled: true, pending: true }]);
  f.claim.mockResolvedValueOnce({ actor: 'actor-1' });
  f.poller.recheckTeammateMentions([mention(['actor-1'])], null, onBusy);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.claim.mock.calls).toEqual([['actor-1']]);
  expect(f.accept).toHaveBeenCalledWith({ actor: 'actor-1' });
});

it('preserves a mention arriving during a stale empty probe and respects the request gate', async () => {
  const f = fixture(1);
  await vi.advanceTimersByTimeAsync(90_000);
  const pending = deferred<WorkAvailability[]>();
  f.probe.mockClear().mockReturnValueOnce(pending.promise);
  const check = () => f.poller.recheckTeammateMentions([mention(['actor-0'])], null, vi.fn());
  check();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.probe).toHaveBeenCalledOnce();
  check();
  const release = f.gate.hold();
  pending.resolve([{ botId: 'actor-0', enabled: true, pending: false }]);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(f.probe).toHaveBeenCalledOnce();
  release();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(f.claim).not.toHaveBeenCalled();
});

it('does not turn a mention into a direct claim on a legacy server', async () => {
  const f = fixture(1);
  f.legacy();
  await vi.advanceTimersByTimeAsync(90_000);
  f.claim.mockClear();
  f.poller.recheckTeammateMentions([mention(['actor-0'])], null, vi.fn());
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.claim).not.toHaveBeenCalled();
});

it('ignores broadcasts, edits, other identities, and companions with an explicit queue event', () => {
  const f = fixture(3);
  for (const actor of f.actors) actor.busy = true;
  const onBusy = vi.fn();
  f.poller.recheckTeammateMentions([
    mention(['actor-0'], { mentionAudience: 'bots' }),
    mention(['actor-0'], { origin: 'user', author: { kind: 'human' } }),
    mention(['actor-0'], { authorId: 'actor-0' }),
    mention(['actor-0'], { deleted: true }),
    mention(['actor-0'], { maskAttribution: {} }),
    mention(['actor-0'], { actingFor: {} }),
    { ...mention(['actor-0']), type: 'message.updated' },
    mention(['actor-1', 'actor-2', 'remote']),
    { type: 'execution.changed', data: { status: 'queued', botId: 'actor-1' } },
  ], 'actor-2', onBusy);
  expect(onBusy).not.toHaveBeenCalled();
});

it('indexes each probe response once without reusing the index across probes', async () => {
  const f = fixture(128);
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.probe).toHaveBeenCalledOnce();
  expect(f.actorReads()).toBe(3);

  f.poller.reset();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(f.actorReads()).toBe(5);
});

it('uses actor state at probe completion after readiness, busy state, removal, and wake changes', async () => {
  const f = fixture(5), read = deferred<WorkAvailability[]>();
  f.probe.mockReturnValueOnce(read.promise);
  f.poller.tick();
  expect(f.probe).toHaveBeenCalledOnce();

  f.actors[0]!.ready = false;
  Object.assign(f.actors[1]!, { busy: true, probeWhileBusy: true });
  f.actors.splice(2, 1);
  f.poller.wake(['actor-3']);
  read.resolve(f.actors.map(actor => ({ botId: actor.id, pending: true, enabled: true }))
    .concat({ botId: 'actor-2', pending: true, enabled: true }, { botId: 'actor-3', pending: true, enabled: true }));
  await vi.advanceTimersByTimeAsync(0);

  expect(f.unnoticed).toHaveBeenCalledExactlyOnceWith('actor-1');
  expect(f.claim).toHaveBeenCalledExactlyOnceWith('actor-4');
  expect(f.claim).not.toHaveBeenCalledWith('actor-3');
  expect(f.unnoticed).not.toHaveBeenCalledWith('actor-0');
  expect(f.unnoticed).not.toHaveBeenCalledWith('actor-2');
});

it('batches only read-only discovery and bounds its concurrency without delaying a direct wake', async () => {
  const f = fixture(600);
  let active = 0, peak = 0;
  const reads: Array<{ ids: string[]; done: ReturnType<typeof deferred<WorkAvailability[]>> }> = [];
  f.probe.mockImplementation(ids => {
    active++; peak = Math.max(peak, active);
    const done = deferred<WorkAvailability[]>(); reads.push({ ids, done });
    return done.promise.finally(() => { active--; });
  });
  f.claim.mockImplementation(async actor => ({ actor }));
  f.poller.tick();
  expect(reads.map(read => read.ids.length)).toEqual([128, 128, 128, 128]);
  f.poller.wake(['actor-1', 'actor-599']);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.accept.mock.calls.map(([execution]) => execution.actor)).toEqual(['actor-1', 'actor-599']);
  for (const read of reads.slice()) read.done.resolve(read.ids.map(botId => ({ botId, pending: false, enabled: true })));
  await vi.advanceTimersByTimeAsync(2);
  expect(peak).toBe(4);
  expect(reads).toHaveLength(5);
  expect(f.empty).not.toHaveBeenCalledWith('actor-1');
  expect(f.claim).toHaveBeenCalledTimes(2);
});

it('accepts a healthy actor result while another claim and another busy scan remain unresolved', async () => {
  const f = fixture(3); f.legacy();
  f.actors[0]!.busy = true;
  const scan = deferred<void>(), claim = deferred<Execution | null>();
  f.scan.mockImplementation(id => id === 'actor-0' ? scan.promise : Promise.resolve());
  f.claim.mockImplementation(id => id === 'actor-1' ? claim.promise : Promise.resolve({ actor: id }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.accept).toHaveBeenCalledExactlyOnceWith({ actor: 'actor-2' });
  for (let i = 0; i < 5; i++) { f.poller.wake(['actor-0', 'actor-1']); await vi.advanceTimersByTimeAsync(500); }
  expect(f.claim.mock.calls.filter(([id]) => id === 'actor-1')).toHaveLength(1);
  expect(f.scan.mock.calls.filter(([id]) => id === 'actor-0')).toHaveLength(1);
  claim.resolve({ actor: 'actor-1' }); scan.resolve();
  await vi.advanceTimersByTimeAsync(2);
  expect(f.accept).toHaveBeenCalledWith({ actor: 'actor-1' });
});

it('probes a busy actor that asks for it at most every 30 s and reports pending work without a broad claim', async () => {
  const f = fixture(2);
  f.actors.forEach(actor => { actor.busy = true; });
  f.actors[0]!.probeWhileBusy = true;
  f.probe.mockImplementation(async ids => ids.map(botId => ({ botId, pending: true, enabled: true })));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.probe.mock.calls).toEqual([[['actor-0']], [['actor-0']]]);
  expect(f.unnoticed.mock.calls).toEqual([['actor-0'], ['actor-0']]);
  expect(f.claim).not.toHaveBeenCalled();
  f.probe.mockImplementation(async ids => ids.map(botId => ({ botId, pending: false, enabled: true })));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.probe).toHaveBeenCalledTimes(3);
  expect(f.unnoticed).toHaveBeenCalledTimes(2);
});

it('records a failed busy probe while that actor scan is still in flight', async () => {
  const f = fixture(1);
  Object.assign(f.actors[0]!, { busy: true, probeWhileBusy: true });
  f.scan.mockReturnValue(new Promise<void>(() => {}));
  f.probe.mockRejectedValue({ status: 429, retryAt: Date.now() + 120_000 });
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.scan).toHaveBeenCalledOnce();
  expect(f.failed).toHaveBeenCalledWith(expect.objectContaining({ status: 429 }), 'probe');
  expect(() => f.gate.check()).toThrow(WorkRequestDeferred);
});

it('backs off busy probes on shared transport cooldown and per-actor errors while scanning', async () => {
  const f = fixture(2);
  Object.assign(f.actors[1]!, { busy: true, probeWhileBusy: true, ready: false });
  f.probe.mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'));
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(0);
  f.actors[1]!.ready = true;
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(1999);
  expect(f.probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.probe.mock.lastCall![0]).toEqual(['actor-0', 'actor-1']);
  f.stop(); f.poller.dispose();

  const g = fixture(1);
  Object.assign(g.actors[0]!, { busy: true, probeWhileBusy: true });
  g.scan.mockReturnValue(new Promise<void>(() => {}));
  g.probe.mockRejectedValue({ status: 503 });
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(i === 0 ? 2000 : 30_000);
  expect(g.probe).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(g.probe).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(2000);
  expect(g.probe).toHaveBeenCalledTimes(6);
});

it('does not let a stale empty probe erase newer hints even after the intervening claim returned empty', async () => {
  const f = fixture(1), read = deferred<WorkAvailability[]>();
  f.probe.mockReturnValueOnce(read.promise);
  f.poller.tick(); f.poller.wake(['actor-0']);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.claim).toHaveBeenCalledOnce();
  read.resolve([{ botId: 'actor-0', enabled: true, pending: false }]);
  await vi.advanceTimersByTimeAsync(2);
  expect(f.empty).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4000);
  expect(f.empty).toHaveBeenCalledWith('actor-0');
});

it('coalesces wakes and keeps a newer wake received during a claim', async () => {
  const f = fixture(1), first = deferred<Execution | null>();
  f.claim.mockReturnValueOnce(first.promise);
  for (let i = 0; i < 20; i++) f.poller.wake(['actor-0']);
  await vi.advanceTimersByTimeAsync(249); expect(f.claim).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(f.claim).toHaveBeenCalledOnce();
  f.poller.wake(['actor-0']); await vi.advanceTimersByTimeAsync(250);
  expect(f.claim).toHaveBeenCalledOnce();
  first.resolve(null); await vi.advanceTimersByTimeAsync(2);
  expect(f.claim).toHaveBeenCalledTimes(2);
});

it('applies the longest restriction immediately across scans, claims and probes without discarding in-flight success', async () => {
  const f = fixture(3); f.legacy(); f.actors[0]!.busy = true;
  const read = deferred<void>(), positive = deferred<Execution | null>();
  const nextRequest = vi.fn();
  f.scan.mockImplementation(async () => { await read.promise; f.gate.check(); nextRequest(); });
  f.claim.mockImplementation(id => id === 'actor-1'
    ? Promise.reject({ status: 429, retryAt: Date.now() + 180_000 }) : positive.promise);
  await vi.advanceTimersByTimeAsync(2000);
  const until = f.gate.until;
  f.gate.observe({ status: 401 });
  expect(f.gate.until).toBe(until);
  read.resolve(); positive.resolve({ actor: 'actor-2' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(nextRequest).not.toHaveBeenCalled();
  expect(f.accept).toHaveBeenCalledExactlyOnceWith({ actor: 'actor-2' });
  expect(f.claim).toHaveBeenCalledTimes(2);
  expect(() => f.gate.check()).toThrow(WorkRequestDeferred);
});

it('bounds a broad claim wake and lets only one request through after a 429 cooldown', async () => {
  const f = fixture(24); f.legacy();
  const attempts: Array<ReturnType<typeof deferred<Execution | null>>> = [];
  f.claim.mockImplementation(() => {
    const attempt = deferred<Execution | null>();
    attempts.push(attempt);
    return attempt.promise;
  });
  f.poller.wake();
  await vi.advanceTimersByTimeAsync(250);
  expect(attempts).toHaveLength(4);
  attempts[0]!.reject({ status: 429, retryAt: Date.now() + 120_000 });
  for (const attempt of attempts.slice(1)) attempt.resolve(null);
  f.poller.wake();
  await vi.advanceTimersByTimeAsync(119_999);
  expect(attempts).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(attempts).toHaveLength(5);

  f.poller.wake();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(attempts).toHaveLength(5);
  attempts[4]!.reject({ status: 429 });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(attempts).toHaveLength(5);
});

it('keeps confirmed work from a batched probe queued when claim slots are full', async () => {
  const f = fixture(12);
  const first = deferred<Execution | null>();
  f.probe.mockImplementation(async ids => ids.map(botId => ({ botId, pending: true, enabled: true })));
  f.claim.mockImplementationOnce(() => first.promise);
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(10);
  expect(f.probe).toHaveBeenCalledOnce();
  expect(new Set(f.claim.mock.calls.map(([id]) => id)).size).toBe(12);
  first.resolve({ actor: 'actor-0' });
  await vi.advanceTimersByTimeAsync(2);
  expect(f.accept).toHaveBeenCalledExactlyOnceWith({ actor: 'actor-0' });
});

it('backs off a broken probe independently while a work notice can still claim', async () => {
  const f = fixture(2);
  f.probe.mockRejectedValue({ status: 503 });
  f.poller.tick(); await vi.advanceTimersByTimeAsync(2);
  f.claim.mockImplementation(async actor => ({ actor }));
  f.poller.wake(['actor-1']); await vi.advanceTimersByTimeAsync(250);
  expect(f.accept).toHaveBeenCalledExactlyOnceWith({ actor: 'actor-1' });
  expect(f.claim).toHaveBeenCalledTimes(1);
});

it('counts transport failure by request and keeps newly ready actors inside the bounded retry window', async () => {
  const f = fixture(7);
  f.actors[6]!.ready = false;
  const healthy = f.probe.getMockImplementation()!;
  const timeout = new Error('REQUEST_TIMEOUT');
  f.probe.mockRejectedValue(timeout);
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.failed).toHaveBeenCalledExactlyOnceWith(timeout, 'probe');
  expect(f.probe.mock.calls[0]![0]).toHaveLength(6);
  f.actors[6]!.ready = true;
  f.poller.reset();
  f.poller.tick();
  for (const [index, delay] of [2000, 4000, 8000, 16000, 32000, 60000, 60000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(f.probe).toHaveBeenCalledTimes(index + 1);
    if (index === 6) f.probe.mockImplementation(healthy);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.probe.mock.lastCall![0]).toHaveLength(7);
  }
  expect(f.failed).toHaveBeenCalledTimes(7);
  expect(f.empty).toHaveBeenCalledTimes(7);
  f.probe.mockRejectedValueOnce(timeout);
  f.poller.reset();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.failed).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.empty).toHaveBeenCalledTimes(14);
});

it('starts a fresh cooldown when one recovery batch succeeds before its sibling fails', async () => {
  const f = fixture(129);
  const timeout = new Error('REQUEST_TIMEOUT');
  const late = deferred<WorkAvailability[]>();
  const healthy = f.probe.getMockImplementation()!;
  f.probe.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout)
    .mockImplementationOnce(healthy).mockReturnValueOnce(late.promise);
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(1999);
  expect(f.probe).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.probe).toHaveBeenCalledTimes(4);
  expect(f.empty).toHaveBeenCalledTimes(128);
  late.reject(timeout);
  await vi.advanceTimersByTimeAsync(0);
  f.actors.push({ id: 'new', busy: false, ready: true });
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(1999);
  expect(f.probe).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.probe.mock.calls.slice(4).flatMap(([ids]) => ids)).toEqual(expect.arrayContaining(['actor-128', 'new']));
  expect(f.failed).toHaveBeenCalledTimes(3);
});

it('keeps direct work available and ignores an old in-flight failure after reconnect', async () => {
  const f = fixture(129);
  const late = deferred<WorkAvailability[]>(), recovering = deferred<WorkAvailability[]>();
  const reset = new Error('net::ERR_CONNECTION_CLOSED');
  f.probe.mockRejectedValueOnce(reset).mockReturnValueOnce(late.promise).mockReturnValueOnce(recovering.promise);
  f.poller.tick();
  await vi.advanceTimersByTimeAsync(1);
  f.poller.wake(['actor-0']);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.claim).toHaveBeenCalledExactlyOnceWith('actor-0');
  expect(f.probe).toHaveBeenCalledTimes(2);
  f.poller.reset(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.probe).toHaveBeenCalledTimes(3);
  expect(f.probe.mock.lastCall![0]).not.toContain('actor-128');
  late.reject(reset);
  await vi.advanceTimersByTimeAsync(2);
  expect(f.probe.mock.lastCall![0]).toEqual(['actor-128']);
  f.stop(); f.poller.dispose();
  recovering.reject(reset);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.probe).toHaveBeenCalledTimes(4);
  expect(f.failed).toHaveBeenCalledTimes(2);
  const nextAccount = fixture(1);
  nextAccount.poller.tick();
  expect(nextAccount.probe).toHaveBeenCalledOnce();
});

it('holds concurrent authentication renewals without erasing a longer rate limit on release', () => {
  const gate = createWorkRequestGate(errorInfo);
  const first = gate.hold(), second = gate.hold();
  first(); first();
  expect(() => gate.check()).toThrow(WorkRequestDeferred);
  second();
  expect(() => gate.check()).not.toThrow();
  const release = gate.hold();
  gate.observe({ status: 429, retryAt: Date.now() + 180_000 });
  release();
  vi.setSystemTime(Date.now() + 60_000);
  expect(() => gate.check()).toThrow(WorkRequestDeferred);
  vi.setSystemTime(Date.now() + 120_000);
  expect(() => gate.check()).not.toThrow();
});

it('uses long idle only after a complete empty read and shortens scheduled waits on disconnect', async () => {
  const f = fixture(2);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.probe.mock.calls.length).toBeLessThan(10);
  const before = f.probe.mock.calls.length;
  f.disconnect(); await vi.advanceTimersByTimeAsync(18_000);
  expect(f.probe.mock.calls.length).toBeGreaterThan(before);
});

it('falls back without carrying an ambiguous mutation when the read-only endpoint is unavailable', async () => {
  const f = fixture(1);
  f.probe.mockImplementation(async () => { f.legacy(); throw { status: 404 }; });
  await vi.advanceTimersByTimeAsync(4000);
  expect(f.claim).toHaveBeenCalledOnce();
  expect(f.failed).not.toHaveBeenCalled();
});

it('drops stale account results and does not schedule more work after disposal', async () => {
  const f = fixture(1), result = deferred<Execution | null>();
  f.legacy(); f.claim.mockReturnValue(result.promise);
  await vi.advanceTimersByTimeAsync(2000);
  f.stop(); f.poller.dispose(); result.resolve({ actor: 'actor-0' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.accept).not.toHaveBeenCalled();
  expect(f.claim).toHaveBeenCalledOnce();
});
