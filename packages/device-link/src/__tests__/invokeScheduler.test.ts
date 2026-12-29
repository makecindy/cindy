import { afterEach, describe, expect, it, vi } from "vitest";
import { InvokeScheduler } from "../invokeScheduler.js";
import { DeviceLinkError } from "../protocol.js";
import { isBackgroundInvoke, bypassInvokeScheduling, isInteractiveInvoke, resolveInvokePriority } from "../invokePolicy.js";
import { sharedTaskGuestPeer, sharedTaskHostPeer } from "../sharedTaskPeer.js";
import { providerShareGuestPeer, providerShareHostPeer } from '../providerSharePeer.js';
import { diagnosticRequestRef, StallDiagnostics } from '../stallDiagnostics.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = async () => {
  for (let n = 0; n < 8; n++) await Promise.resolve();
};
afterEach(() => vi.useRealTimers());

it('keeps burst requests distinct and bounds private per-destination summaries', () => {
  vi.useFakeTimers();
  const lines: string[] = [];
  const diagnostics = new StallDiagnostics(line => lines.push(line));
  expect(diagnosticRequestRef('sabcdefgh-1')).not.toBe(diagnosticRequestRef('sabcdefgh-2'));
  expect(diagnosticRequestRef('private/argument')).toBe('unknown');
  diagnostics.countInteraction('11111111-private', 'direct', 'unknown', 'failed', 0, 1);
  for (let i = 0; i < 20; i++) {
    diagnostics.countInteraction(String(i).padStart(8, '0') + '-private', 'relay', 'local-db:messages:view', 'completed', 20, 980);
  }
  vi.advanceTimersByTime(30_000);
  expect(lines).toHaveLength(9);
  expect(lines.join('')).not.toContain('private');
  const summaries = lines.map(line => JSON.parse(line.slice('device-link diagnostic '.length)));
  expect(summaries[0]).toMatchObject({ dst: '00000000', path: 'relay' });
  expect(summaries.at(-1)).toMatchObject({ dst: 'other', channels: {
    'local-db:messages:view': { completed: 12, slowCompleted: 12, maxAdmissionMs: 20, maxRequestMs: 980 },
  } });
  diagnostics.flush();
  expect(lines).toHaveLength(9);
  expect(vi.getTimerCount()).toBe(0);
});

it('removes only the cancelled guarded retry while waiting for admission', async () => {
  const scheduler = new InvokeScheduler();
  const gate = deferred();
  const active = Array.from({ length: 12 }, () => scheduler.run('peer', 'foreground', 30_000, () => gate.promise));
  const cancelled = new AbortController();
  const retry = vi.fn(async () => 'stale');
  const other = vi.fn(async () => 'healthy');
  const queued = scheduler.run('peer', 'foreground', 30_000, retry, undefined, cancelled.signal);
  const sibling = scheduler.run('peer', 'foreground', 30_000, other);
  const result = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  try {
    expect(scheduler.snapshot('peer')).toMatchObject({ active: 12, queued: 2 });
    cancelled.abort();
    await result;
    expect(scheduler.snapshot('peer')).toMatchObject({ active: 12, queued: 1 });
    expect(retry).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    await Promise.all(active);
    await expect(sibling).resolves.toBe('healthy');
  }
  expect(retry).not.toHaveBeenCalled();
});

describe("invoke admission", () => {
  it('admits one mobile tail read under saturation while keeping room for a send', async () => {
    vi.useFakeTimers();
    const scheduler = new InvokeScheduler();
    const bulk = deferred();
    const active = Array.from({ length: 12 }, () => scheduler.run('host', 'foreground', 30_000, () => bulk.promise));
    const started: Record<string, number> = {};
    const start = Date.now();
    const read = (request: string, priority: 'foreground' | 'interactive' | 'background', latestHistory = false) =>
      scheduler.run('host', priority, 30_000, () => {
        started[request] = Date.now() - start;
        return bulk.promise;
      }, { channel: priority === 'interactive' ? 'maker:send' : 'local-db:messages:view', request, source: 'mobile', latestHistory });
    const reads = [read('older', 'foreground'), read('prefetch', 'background', true),
      read('tail', 'foreground', true), read('second', 'foreground', true), read('send', 'interactive')];
    await vi.advanceTimersByTimeAsync(5_246);
    bulk.resolve();
    await Promise.all([...active, ...reads]);
    expect(started).toEqual({ tail: 0, send: 0, older: 5246, prefetch: 5246, second: 5246 });
  });

  it('uses existing interactive capacity even when ordinary waiting positions are full', async () => {
    const scheduler = new InvokeScheduler();
    const bulk = deferred();
    const waiting = Array.from({ length: 140 }, () => scheduler.run('host', 'foreground', 30_000,
      () => bulk.promise).catch(error => error));
    const control = deferred();
    const dispatched: number[] = [];
    const controls = [0, 1].map(n => scheduler.run('host', 'interactive', 30_000, () => {
      dispatched.push(n); return control.promise;
    }));
    expect(dispatched).toEqual([0, 1]);
    await expect(scheduler.run('host', 'interactive', 30_000, async () => {}))
      .rejects.toMatchObject({ code: 'BACKPRESSURE', inFlight: undefined });
    expect(scheduler.snapshot('host')).toMatchObject({ active: 14, queued: 128 });
    scheduler.cancel('host', new DeviceLinkError('NOT_CONNECTED', 'closed'));
    bulk.resolve(); control.resolve();
    await Promise.all([...waiting, ...controls]);
    expect(dispatched).toEqual([0, 1]);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 0, queued: 0 });
  });

  it('reports who occupies a full physical-host queue before rejecting new work', async () => {
    let now = 0;
    const emit = vi.fn();
    const diagnostics = new StallDiagnostics(emit);
    const scheduler = new InvokeScheduler(() => false,
      (_peer, reason, fields) => diagnostics.record('admission', { reason, ...fields }), () => now);
    const active = deferred();
    const pending = Array.from({ length: 140 }, (_, n) => scheduler.run('host', false, 30_000,
      () => active.promise, { channel: n < 12 ? 'local-db:sessions:list' : 'maker:session:messages:view',
        request: `${n.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`, source: 'renderer' }).catch(e => e));
    now = 2_000;
    for (let n = 0; n < 20; n++) await expect(scheduler.run('host', false, 30_000, async () => 1))
      .rejects.toMatchObject({ code: 'BACKPRESSURE' });
    diagnostics.record('path', { reason: 'ack-timeout' });
    diagnostics.flush();
    const rows = emit.mock.calls.map(([message]) => JSON.parse(message.slice('device-link diagnostic '.length)));
    expect(rows[0]).toMatchObject({ stage: 'admission', reason: 'full', active: 12, queued: 128,
      running: { top: [{ channel: 'local-db:sessions:list', count: 12, oldestMs: 2000, request: '00000000', source: 'renderer' }] },
      waiting: { top: [{ count: 128, oldestMs: 2000 }] } });
    expect(rows.filter(r => r.stage === 'admission')).toHaveLength(4);
    expect(rows).toContainEqual(expect.objectContaining({ stage: 'path', reason: 'ack-timeout' }));
    expect(rows.at(-1)).toMatchObject({ stage: 'suppressed', counts: { 'admission:full': 16 } });
    await expect(scheduler.run('other', false, 30_000, async () => 42)).resolves.toBe(42);
    scheduler.clear(new DeviceLinkError('NOT_CONNECTED', 'stop'));
    active.resolve(); await Promise.all(pending);
  });

  it("reduces pressured background concurrency and recovers after delivery", async () => {
    let pressured = true;
    const scheduler = new InvokeScheduler(peer => peer === "slow" && pressured);
    const jobs = Array.from({ length: 6 }, deferred);
    const started: number[] = [];
    const results = jobs.map((job, i) => scheduler.run("slow", true, 30_000, () => {
      started.push(i);
      return job.promise;
    }));
    expect(started).toEqual([0]);
    await expect(scheduler.run("slow", false, 30_000, async () => "preview")).resolves.toBe("preview");
    await expect(scheduler.run("healthy", true, 30_000, async () => "ok")).resolves.toBe("ok");
    jobs[0].resolve();
    await flush();
    expect(started).toEqual([0, 1]);
    pressured = false;
    jobs[1].resolve();
    await flush();
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    jobs.forEach(job => job.resolve());
    await Promise.all(results);
  });

  const sameHost = ["host", sharedTaskHostPeer("task-a", "host"), sharedTaskGuestPeer("task-b", "member", "host"),
    providerShareHostPeer('share-a', 'host'), providerShareGuestPeer('share-b', 'member', 'host')];

  it.each([false, true])("shares physical-host active and waiting limits across scoped peers (background=%s)", async (background) => {
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const send = vi.fn(() => active.promise);
    const activeLimit = background ? 4 : 12;
    const waitingLimit = background ? 96 : 128;
    const pending = Array.from({ length: activeLimit + waitingLimit }, (_, i) =>
      scheduler.run(sameHost[i % sameHost.length], background, 30_000, send).catch(e => e),
    );
    expect(send).toHaveBeenCalledTimes(activeLimit);
    for (const peer of sameHost) {
      await expect(scheduler.run(peer, background, 30_000, send)).rejects.toMatchObject({ code: "BACKPRESSURE" });
    }
    await expect(scheduler.run(sharedTaskHostPeer("task-c", "other"), background, 30_000, async () => 42)).resolves.toBe(42);
    scheduler.clear(new DeviceLinkError("NOT_CONNECTED", "stop"));
    active.resolve();
    const results = await Promise.all(pending);
    expect(send).toHaveBeenCalledTimes(activeLimit);
    expect(results.slice(activeLimit)).toEqual(Array.from({ length: waitingLimit }, () => expect.objectContaining({ code: "NOT_CONNECTED", inFlight: undefined })));
  });

  it.each(sameHost)("cancels only %s while retaining shared capacity until active work settles", async (cancelledPeer) => {
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const running = Array.from({ length: 12 }, (_, i) => scheduler.run(sameHost[i % sameHost.length], false, 30_000, () => active.promise));
    const started: string[] = [];
    const pending = sameHost.map(peer => scheduler.run(peer, false, 30_000, async () => { started.push(peer); }).catch(e => e));
    const error = new DeviceLinkError("NOT_CONNECTED", "scope closed");
    scheduler.cancel(cancelledPeer, error);
    error.inFlight = true;
    expect(await pending[sameHost.indexOf(cancelledPeer)]).toMatchObject({ code: "NOT_CONNECTED", inFlight: undefined });
    const fresh = scheduler.run(cancelledPeer, false, 30_000, async () => { started.push("fresh"); });
    expect(started).toEqual([]);
    active.resolve();
    await Promise.all([...running, ...pending, fresh]);
    expect(started).toEqual([...sameHost.filter(peer => peer !== cancelledPeer), "fresh"]);
  });

  it("keeps direct-peer admissions without replaying cancelled relay writes", async () => {
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const running = ['direct', 'relay'].flatMap(peer => Array.from({ length: 12 }, () =>
      scheduler.run(peer, false, 30_000, () => active.promise)));
    const directWrite = vi.fn(async () => {}), relayWrite = vi.fn(async () => {});
    const kept = scheduler.run('direct', false, 30_000, directWrite);
    const cancelled = scheduler.run('relay', false, 30_000, relayWrite);
    const rejected = expect(cancelled).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: undefined });
    scheduler.clear(new DeviceLinkError('NOT_CONNECTED', 'relay lost'), peer => peer === 'direct');
    await rejected;
    expect(directWrite).not.toHaveBeenCalled();
    active.resolve();
    await Promise.all([...running, kept]);
    expect(directWrite).toHaveBeenCalledOnce();
    expect(relayWrite).not.toHaveBeenCalled();
  });

  it("runs a 32-request burst in bounded batches and prioritizes current work", async () => {
    const scheduler = new InvokeScheduler();
    const started: string[] = [];
    const pending = Array.from({ length: 32 }, deferred);
    const results = pending.map((job, index) =>
      scheduler.run("a", true, 30_000, () => {
        started.push(`background-${index}`);
        return job.promise;
      }),
    );
    const foreground = Array.from({ length: 10 }, deferred);
    const foregroundResults = foreground.map((job, index) =>
      scheduler.run("a", false, 30_000, () => {
        started.push(`foreground-${index}`);
        return job.promise;
      }),
    );
    expect(started).toEqual([
      "background-0",
      "background-1",
      "background-2",
      "background-3",
      ...Array.from({ length: 8 }, (_, i) => `foreground-${i}`),
    ]);
    pending[0].resolve();
    await flush();
    expect(started.at(-1)).toBe("foreground-8");
    pending[1].resolve();
    await flush();
    expect(started.at(-1)).toBe("foreground-9");
    for (const job of foreground) job.resolve();
    await flush();
    expect(started.slice(-2)).toEqual(["background-4", "background-5"]);
    for (const job of pending) job.resolve();
    await Promise.all([...results, ...foregroundResults]);
    expect(started).toHaveLength(42);
  });

  it("keeps two peers independent and never sends cancelled queued writes after reconnect", async () => {
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const running = Array.from({ length: 12 }, () =>
      scheduler.run("a", false, 30_000, () => active.promise),
    );
    const write = vi.fn(async () => {});
    const queued = scheduler.run("a", false, 30_000, write);
    const rejected = expect(queued).rejects.toMatchObject({
      code: "NOT_CONNECTED",
      inFlight: undefined,
    });
    const error = new DeviceLinkError("NOT_CONNECTED", "disconnected");
    scheduler.cancel("a", error);
    error.inFlight = true;
    await rejected;
    await expect(
      scheduler.run("b", false, 30_000, async () => 42),
    ).resolves.toBe(42);
    const fresh = vi.fn(async () => {});
    const next = scheduler.run("a", false, 30_000, fresh);
    expect(fresh).not.toHaveBeenCalled();
    active.resolve();
    await Promise.all([...running, next]);
    expect(fresh).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it("expires unsent calls without retrying, and bounds queued calls", async () => {
    vi.useFakeTimers();
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const running = Array.from({ length: 12 }, () =>
      scheduler.run("a", false, 30_000, () => active.promise),
    );
    const send = vi.fn(async () => {});
    const queued = Array.from({ length: 128 }, () =>
      scheduler
        .run("a", false, 1000, send)
        .catch((error: DeviceLinkError) => error.code),
    );
    await expect(scheduler.run("a", false, 1000, send)).rejects.toMatchObject({
      code: "BACKPRESSURE",
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all(queued)).toEqual(Array(128).fill("BACKPRESSURE"));
    active.resolve();
    await Promise.all(running);
    expect(send).not.toHaveBeenCalled();
  });

  it("checks elapsed queue time before dispatch when timer callbacks have not resumed", async () => {
    vi.useFakeTimers();
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const running = Array.from({ length: 12 }, () =>
      scheduler.run("a", false, 30_000, () => active.promise),
    );
    const send = vi.fn(async () => {});
    const next = scheduler
      .run("a", false, 1000, send)
      .catch((error: DeviceLinkError) => error.code);
    vi.setSystemTime(Date.now() + 2000);
    active.resolve();
    await Promise.all(running);
    expect(await next).toBe("BACKPRESSURE");
    expect(send).not.toHaveBeenCalled();
  });

  it("releases slots after rejection and synchronous throw without retrying", async () => {
    const scheduler = new InvokeScheduler();
    await expect(
      scheduler.run("a", true, 1000, () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    await expect(
      scheduler.run("a", true, 1000, async () => {
        throw new Error("async");
      }),
    ).rejects.toThrow("async");
    await expect(
      scheduler.run("a", true, 1000, async () => "ok"),
    ).resolves.toBe("ok");
  });

  it("reserves waiting positions for user actions when background refreshes fill their queue", async () => {
    const scheduler = new InvokeScheduler();
    const active = deferred();
    const pending = Array.from({ length: 100 }, () =>
      scheduler.run("a", true, 30_000, () => active.promise).catch((e) => e),
    );
    await expect(
      scheduler.run("a", true, 30_000, async () => {}),
    ).rejects.toMatchObject({ code: "BACKPRESSURE" });
    await expect(
      scheduler.run("a", false, 30_000, async () => "tag"),
    ).resolves.toBe("tag");
    scheduler.clear(new DeviceLinkError("NOT_CONNECTED", "stop"));
    active.resolve();
    await Promise.all(pending);
  });

  it("admits interactive writes beyond the twelve-slot limit and ahead of queued reads", async () => {
    const scheduler = new InvokeScheduler();
    const reads = Array.from({ length: 12 }, deferred);
    const running = reads.map((job) => scheduler.run("a", "foreground", 30_000, () => job.promise));
    const started: string[] = [];
    const queuedRead = scheduler.run("a", "foreground", 30_000, async () => { started.push("read"); });
    const sends = Array.from({ length: 3 }, deferred);
    const sent = sends.map((job, index) => scheduler.run("a", "interactive", 30_000, () => {
      started.push(`send-${index}`);
      return job.promise;
    }));
    expect(started).toEqual(["send-0", "send-1"]);
    sends[0].resolve();
    await flush();
    expect(started).toEqual(["send-0", "send-1", "send-2"]);
    sends[1].resolve();
    sends[2].resolve();
    await flush();
    expect(started).toEqual(["send-0", "send-1", "send-2"]);
    reads[0].resolve();
    await flush();
    expect(started).toEqual(["send-0", "send-1", "send-2", "read"]);
    reads.forEach((job) => job.resolve());
    await Promise.all([...running, queuedRead, ...sent]);
  });

  it("classifies sends and interaction answers as interactive, never demoted by a background hint", () => {
    for (const channel of ["maker:create-session", "maker:input:enqueue", "maker:input:steer", "maker:input:stop", "maker:send", "maker:resolve-interaction", "maker:agent-task:stop"]) {
      expect(isInteractiveInvoke(channel)).toBe(true);
      expect(resolveInvokePriority(channel, true)).toBe("interactive");
    }
    expect(resolveInvokePriority("maker:input:move")).toBe("foreground");
    expect(resolveInvokePriority("local-db:messages:view")).toBe("foreground");
    expect(resolveInvokePriority("local-db:messages:view", true)).toBe("background");
    expect(resolveInvokePriority("git-context:pr-status")).toBe("background");
    expect(resolveInvokePriority("maker:usage:zhipu-coding-plan")).toBe("background");
    expect(resolveInvokePriority("maker:predict-prompt")).toBe("background");
    const remote = 'maker:remote-agent:v1';
    for (const request of [
      ...['send', 'steer', 'abort', 'requestGracefulStop', 'stopBackgroundTask'].map(method => ({ op: 'call', method })),
      ...['interaction', 'callback', 'error'].map(type => ({ op: 'reply', payload: { json: { type } } })),
      { op: 'close' },
    ]) expect(resolveInvokePriority(remote, true, [request])).toBe('interactive');
    for (const request of [undefined, [], { op: 'poll' }, { op: 'upload' }, { op: 'open' }, { op: 'push' },
      { op: 'call', method: 'getContextUsage' }, { op: 'call', method: 'unknown' },
      { op: 'reply', payload: { json: { type: 'http' } } }, { op: 'reply', payload: { uploadId: 'opaque' } },
    ]) expect(resolveInvokePriority(remote, undefined, [request])).toBe('foreground');
  });

  it("classifies PR reads as background and keeps control/lease maintenance outside the queue", () => {
    expect(isBackgroundInvoke("git-context:pr-refs:list")).toBe(true);
    expect(isBackgroundInvoke("git-context:pr-refs:list-all")).toBe(true);
    expect(isBackgroundInvoke("git-context:pr-status")).toBe(true);
    expect(isBackgroundInvoke("maker:session-background-activity")).toBe(true);
    expect(isBackgroundInvoke("maker:session-background-tasks:list")).toBe(true);
    expect(isBackgroundInvoke("maker:agent-task:stop")).toBe(false);
    expect(isBackgroundInvoke("local-db:task-tags:execute")).toBe(false);
    expect(
      bypassInvokeScheduling({ channel: "device-link:subscribe", args: [] }),
    ).toBe(true);
    expect(
      bypassInvokeScheduling({
        channel: "device-link:remote-desktop:v1",
        args: [{ op: "heartbeat" }],
      }),
    ).toBe(true);
    expect(bypassInvokeScheduling({ channel: "maker:send", args: [] })).toBe(
      false,
    );
  });

  it("reports hasQueued per scoped peer across shared physical host capacity", async () => {
    const scheduler = new InvokeScheduler();
    const shareA = providerShareHostPeer("share-a", "host-1");
    const shareB = providerShareHostPeer("share-b", "host-1");
    const slots = Array.from({ length: 12 }, deferred);
    const runningA = slots.map((d) => scheduler.run(shareA, "foreground", 30_000, () => d.promise));
    expect(scheduler.hasQueued(shareA)).toBe(false);
    expect(scheduler.hasQueued(shareB)).toBe(false);

    const queuedB = scheduler.run(shareB, "foreground", 30_000, async () => "ok");
    expect(scheduler.hasQueued(shareA)).toBe(false);
    expect(scheduler.hasQueued(shareB)).toBe(true);

    slots[0].resolve();
    await expect(queuedB).resolves.toBe("ok");
    expect(scheduler.hasQueued(shareB)).toBe(false);
    slots.slice(1).forEach((d) => d.resolve());
    await Promise.all(runningA);
  });
});

it('leaves room for task reads and interactive sends under file and refresh pressure on one physical host', async () => {
  const scheduler = new InvokeScheduler();
  const files = deferred(), refresh = deferred();
  const pending: Promise<unknown>[] = [];
  const started: number[] = [];
  const queue = (n: number, channel: string) => scheduler.run(n % 2 ? sharedTaskHostPeer('a', 'host') : 'host',
    'foreground', 30_000, () => { started.push(n); return files.promise; }, { channel, request: String(n) });
  try {
    for (let n = 0; n < 4; n++) pending.push(scheduler.run('host', true, 30_000, () => refresh.promise));
    for (let n = 0; n < 100; n++) pending.push(queue(n, n % 2 ? 'file-browser:remote-op' : 'device-link:file-peer'));
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    pending.push(queue(100, 'local-db:messages:view'), queue(101, 'local-db:sessions:list'));
    expect(started.slice(-2)).toEqual([100, 101]);
    await expect(scheduler.run('host', 'interactive', 30_000, async () => 'sent')).resolves.toBe('sent');
    await expect(scheduler.run('other', false, 30_000, async () => 'free')).resolves.toBe('free');
  } finally {
    files.resolve();
    refresh.resolve();
    await Promise.all(pending);
  }
  expect(started.filter(n => n < 100)).toEqual(Array.from({ length: 100 }, (_, n) => n));
});

it('lets one session list borrow idle capacity behind stuck refreshes without bypassing transport pressure', async () => {
  let pressure = true;
  const scheduler = new InvokeScheduler(() => pressure);
  const gate = deferred();
  const list = vi.fn(() => gate.promise);
  const read = () => scheduler.run('peer', 'background', 12_000, list, { channel: 'local-db:sessions:list', request: 'weak' });
  const refresh = () => scheduler.run('peer', 'background', 30_000, () => gate.promise);
  const pending = [refresh(), refresh(), refresh(), refresh(), read()];
  try {
    expect(list).not.toHaveBeenCalled();
    pressure = false;
    pending.push(refresh(), read());
    expect(list).toHaveBeenCalledOnce();
    expect(scheduler.snapshot('peer')).toMatchObject({ active: 5, queued: 2 });
  } finally {
    gate.resolve();
    await Promise.all(pending);
  }
  expect(list).toHaveBeenCalledTimes(2);
});

it.each(['mobile', 'renderer'] as const)('keeps the latest page and send responsive for %s while prioritizing one detail in the ordinary queue', async source => {
  const scheduler = new InvokeScheduler();
  const gates = Array.from({ length: 12 }, deferred);
  const active = gates.map(gate => scheduler.run('host', 'foreground', 30_000, () => gate.promise));
  const started: string[] = [];
  const gate = deferred();
  const run = (request: string, channel: string, priority: 'foreground' | 'interactive' | 'background' = 'foreground', latestHistory = false) =>
    scheduler.run('host', priority, 30_000, () => { started.push(request); return gate.promise; },
      { channel, request, source, latestHistory });
  const get = 'local-db:sessions:get';
  const view = 'local-db:messages:view';
  const waiting = [run('older', view), run('prefetch', get, 'background'), run('file', 'file-browser:remote-op'),
    run('details', get), run('more details', get), run('latest', view, 'foreground', true), run('send', 'maker:send', 'interactive')];
  try {
    expect(started).toEqual(['latest', 'send']);
    gates.slice(0, 3).forEach(entry => entry.resolve());
    await flush();
    expect(started).toEqual(['latest', 'send', 'details']);
    gates[3]!.resolve();
    await flush();
    expect(started.at(-1)).toBe('older');
  } finally {
    gates.forEach(entry => entry.resolve());
    gate.resolve();
    await Promise.all([...active, ...waiting]);
  }
});

it('gives older work the next free slot even when a promoted detail finishes immediately', async () => {
  const scheduler = new InvokeScheduler();
  const gates = Array.from({ length: 12 }, deferred);
  const active = gates.map(gate => scheduler.run('host', 'foreground', 30_000, () => gate.promise));
  const started: string[] = [];
  const waiting = ['older', 'first', 'second'].map(request => scheduler.run('host', 'foreground', 30_000,
    async () => { started.push(request); }, {
      request, channel: request === 'older' ? 'local-db:messages:view' : 'local-db:sessions:get', source: 'renderer',
    }));
  try {
    gates[0]!.resolve();
    await Promise.all(waiting);
    expect(started).toEqual(['first', 'older', 'second']);
  } finally {
    gates.forEach(gate => gate.resolve());
    await Promise.all(active);
  }
});

it.each(['mobile', 'renderer'] as const)('lets %s switch tasks past an old latest read without giving a duplicate the reserved send slot', async source => {
  const scheduler = new InvokeScheduler();
  const gate = deferred();
  const started: string[] = [];
  const page = (name: string, task: string) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(name); return gate.promise; },
    { channel: 'local-db:messages:view', request: name, source, latestHistory: true }, undefined, task);
  const active = [page('old', 'A'), ...Array.from({ length: 11 }, () =>
    scheduler.run('host', 'foreground', 30_000, () => gate.promise))];
  const pending = [page('duplicate', 'A'), page('current', 'B'), page('next', 'C'),
    scheduler.run('host', 'interactive', 30_000, () => { started.push('send'); return gate.promise; })];
  try {
    expect(started).toEqual(['old', 'current', 'send']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 14, queued: 2 });
    expect(JSON.stringify(scheduler.snapshot('host'))).not.toContain('"B"');
  } finally {
    gate.resolve();
    await Promise.all([...active, ...pending]);
  }
});

it.each(['mobile', 'renderer'] as const)('keeps the latest-page slot for a task switch after slow-background wake on %s', async source => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler();
  const gate = deferred();
  const started: string[] = [];
  const background = scheduler.run('host', 'background', 30_000,
    () => { started.push('background'); return gate.promise; }, { channel: 'maker:slow-read', request: 'slow-read' });
  const ordinary = Array.from({ length: 10 }, (_, index) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(`ordinary-${index}`); return gate.promise; }));
  const page = (name: string, task: string) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(name); return gate.promise; },
    { channel: 'local-db:messages:view', request: name, source, latestHistory: true }, undefined, task);
  const oldLatest = page('latest-A', 'A');
  const duplicate = page('duplicate-A', 'A');
  let current: Promise<void> | undefined;
  let send: Promise<void> | undefined;
  let timersRemaining = 0;
  try {
    expect(started).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).not.toContain('duplicate-A');

    current = page('latest-B', 'B');
    send = scheduler.run('host', 'interactive', 30_000, () => {
      started.push('send');
      return gate.promise;
    });
    expect(started.slice(-2)).toEqual(['latest-B', 'send']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 14, queued: 1 });
  } finally {
    gate.resolve();
    await Promise.all([background, ...ordinary, oldLatest, duplicate, ...(current ? [current] : []), ...(send ? [send] : [])]);
    timersRemaining = vi.getTimerCount();
    vi.useRealTimers();
  }
  expect(timersRemaining).toBe(0);
});

it.each(['mobile', 'renderer'] as const)('keeps latest-page and send capacity after the old page settles on %s', async source => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler();
  const ordinaryGate = deferred();
  const backgroundGate = deferred();
  const latestGate = deferred();
  const nextGate = deferred();
  const started: string[] = [];
  const background = scheduler.run('host', 'background', 30_000, () => backgroundGate.promise,
    { channel: 'maker:slow-read', request: 'slow-read' });
  const ordinary = Array.from({ length: 10 }, (_, index) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(`ordinary-${index}`); return ordinaryGate.promise; }));
  const page = (name: string, task: string, gate: ReturnType<typeof deferred>) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(name); return gate.promise; },
    { channel: 'local-db:messages:view', request: name, source, latestHistory: true }, undefined, task);
  const oldLatest = page('latest-A', 'A', latestGate);
  const histories = ['history-1', 'history-2'].map(name => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(name); return ordinaryGate.promise; },
    { channel: 'local-db:messages:view', request: name, source, latestHistory: false }));
  let latestB: Promise<void> | undefined;
  let send: Promise<void> | undefined;
  try {
    expect(started).toHaveLength(11);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).toHaveLength(11);

    latestGate.resolve();
    await oldLatest;
    await flush();
    expect(started).toContain('history-1');
    expect(started).toContain('history-2');

    latestB = page('latest-B', 'B', nextGate);
    send = scheduler.run('host', 'interactive', 30_000, () => {
      started.push('send');
      return nextGate.promise;
    });
    expect(started.slice(-2)).toEqual(['latest-B', 'send']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 15, queued: 0 });
  } finally {
    latestGate.resolve();
    ordinaryGate.resolve();
    backgroundGate.resolve();
    nextGate.resolve();
    await Promise.all([background, ...ordinary, oldLatest, ...histories, ...(latestB ? [latestB] : []), ...(send ? [send] : [])]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('rescues a waiting foreground detail only after the latest page gets first choice, keeping a send slot', async () => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler();
  const gate = deferred();
  const started: string[] = [];
  const dump = Array.from({ length: 12 }, () => scheduler.run('host', 'foreground', 30_000, () => gate.promise));
  const detail = (request: string) => scheduler.run('host', 'foreground', 12_000,
    () => { started.push(request); return gate.promise; },
    { channel: 'local-db:sessions:get', source: 'mobile', request });
  const tasks = [detail('active'), detail('second')];
  try {
    await vi.advanceTimersByTimeAsync(249);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    tasks.push(scheduler.run('host', 'interactive', 12_000, () => { started.push('send'); return gate.promise; }));
    expect(started).toEqual(['active', 'send']);
  } finally {
    gate.resolve();
    await Promise.all([...dump, ...tasks]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['mobile', 'renderer'] as const)('rescues a waiting detail after a slow-background foreground borrow on %s', async source => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler();
  const regularGate = deferred();
  const backgroundGate = deferred();
  const started: string[] = [];
  const background = scheduler.run('host', 'background', 30_000, () => backgroundGate.promise,
    { channel: 'maker:slow-read', request: 'slow-read' });
  const ordinary = Array.from({ length: 11 }, (_, index) => scheduler.run('host', 'foreground', 30_000,
    () => { started.push(`ordinary-${index}`); return regularGate.promise; }));
  const history = scheduler.run('host', 'foreground', 30_000,
    () => { started.push('history'); return regularGate.promise; },
    { channel: 'local-db:messages:view', request: 'history', source, latestHistory: false });
  let detail: Promise<void> | undefined;
  let send: Promise<void> | undefined;
  try {
    expect(scheduler.snapshot('host')).toMatchObject({ active: 12, queued: 1 });
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).toContain('history');
    expect(scheduler.snapshot('host')).toMatchObject({ active: 13, queued: 0 });

    detail = scheduler.run('host', 'foreground', 12_000, () => {
      started.push('detail');
      return regularGate.promise;
    }, { channel: 'local-db:sessions:get', source, request: 'session-detail' });
    await vi.advanceTimersByTimeAsync(249);
    expect(started).not.toContain('detail');
    await vi.advanceTimersByTimeAsync(1);
    expect(started.at(-1)).toBe('detail');
    expect(scheduler.snapshot('host')).toMatchObject({ active: 14, queued: 0 });

    send = scheduler.run('host', 'interactive', 12_000, () => {
      started.push('send');
      return regularGate.promise;
    });
    expect(started.at(-1)).toBe('send');
    expect(scheduler.snapshot('host')).toMatchObject({ active: 15, queued: 0 });
  } finally {
    regularGate.resolve();
    backgroundGate.resolve();
    await Promise.all([background, ...ordinary, history, ...(detail ? [detail] : []), ...(send ? [send] : [])]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels a waiting detail without opening the spare slot or leaving its timer behind', async () => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler();
  const gate = deferred(), controller = new AbortController();
  const busy = Array.from({ length: 12 }, () => scheduler.run('host', 'foreground', 30_000, () => gate.promise));
  const start = vi.fn(async () => {});
  const detail = scheduler.run('host', 'foreground', 12_000, start,
    { channel: 'local-db:sessions:get', source: 'renderer', request: 'get' }, controller.signal);
  controller.abort();
  await expect(detail).rejects.toBe(controller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
  gate.resolve();
  await Promise.all(busy);
  expect(start).not.toHaveBeenCalled();
});

it('shares the bulk active and queue caps between file ops and remoteAgentBulk across scoped peers while admitting non-bulk foreground work', async () => {
  const scheduler = new InvokeScheduler();
  const bulkGate = deferred();
  const pushGate = deferred();
  const dispatched: string[] = [];
  const shareA = providerShareHostPeer('share-a', 'host');
  const shareB = providerShareHostPeer('share-b', 'host');
  const active: Promise<unknown>[] = [];
  try {
    active.push(scheduler.run('host', 'foreground', 30_000, () => {
      dispatched.push('file-0');
      return bulkGate.promise;
    }, { channel: 'file-browser:remote-op', request: 'file-0' }));
    for (let i = 0; i < 101; i++) {
      const peer = i % 2 === 0 ? shareA : shareB;
      active.push(scheduler.run(peer, 'foreground', 30_000, () => {
        dispatched.push(`bulk-${i}`);
        return bulkGate.promise;
      }, { channel: 'maker:remote-agent:v1', request: `bulk-${i}`, remoteAgentBulk: true }).catch(error => error));
    }
    expect(dispatched).toEqual(['file-0', 'bulk-0', 'bulk-1', 'bulk-2', 'bulk-3', 'bulk-4']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 6, queued: 96 });
    await expect(scheduler.run(shareA, 'foreground', 30_000, async () => 'rejected', {
      channel: 'maker:remote-agent:v1', request: 'bulk-overflow', remoteAgentBulk: true,
    })).rejects.toMatchObject({ code: 'BACKPRESSURE' });

    const push = scheduler.run(shareB, 'foreground', 30_000, () => {
      dispatched.push('push');
      return pushGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'push' });
    const poll = scheduler.run('host', 'foreground', 30_000, () => {
      dispatched.push('poll');
      return pushGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'poll' });
    expect(dispatched.slice(-2)).toEqual(['push', 'poll']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 8, queued: 96 });

    pushGate.resolve();
    await Promise.all([push, poll]);
  } finally {
    scheduler.cancel(shareA, new DeviceLinkError('NOT_CONNECTED', 'stop'));
    scheduler.cancel(shareB, new DeviceLinkError('NOT_CONNECTED', 'stop'));
    scheduler.cancel('host', new DeviceLinkError('NOT_CONNECTED', 'stop'));
    bulkGate.resolve();
    pushGate.resolve();
    await Promise.all(active);
  }
  expect(scheduler.snapshot('host')).toMatchObject({ active: 0, queued: 0 });
});

it('bounds background remoteAgentBulk below MAX_BACKGROUND_ACTIVE and prioritizes non-bulk background work under normal and pressured links', async () => {
  const scheduler = new InvokeScheduler();
  const bulkGate = deferred();
  const controlGate = deferred();
  const dispatched: string[] = [];
  const active: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < 66; i++) {
      active.push(scheduler.run('host', 'background', 30_000, () => {
        dispatched.push(`bg-bulk-${i}`);
        return bulkGate.promise;
      }, { channel: 'maker:remote-agent:v1', request: `bg-bulk-${i}`, remoteAgentBulk: true }).catch(error => error));
    }
    expect(dispatched).toEqual(['bg-bulk-0', 'bg-bulk-1']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 2, backgroundActive: 2, queued: 64 });
    await expect(scheduler.run('host', 'background', 30_000, async () => 'rejected', {
      channel: 'maker:remote-agent:v1', request: 'bg-bulk-overflow', remoteAgentBulk: true,
    })).rejects.toMatchObject({ code: 'BACKPRESSURE' });

    const push = scheduler.run('host', 'background', 30_000, () => {
      dispatched.push('bg-push');
      return controlGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'bg-push' });
    const poll = scheduler.run('host', 'background', 30_000, () => {
      dispatched.push('bg-poll');
      return controlGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'bg-poll' });
    const thirdControl = scheduler.run('host', 'background', 30_000, () => {
      dispatched.push('bg-open');
      return controlGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'bg-open' });
    expect(dispatched.slice(-2)).toEqual(['bg-push', 'bg-poll']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 4, backgroundActive: 4, queued: 65 });

    controlGate.resolve();
    await Promise.all([push, poll, thirdControl]);
    expect(dispatched).toContain('bg-open');
  } finally {
    scheduler.cancel('host', new DeviceLinkError('NOT_CONNECTED', 'stop'));
    bulkGate.resolve();
    controlGate.resolve();
    await Promise.all(active);
  }
  expect(scheduler.snapshot('host')).toMatchObject({ active: 0, backgroundActive: 0, queued: 0 });

  const pressuredScheduler = new InvokeScheduler(() => true);
  const firstBulk = deferred();
  const restGate = deferred();
  const pressuredOrder: string[] = [];
  const pressuredPending: Promise<unknown>[] = [];
  try {
    pressuredPending.push(pressuredScheduler.run('host', 'background', 30_000, () => {
      pressuredOrder.push('bulk-0');
      return firstBulk.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'bulk-0', remoteAgentBulk: true }));
    for (let i = 1; i <= 3; i++) {
      pressuredPending.push(pressuredScheduler.run('host', 'background', 30_000, () => {
        pressuredOrder.push(`bulk-${i}`);
        return restGate.promise;
      }, { channel: 'maker:remote-agent:v1', request: `bulk-${i}`, remoteAgentBulk: true }));
    }
    pressuredPending.push(pressuredScheduler.run('host', 'background', 30_000, () => {
      pressuredOrder.push('push');
      return restGate.promise;
    }, { channel: 'maker:remote-agent:v1', request: 'push' }));
    expect(pressuredOrder).toEqual(['bulk-0']);
    firstBulk.resolve();
    await flush();
    expect(pressuredOrder).toEqual(['bulk-0', 'push']);
  } finally {
    firstBulk.resolve();
    restGate.resolve();
    await Promise.all(pressuredPending);
  }
  expect(pressuredScheduler.snapshot('host')).toMatchObject({ active: 0, backgroundActive: 0, queued: 0 });
});

it('promotes one waiting session list ahead of queued background refreshes under transport pressure without starving refreshes', async () => {
  vi.useFakeTimers();
  const scheduler = new InvokeScheduler(() => true);
  const first = deferred();
  const listGate = deferred();
  const started: string[] = [];
  const run = (label: string, channel: string, waitMs: number, gate?: ReturnType<typeof deferred>) =>
    scheduler.run('host', 'background', waitMs, async () => {
      started.push(label);
      if (gate) await gate.promise;
      return label;
    }, { channel, request: label });

  const initial = run('wol-probe', 'device-link:wol:wake:v1', 6_000, first);
  const queuedRefresh1 = run('resources-1', 'maker:remote-resources:list', 30_000);
  const queuedRefresh2 = run('providers', 'maker:provider:list', 30_000);
  const queuedSessions = run('sessions-1', 'local-db:sessions:list', 12_000, listGate);
  const queuedSessions2 = run('sessions-2', 'local-db:sessions:list', 12_000);
  try {
    expect(started).toEqual(['wol-probe']);
    await vi.advanceTimersByTimeAsync(6_000);
    first.resolve();
    await flush();
    expect(started).toEqual(['wol-probe', 'sessions-1']);
    listGate.resolve();
    await Promise.all([initial, queuedRefresh1, queuedRefresh2, queuedSessions, queuedSessions2]);
    expect(started).toEqual(['wol-probe', 'sessions-1', 'resources-1', 'sessions-2', 'providers']);
  } finally {
    first.resolve();
    listGate.resolve();
    await Promise.allSettled([initial, queuedRefresh1, queuedRefresh2, queuedSessions, queuedSessions2]);
  }
});

it('never promotes a pressured session list into an unpressured shared-host queue slot', async () => {
  const pressuredPeer = sharedTaskHostPeer('task-a', 'host');
  let pressured = true;
  const scheduler = new InvokeScheduler((peer) => peer === pressuredPeer && pressured);
  const gate = deferred();
  const started: string[] = [];
  const active = Array.from({ length: 4 }, (_, i) => scheduler.run('host', 'background', 30_000, () => {
    started.push(`unpressured-active-${i}`);
    return gate.promise;
  }, { channel: 'maker:provider:list', request: `a-${i}` }));
  const unpressuredRefresh = scheduler.run('host', 'background', 30_000, async () => {
    started.push('unpressured-refresh');
  }, { channel: 'maker:remote-resources:list', request: 'c' });
  const pressuredList = scheduler.run(pressuredPeer, 'background', 12_000, async () => {
    started.push('pressured-sessions');
  }, { channel: 'local-db:sessions:list', request: 'b' });
  try {
    expect(started).toEqual(['unpressured-active-0', 'unpressured-active-1', 'unpressured-active-2', 'unpressured-active-3']);
    expect(scheduler.snapshot('host')).toMatchObject({ active: 4, backgroundActive: 4, queued: 2 });
    pressured = false;
    gate.resolve();
    await Promise.all([...active, unpressuredRefresh, pressuredList]);
  } finally {
    gate.resolve();
    await Promise.allSettled([...active, unpressuredRefresh, pressuredList]);
  }
  expect(started.slice(4)).toEqual(['unpressured-refresh', 'pressured-sessions']);
});

it('prevents slow background reads from starving a 30-request foreground waterfall or distinct fast background reads', async () => {
  vi.useFakeTimers();
  let mono = 0;
  const scheduler = new InvokeScheduler(() => false, undefined, () => mono);
  const slowBg = Array.from({ length: 4 }, deferred);
  const slowDone = slowBg.map((d, i) =>
    scheduler.run('host', 'background', 30_000, () => d.promise, {
      channel: i < 2 ? 'maker:subscription-accounts' : 'maker:model-catalog:read',
      request: `slow-${i}`,
    }),
  );
  const fastBgRan = vi.fn(async () => 'fast-bg');
  const fastBg = scheduler.run('host', 'background', 30_000, fastBgRan, {
    channel: 'maker:session-background-activity',
    request: 'fast-bg-1',
  });
  expect(fastBgRan).not.toHaveBeenCalled();

  mono = 1_000;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(fastBg).resolves.toBe('fast-bg');
  expect(fastBgRan).toHaveBeenCalledOnce();

  const fgGates = Array.from({ length: 30 }, deferred);
  const fgStarted: number[] = [];
  const fgPromises = fgGates.map((d, i) =>
    scheduler.run('host', 'foreground', 30_000, () => {
      fgStarted.push(i);
      return d.promise;
    }, { channel: 'local-db:messages:view', request: `fg-${i}`, source: 'renderer' }),
  );
  const interactiveRan = vi.fn(async () => 'sent');
  const interactive = scheduler.run('host', 'interactive', 30_000, interactiveRan, {
    channel: 'maker:send',
    request: 'send-1',
    source: 'renderer',
  });
  await expect(interactive).resolves.toBe('sent');
  expect(fgStarted.length).toBeGreaterThanOrEqual(9);

  for (const d of fgGates) d.resolve();
  await Promise.all(fgPromises);
  expect(fgStarted).toHaveLength(30);

  for (const d of slowBg) d.resolve();
  await Promise.all(slowDone);
});

it('wakes a queued foreground request after one slow background request crosses the age threshold', async () => {
  vi.useFakeTimers();
  let mono = 0;
  const scheduler = new InvokeScheduler(() => false, undefined, () => mono);
  const background = deferred();
  const foreground = Array.from({ length: 12 }, deferred);
  const started: number[] = [];
  const backgroundDone = scheduler.run('host', 'background', 30_000, () => background.promise, {
    channel: 'maker:subscription-accounts', request: 'slow-bg',
  });
  const foregroundDone = foreground.map((gate, i) => scheduler.run('host', 'foreground', 30_000, () => {
    started.push(i);
    return gate.promise;
  }, { channel: 'local-db:messages:view', request: `fg-${i}` }));
  expect(started).toHaveLength(11);
  mono = 1_001;
  await vi.advanceTimersByTimeAsync(1_001);
  expect(started).toHaveLength(12);
  foreground.forEach(gate => gate.resolve());
  background.resolve();
  await Promise.all([...foregroundDone, backgroundDone]);
});

it.each(['mobile', 'renderer'] as const)('wakes a latest page queued at active 13 once a background request turns slow on %s', async source => {
  vi.useFakeTimers();
  let mono = 0;
  const scheduler = new InvokeScheduler(() => false, undefined, () => mono);
  const gates = Array.from({ length: 11 }, deferred);
  const backgroundGate = deferred();
  const sendGate = deferred();
  const latestGate = deferred();
  const started: string[] = [];
  const pending = [
    scheduler.run('host', 'background', 30_000, () => {
      started.push('background');
      return backgroundGate.promise;
    }, { channel: 'maker:subscription-accounts', request: 'slow-bg' }),
    ...gates.map((gate, index) => scheduler.run('host', 'foreground', 30_000, () => {
      started.push(`ordinary-${index}`);
      return gate.promise;
    }, { channel: 'local-db:messages:view', request: `ordinary-${index}` })),
    scheduler.run('host', 'interactive', 30_000, () => {
      started.push('send');
      return sendGate.promise;
    }, { channel: 'maker:send', request: 'send-1' }),
  ];
  const latest = scheduler.run('host', 'foreground', 30_000, () => {
    started.push('latest');
    return latestGate.promise;
  }, { channel: 'local-db:messages:view', request: 'latest-B', source, latestHistory: true }, undefined, 'task-B');
  try {
    expect(started).toHaveLength(13);
    expect(started).not.toContain('latest');
    mono = 1_001;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).toContain('latest');
    expect(scheduler.snapshot('host')).toMatchObject({ active: 14, queued: 0 });
  } finally {
    latestGate.resolve();
    sendGate.resolve();
    backgroundGate.resolve();
    gates.forEach(gate => gate.resolve());
    await Promise.all([...pending, latest]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('wakes an interactive request queued at active 14 once a background request turns slow', async () => {
  vi.useFakeTimers();
  let mono = 0;
  const scheduler = new InvokeScheduler(() => false, undefined, () => mono);
  const gates = Array.from({ length: 11 }, deferred);
  const backgroundGate = deferred();
  const sends = [deferred(), deferred(), deferred()];
  const started: string[] = [];
  const pending = [
    scheduler.run('host', 'background', 30_000, () => {
      started.push('background');
      return backgroundGate.promise;
    }, { channel: 'maker:subscription-accounts', request: 'slow-bg' }),
    ...gates.map((gate, index) => scheduler.run('host', 'foreground', 30_000, () => {
      started.push(`ordinary-${index}`);
      return gate.promise;
    }, { channel: 'local-db:messages:view', request: `ordinary-${index}` })),
    ...sends.map((gate, index) => scheduler.run('host', 'interactive', 30_000, () => {
      started.push(`send-${index}`);
      return gate.promise;
    }, { channel: 'maker:send', request: `send-${index}` })),
  ];
  try {
    expect(started).toHaveLength(14);
    expect(started).not.toContain('send-2');
    mono = 1_001;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).toContain('send-2');
    expect(scheduler.snapshot('host')).toMatchObject({ active: 15, queued: 0 });
  } finally {
    sends.forEach(gate => gate.resolve());
    backgroundGate.resolve();
    gates.forEach(gate => gate.resolve());
    await Promise.all(pending);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('enforces per-channel background fairness so one slow channel cannot monopolize all four slots', async () => {
  const scheduler = new InvokeScheduler();
  const gates = Array.from({ length: 4 }, deferred);
  const started: string[] = [];
  const firstTwo = [0, 1].map((i) =>
    scheduler.run('host', 'background', 30_000, () => {
      started.push(`sub-${i}`);
      return gates[i]!.promise;
    }, { channel: 'maker:subscription-accounts', request: `sub-${i}` }),
  );
  const filler = [2, 3].map((i) =>
    scheduler.run('host', 'background', 30_000, () => {
      started.push(`cat-${i}`);
      return gates[i]!.promise;
    }, { channel: 'maker:provider:list', request: `cat-${i}` }),
  );
  const thirdSub = scheduler.run('host', 'background', 30_000, async () => {
    started.push('sub-2');
  }, { channel: 'maker:subscription-accounts', request: 'sub-2' });
  const distinctGate = deferred();
  const distinct = scheduler.run('host', 'background', 30_000, () => {
    started.push('agent-status');
    return distinctGate.promise;
  }, { channel: 'maker:agent:status', request: 'status-1' });

  gates[2]!.resolve();
  await flush();
  expect(started).toEqual(['sub-0', 'sub-1', 'cat-2', 'cat-3', 'agent-status']);

  distinctGate.resolve();
  gates.forEach((g) => g.resolve());
  await Promise.all([...firstTwo, ...filler, thirdSub, distinct]);
  expect(started).toEqual(['sub-0', 'sub-1', 'cat-2', 'cat-3', 'agent-status', 'sub-2']);
});

it('cancels pre-sleep queued jobs without misreporting expired or slow diagnostics and ignores NTP jumps', async () => {
  vi.useFakeTimers();
  let mono = 1_000;
  const observed: Array<{ reason: string; waitMs?: number }> = [];
  const scheduler = new InvokeScheduler(
    () => false,
    (_peer, reason, snapshot) => { observed.push({ reason, waitMs: snapshot.waitMs as number | undefined }); },
    () => mono,
  );
  const active = deferred();
  const running = Array.from({ length: 12 }, () =>
    scheduler.run('host', 'foreground', 30_000, () => active.promise),
  );
  const sleptJob = scheduler.run('host', 'background', 30_000, async () => 'stale', {
    channel: 'maker:provider:list',
    request: 'slept-1',
  });
  const sleptRejection = expect(sleptJob).rejects.toMatchObject({
    code: 'BACKPRESSURE',
    message: 'remote invoke expired across system suspend',
  });

  mono += 700_000;
  vi.setSystemTime(Date.now() + 700_000);
  await vi.advanceTimersByTimeAsync(30_000);
  await sleptRejection;
  expect(observed.filter((row) => row.reason === 'expired' || row.reason === 'slow')).toEqual([]);

  const ntpJob = scheduler.run('host', 'foreground', 30_000, async () => 'survived-ntp', {
    channel: 'local-db:sessions:get',
    request: 'ntp-1',
  });
  vi.setSystemTime(Date.now() + 3_600_000);
  mono += 50;
  active.resolve();
  await Promise.all(running);
  await expect(ntpJob).resolves.toBe('survived-ntp');
  expect(observed.filter((row) => row.reason === 'expired' || row.reason === 'slow')).toEqual([]);
});
