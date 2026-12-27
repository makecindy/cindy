import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { REMOTE_AGENT_MAX_POLL_RUNS, REMOTE_AGENT_READ_MAX_BYTES, REMOTE_AGENT_READ_WAIT_MS, type RemoteAgentErrorInfo } from '@cindy/device-link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPeerRestartNoticeTracker } from '../../device-link/peerRestartNotice.js';
import { createSleepTimeoutGate, installSleepAware, REMOTE_AGENT_WAKE_GATE, remoteWakeNow } from '../../sleepAware.js';

import {
  REMOTE_AGENT_CONGESTED_GIVE_UP_MS,
  REMOTE_AGENT_READ_GIVE_UP_MS,
  isRetryableLinkError,
  remoteAgentErrorFrom,
  RemoteAgentPoller,
  type PolledRun,
} from '../controller/poller';
import { remoteAgentInvoker, RemoteAgentRunClient } from '../controller/runClient';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker';
import { admitTaskAction, assertTaskActionCurrent, hasTaskActionAuthorization, TaskActionAuthorizationError } from '../../maker-ipc/taskActionAuthorization';
import { EventLog } from '../eventLog';
import { REMOTE_AGENT_HOST_IDLE_MS } from '../host/runHost';

interface FakeRun {
  log: EventLog;
}

function fakeHost(maxWaitMs = 200) {
  const runs = new Map<string, FakeRun>();
  const calls: Array<{ runs: Array<{ runId: string; cursor: number }>; waitMs?: number }> = [];
  let failNext: Error | null = null;
  const host = {
    runs,
    calls,
    failNext(error: Error) {
      failNext = error;
    },
    add(runId: string) {
      const run = { log: new EventLog(1 << 20) };
      runs.set(runId, run);
      return run.log;
    },
    async invoke(args: unknown[]): Promise<unknown> {
      const request = args[0] as { op: string; runs: Array<{ runId: string; cursor: number }>; waitMs?: number };
      calls.push({ runs: request.runs, waitMs: request.waitMs });
      if (failNext) {
        const error = failNext;
        failNext = null;
        throw error;
      }
      const live = request.runs.flatMap(({ runId, cursor }) => {
        const run = runs.get(runId);
        return run && run.log.isValidCursor(cursor) ? [{ run, cursor }] : [];
      });
      const ready = live.length < request.runs.length || live.some(({ run, cursor }) => run.log.isReady(cursor));
      if (!ready && (request.waitMs ?? 0) > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(finish, Math.min(request.waitMs ?? 0, maxWaitMs));
          const offs = live.map(({ run }) => run.log.onChange(finish));
          function finish() {
            clearTimeout(timer);
            for (const off of offs) off();
            resolve();
          }
        });
      }
      return {
        runs: request.runs.flatMap(({ runId, cursor }): Array<Record<string, unknown>> => {
          const run = runs.get(runId);
          if (!run || !run.log.isValidCursor(cursor)) return [{ runId, cursor, missing: true }];
          const result = run.log.readNow(cursor, REMOTE_AGENT_READ_MAX_BYTES);
          if (!result.data?.length && !result.done) return [];
          return [{
            runId,
            ...(result.from !== cursor ? { from: result.from } : {}),
            cursor: result.cursor,
            ...(result.data?.length ? { data: result.data.toString('base64') } : {}),
            ...(result.done ? { done: true } : {}),
          }];
        }),
      };
    },
  };
  return host;
}

function collector(runId: string) {
  const chunks: Buffer[] = [];
  let done = false;
  let lost: { reason: string; error: RemoteAgentErrorInfo } | null = null;
  const run: PolledRun = {
    runId,
    onData(data, isDone) {
      chunks.push(data);
      if (isDone) done = true;
    },
    onLost(reason, error) {
      lost = { reason, error };
    },
  };
  return {
    run,
    text: () => Buffer.concat(chunks).toString(),
    get done() {
      return done;
    },
    get lost() {
      return lost;
    },
  };
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('multiplexed poll', () => {
  it.each([130, 1000])('refreshes all %i idle runs before host expiry with at most three polls', async count => {
    vi.useFakeTimers();
    const host = fakeHost(REMOTE_AGENT_READ_WAIT_MS);
    const lastRead = new Map<string, number>();
    let inflight = 0;
    let peak = 0;
    const poller = new RemoteAgentPoller(async args => {
      const request = args[0] as { runs: Array<{ runId: string }> };
      expect(request.runs.length).toBeLessThanOrEqual(REMOTE_AGENT_MAX_POLL_RUNS);
      request.runs.forEach(({ runId }) => lastRead.set(runId, Date.now()));
      peak = Math.max(peak, ++inflight);
      try { return await host.invoke(args); } finally { inflight -= 1; }
    });
    const sinks = Array.from({ length: count }, (_, i) => collector(`idle-${i}`));
    for (const sink of sinks) {
      host.add(sink.run.runId);
      lastRead.set(sink.run.runId, Date.now());
      poller.register(sink.run);
    }
    try {
      for (let elapsed = 0; elapsed < REMOTE_AGENT_HOST_IDLE_MS * 2; elapsed += 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(Math.max(...[...lastRead.values()].map(at => Date.now() - at))).toBeLessThan(REMOTE_AGENT_HOST_IDLE_MS);
      }
      expect(peak).toBeLessThanOrEqual(3);
      expect(sinks.every(sink => sink.lost === null)).toBe(true);
    } finally {
      sinks.forEach(sink => poller.unregister(sink.run.runId));
      await vi.advanceTimersByTimeAsync(REMOTE_AGENT_READ_WAIT_MS);
    }
  });
  it('marks only runs with local work as held, and stops once that work ends', async () => {
    const host = fakeHost(20);
    const busy = collector('busy');
    const idle = collector('idle');
    const broken = collector('broken');
    let holding = true;
    busy.run.holdsRemote = () => holding;
    broken.run.holdsRemote = () => { throw new Error('boom'); };
    const sinks = [busy, idle, broken];
    for (const sink of sinks) host.add(sink.run.runId);
    const poller = new RemoteAgentPoller((args) => host.invoke(args));
    const held = (call: (typeof host.calls)[number]) =>
      (call.runs as Array<{ runId: string; hold?: true }>).filter((run) => run.hold).map((run) => run.runId);
    try {
      for (const sink of sinks) poller.register(sink.run);
      await until(() => host.calls.some((call) => call.runs.length === 3));
      expect(held(host.calls.find((call) => call.runs.length === 3)!)).toEqual(['busy']);
      holding = false;
      const seen = host.calls.length;
      await until(() => host.calls.length > seen + 2);
      expect(held(host.calls.at(-1)!)).toEqual([]);
      expect(sinks.every((sink) => sink.lost === null)).toBe(true);
    } finally {
      sinks.forEach((sink) => poller.unregister(sink.run.runId));
    }
  });

  it('keeps pulling a run registered during a long wait, without waiting for the old poll to time out', async () => {
    const host = fakeHost(10_000);
    const poller = new RemoteAgentPoller((args) => host.invoke(args));
    const first = randomUUID();
    const second = randomUUID();
    host.add(first).append({ step: 'started' });
    const firstSink = collector(first);
    poller.register(firstSink.run);
    await until(() => firstSink.text().includes('started'));
    const secondLog = host.add(second);
    const secondSink = collector(second);
    poller.register(secondSink.run);
    secondLog.append({ step: 'projection' });
    await until(() => secondSink.text().includes('projection'));
    const startedAt = Date.now();
    secondLog.append({ step: 'started' });
    await until(() => secondSink.text().includes('"started"'), 2_000);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    host.runs.get(first)!.log.end();
    secondLog.end();
    await until(() => firstSink.done && secondSink.done);
  });

  it('pulls a run registered behind two idle long waits within one round trip', async () => {
    vi.useFakeTimers();
    const host = fakeHost(REMOTE_AGENT_READ_WAIT_MS);
    const poller = new RemoteAgentPoller((args) => host.invoke(args));
    const sinks = [randomUUID(), randomUUID(), randomUUID()].map((runId) => {
      host.add(runId);
      return collector(runId);
    });
    poller.register(sinks[0].run);
    poller.register(sinks[1].run);
    await vi.advanceTimersByTimeAsync(1);
    poller.register(sinks[2].run);
    for (const data of ['open', 'initialize', 'fs/getMetadata']) {
      const appendedAt = Date.now();
      host.runs.get(sinks[2].run.runId)!.log.append({ t: 'ws', kind: 'message', data });
      await vi.waitFor(() => expect(sinks[2].text()).toContain(data));
      expect(Date.now() - appendedAt).toBeLessThan(1_000);
    }
    const fourth = collector(randomUUID());
    host.add(fourth.run.runId).append({ step: 'fourth-started' });
    poller.register(fourth.run);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(fourth.text()).toContain('fourth-started');
    for (const run of host.runs.values()) run.log.end();
    await vi.advanceTimersByTimeAsync(REMOTE_AGENT_READ_WAIT_MS);
    expect(sinks.every((sink) => sink.done)).toBe(true);
    expect(fourth.done).toBe(true);
  });

  it.each([12, 130])('delivers %i runs exactly once with at most three polls in flight', async count => {
    const host = fakeHost();
    let inflight = 0;
    let peak = 0;
    const poller = new RemoteAgentPoller(async (args) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      try {
        return await host.invoke(args);
      } finally {
        inflight -= 1;
      }
    });
    const ids = Array.from({ length: count }, () => randomUUID());
    const logs = ids.map((runId) => host.add(runId));
    const sinks = ids.map((runId) => collector(runId));
    for (const sink of sinks) poller.register(sink.run);
    for (let round = 0; round < 5; round += 1) {
      logs.forEach((log, index) => log.append({ run: index, round }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    for (const log of logs) log.end();
    await until(() => sinks.every((sink) => sink.done));
    sinks.forEach((sink, index) => {
      const expected = Array.from({ length: 5 }, (_, round) => `${JSON.stringify({ run: index, round })}\n`).join('');
      expect(sink.text()).toBe(expected);
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(poller.size).toBe(0);
  });

  it('drops data already delivered by an overlapping poll', async () => {
    const r = randomUUID();
    const other = randomUUID();
    const sink = collector(r);
    const second = collector(other);
    const whole = Buffer.from('{"a":1}\n{"b":2}\n');
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const seen: Array<Array<{ runId: string; cursor: number }>> = [];
    const poller = new RemoteAgentPoller(async (args) => {
      const request = args[0] as { runs: Array<{ runId: string; cursor: number }> };
      seen.push(request.runs);
      const call = seen.length;
      if (call === 1) {
        await firstHeld;
        return { runs: [{ runId: r, cursor: 8, data: whole.subarray(0, 8).toString('base64') }] };
      }
      if (call === 2) {
        releaseFirst();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { runs: [{ runId: r, cursor: 16, data: whole.toString('base64') }, { runId: other, cursor: 0, done: true }] };
      }
      return { runs: [{ runId: r, from: 16, cursor: 16, done: true }] };
    });
    poller.register(sink.run);
    poller.register(second.run);
    await until(() => sink.done && second.done);
    expect(seen[1].find((item) => item.runId === r)?.cursor).toBe(0);
    expect(sink.text()).toBe('{"a":1}\n{"b":2}\n');
  });

  it('rejects streams whose data does not match the cursor or leaves a gap', async () => {
    const a = randomUUID();
    const mismatch = collector(a);
    new RemoteAgentPoller(async () => ({ runs: [{ runId: a, cursor: 10, data: Buffer.from('xy').toString('base64') }] }))
      .register(mismatch.run);
    await until(() => !!mismatch.lost);
    expect(mismatch.lost!.error.code).toBe('REMOTE_AGENT_INVALID');

    const b = randomUUID();
    const gap = collector(b);
    new RemoteAgentPoller(async () => ({ runs: [{ runId: b, from: 4, cursor: 6, data: Buffer.from('xy').toString('base64') }] }))
      .register(gap.run);
    await until(() => !!gap.lost);
    expect(gap.lost!.error.code).toBe('REMOTE_AGENT_INVALID');

    const garbage = collector(randomUUID());
    new RemoteAgentPoller(async () => ({ runs: 'nope' })).register(garbage.run);
    await until(() => !!garbage.lost);
    expect(garbage.lost!.error.code).toBe('REMOTE_AGENT_INVALID');
  });
  it('re-reads from the same cursor after a link reset and reports runs the other computer no longer has', async () => {
    const host = fakeHost();
    const keptId = randomUUID();
    const log = host.add(keptId);
    const kept = collector(keptId);
    const gone = collector(randomUUID());
    const poller = new RemoteAgentPoller((args) => host.invoke(args));
    log.append({ n: 1 });
    host.failNext(Object.assign(new Error('peer reset'), { code: 'PEER_RESET' }));
    poller.register(kept.run);
    poller.register(gone.run);
    await until(() => !!gone.lost);
    expect(gone.lost!.reason).toBe('missing');
    log.append({ n: 2 });
    log.end();
    await until(() => kept.done, 5_000);
    expect(kept.text()).toBe('{"n":1}\n{"n":2}\n');
  });

  it.each(['retained', 'missing', 'access revoked', 'share paused', 'expired'] as const)(
    'keeps upgrade recovery on the original read until the run is %s', async outcome => {
      vi.useFakeTimers();
      const host = fakeHost();
      const sink = collector(randomUUID());
      const stream = host.add(sink.run.runId);
      stream.append({ text: 'before' });
      const recoverAuthorization = vi.fn(async () => {});
      if (outcome === 'access revoked' || outcome === 'share paused') {
        sink.run.recoverAuthorization = recoverAuthorization;
      }
      let failure: { code: string; message: string } | undefined;
      const invoke = remoteAgentInvoker('host', async (_device, _channel, args) => failure
        ? { ok: false, error: failure }
        : { ok: true, result: await host.invoke(args) });
      const poller = new RemoteAgentPoller(invoke);
      try {
        poller.register(sink.run);
        await vi.advanceTimersByTimeAsync(1);
        const cursor = Buffer.byteLength(sink.text());
        expect(cursor).toBeGreaterThan(0);
        expect(isRetryableLinkError(new Error('CINDY_APP_UPGRADING'))).toBe(false);
        failure = { code: 'IPC_ERROR', message: 'CINDY_APP_UPGRADING' };
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sink.lost).toBeNull();
        expect(poller.size).toBe(1);
        if (outcome === 'expired') {
          await vi.advanceTimersByTimeAsync(65_000);
          failure = { code: 'DEVICE_OFFLINE', message: 'device offline' };
          await vi.advanceTimersByTimeAsync(25_000);
          expect(sink.lost).toBeNull();
          failure = { code: 'IPC_ERROR', message: 'CINDY_APP_UPGRADING' };
          await vi.advanceTimersByTimeAsync(REMOTE_AGENT_READ_GIVE_UP_MS - 100_000);
          expect(sink.lost?.reason).toBe('unreachable');
          return;
        }
        failure = undefined;
        if (outcome === 'missing') host.runs.delete(sink.run.runId);
        if (outcome === 'access revoked') failure = { code: 'ACCESS_REVOKED', message: 'access revoked' };
        if (outcome === 'share paused') failure = { code: 'ACCESS_REVOKED', message: '[REMOTE_AGENT_SHARE_PAUSED] share paused' };
        stream.append({ text: 'after' });
        stream.end();
        poller.wake();
        await vi.advanceTimersByTimeAsync(1);
        if (outcome === 'access revoked' || outcome === 'share paused') {
          expect(sink.lost?.reason).toBe('read-failed');
          expect(sink.lost?.error.code).toBe(outcome === 'share paused' ? 'REMOTE_AGENT_SHARE_PAUSED' : 'REMOTE_AGENT_ACCESS_DENIED');
          expect(recoverAuthorization).not.toHaveBeenCalled();
          return;
        }
        expect(host.calls.at(-1)?.runs).toEqual([{ runId: sink.run.runId, cursor }]);
        if (outcome === 'missing') expect(sink.lost?.reason).toBe('missing');
        else {
          expect(sink.lost).toBeNull();
          expect(sink.done).toBe(true);
          expect(sink.text()).toBe('{"text":"before"}\n{"text":"after"}\n');
        }
      } finally {
        poller.unregister(sink.run.runId);
        vi.useRealTimers();
      }
    },
  );

  it('resets the upgrade outage budget only after a successful read', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const sink = collector(randomUUID());
    const stream = host.add(sink.run.runId);
    stream.append({ sequence: 1 });
    let failure: { code: string; message: string } | undefined;
    const upgrading = { code: 'IPC_ERROR', message: 'CINDY_APP_UPGRADING' };
    const offline = { code: 'DEVICE_OFFLINE', message: 'device offline' };
    const poller = new RemoteAgentPoller(remoteAgentInvoker('host', async (_peer, _channel, args) => failure
      ? { ok: false, error: failure }
      : { ok: true, result: await host.invoke(args) }));
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      failure = upgrading;
      await vi.advanceTimersByTimeAsync(35_000);
      failure = offline;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sink.lost).toBeNull();
      failure = undefined;
      stream.append({ sequence: 2 });
      poller.wake();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sink.text()).toBe('{"sequence":1}\n{"sequence":2}\n');
      failure = offline;
      await vi.advanceTimersByTimeAsync(25_000);
      failure = upgrading;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(sink.lost).toBeNull();
      failure = undefined;
      stream.append({ sequence: 3 });
      stream.end();
      poller.wake();
      await vi.advanceTimersByTimeAsync(1);
      expect(sink.done).toBe(true);
      expect(sink.text()).toBe('{"sequence":1}\n{"sequence":2}\n{"sequence":3}\n');
    } finally {
      poller.unregister(sink.run.runId);
    }
  });

  it.each(['claude-code', 'acp', 'mixed', 'empty-then-running', 'offline', 'timeout'] as const)(
    'preserves startup and running poll boundaries (%s)', async mode => {
      vi.useFakeTimers();
      const host = fakeHost();
      const polls: string[][] = [];
      const startupTransportError = mode === 'offline' ? 'DEVICE_OFFLINE' : mode === 'timeout' ? 'INVOKE_TIMEOUT' : null;
      let pollError: string | null = null;
      const poller = new RemoteAgentPoller(remoteAgentInvoker('host', async (_peer, _channel, args) => {
        const req = args[0] as { op: string; runId: string; runs: { runId: string }[] };
        if (req.op === 'open') {
          host.add(req.runId);
          return { ok: true };
        }
        polls.push(req.runs.map(run => run.runId));
        return pollError
          ? { ok: false, error: { code: pollError === 'CINDY_APP_UPGRADING' ? 'IPC_ERROR' : pollError, message: pollError } }
          : { ok: true, result: await host.invoke(args) };
      }));
      const makeRun = () => {
        const closed = vi.fn();
        const client = new RemoteAgentRunClient(randomUUID(), poller, {
          onClosed: closed, onEvent() {}, onState() {}, onWs() {},
          onRequest: async () => ({ type: 'callback' }),
        }, randomUUID);
        return { client, closed };
      };
      const running = makeRun();
      const starting = makeRun();
      const startRunning = async () => {
        const result = running.client.open('claude-code', {});
        await vi.advanceTimersByTimeAsync(1);
        host.runs.get(running.client.runId)!.log.append({ t: 'started', handle: { id: 'native-fixture' } });
        await vi.advanceTimersByTimeAsync(300);
        await expect(result).resolves.toEqual({ id: 'native-fixture' });
      };
      try {
        if (mode === 'mixed') await startRunning();
        pollError = startupTransportError ?? 'CINDY_APP_UPGRADING';
        const result = starting.client.open(mode === 'claude-code' ? mode : 'acp', {}).catch(error => error);
        await vi.advanceTimersByTimeAsync(10);
        if (startupTransportError) {
          expect(polls).toContainEqual([starting.client.runId]);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(starting.closed).not.toHaveBeenCalled();
          pollError = null;
          host.runs.get(starting.client.runId)!.log.append({ t: 'started', handle: { id: 'native-fixture' } });
          poller.wake();
          await vi.advanceTimersByTimeAsync(1);
          await expect(result).resolves.toEqual({ id: 'native-fixture' });
          return;
        }
        expect(starting.closed).toHaveBeenCalledExactlyOnceWith('read-failed',
          expect.objectContaining({ message: expect.stringContaining('CINDY_APP_UPGRADING') }), false);
        expect(await result).toMatchObject({ message: expect.stringContaining('CINDY_APP_UPGRADING') });
        if (mode === 'mixed') {
          expect(polls).toContainEqual([running.client.runId, starting.client.runId]);
          expect(poller.size).toBe(1);
          expect(running.closed).not.toHaveBeenCalled();
          pollError = null;
          host.runs.get(running.client.runId)!.log.end();
          poller.wake();
          await vi.advanceTimersByTimeAsync(1);
          expect(running.closed).toHaveBeenCalledExactlyOnceWith('ended', undefined, false);
        } else {
          expect(poller.size).toBe(0);
        }
        if (mode === 'empty-then-running') {
          await vi.advanceTimersByTimeAsync(90_000);
          host.add(running.client.runId);
          poller.register(running.client);
          await vi.advanceTimersByTimeAsync(100_000);
          expect(running.closed).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(running.closed).toHaveBeenCalledWith('unreachable', expect.anything(), false);
        }
      } finally {
        starting.client.abandon('test cleanup');
        running.client.abandon('test cleanup');
      }
    },
  );

  it.each(['DEVICE_OFFLINE', 'DEVICE_UNRESPONSIVE'])('ends refused polls and bounds a persistent %s outage', async code => {
    const refused = collector(randomUUID());
    new RemoteAgentPoller(async () => {
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });
    }).register(refused.run);
    await until(() => !!refused.lost);
    expect(refused.lost!.error.code).toBe('CHANNEL_NOT_ALLOWED');

    vi.useFakeTimers();
    let t = 0;
    const offline = collector(randomUUID());
    let attempts = 0;
    const poller = new RemoteAgentPoller(async () => {
      attempts += 1;
      throw Object.assign(new Error('target device is unavailable'), { code });
    }, undefined, () => t);
    poller.register(offline.run);
    for (let step = 0; step < 40 && !offline.lost; step += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      t += 5_000;
    }
    expect(offline.lost!.reason).toBe('unreachable');
    expect(attempts).toBeGreaterThan(5);
  });

  it.each(['live', 'collected'] as const)('keeps the original reader past a three-minute outage when the run is %s', async remoteState => {
    vi.useFakeTimers();
    const host = fakeHost();
    const sink = collector(randomUUID());
    const log = host.add(sink.run.runId);
    log.append({ text: 'before' });
    const onInterrupted = vi.fn(() => true);
    sink.run.onReadInterrupted = onInterrupted;
    let online = true;
    const poller = new RemoteAgentPoller(async args => {
      if (!online) throw Object.assign(new Error('Offline'), { code: 'DEVICE_OFFLINE' });
      return host.invoke(args);
    });
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      const cursor = Buffer.byteLength(sink.text());
      online = false;
      await vi.advanceTimersByTimeAsync(200_000);
      expect(onInterrupted).toHaveBeenCalledOnce();
      expect(onInterrupted).toHaveBeenCalledWith(cursor);
      expect(sink.lost).toBeNull();
      if (remoteState === 'collected') host.runs.delete(sink.run.runId);
      else {
        log.append({ text: 'after' });
        log.end();
      }
      online = true;
      poller.wake();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(host.calls.some(call => call.runs.some(run => run.runId === sink.run.runId && run.cursor === cursor))).toBe(true);
      if (remoteState === 'collected') expect(sink.lost?.reason).toBe('missing');
      else expect(sink.text()).toBe('{"text":"before"}\n{"text":"after"}\n');
    } finally {
      poller.unregister(sink.run.runId);
    }
  });

  it.each([
    { mode: 'enforce', path: 'reconnects', suspend: true, outcome: 'resume' },
    { mode: 'enforce', path: 'honors an expired run response after wake', suspend: true, outcome: 'missing' },
    { mode: 'enforce', path: 'reports a failed reconnect', suspend: true, outcome: 'offline' },
    { mode: 'enforce', path: 'reports a real outage while awake', suspend: false, outcome: 'offline' },
    { mode: 'shadow', path: 'only logs during sleep', suspend: true, outcome: 'offline' },
  ] as const)('$mode $path using the original run and cursor', async ({ mode, suspend, outcome }) => {
    vi.useFakeTimers();
    const power = new EventEmitter();
    const log = vi.fn();
    const sleep = installSleepAware({
      platform: 'darwin', mode,
      subscribe: (event, listener) => { power.on(event, listener); return () => { power.off(event, listener); }; },
      now: Date.now, getSystemIdleTime: () => Infinity, startSampling: () => () => {}, log,
    });
    const host = fakeHost();
    const sink = collector(randomUUID());
    const runLog = host.add(sink.run.runId);
    runLog.append({ n: 1 });
    let online = true;
    const requests: Array<{ op: string; runs: Array<{ runId: string; cursor: number }> }> = [];
    const invoke = remoteAgentInvoker('host', async (_device, _channel, args) => {
      requests.push(args[0] as typeof requests[number]);
      if (!online) throw createDeviceUnresponsiveError('host');
      return { ok: true, result: await host.invoke(args) };
    });
    const poller = new RemoteAgentPoller(
      invoke, undefined, Date.now, undefined, undefined, undefined, undefined, undefined,
      createSleepTimeoutGate('remote-agent-stream'),
    );
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      expect(sink.text()).toBe('{"n":1}\n');
      const cursor = Buffer.byteLength(sink.text());
      if (suspend) power.emit('suspend');
      online = false;
      await vi.advanceTimersByTimeAsync(REMOTE_AGENT_CONGESTED_GIVE_UP_MS + 10_000);
      if (!suspend || mode === 'shadow') {
        expect(sink.lost?.reason).toBe('unreachable');
        expect(log.mock.calls.some(([message]) => message === 'would-hold')).toBe(mode === 'shadow');
        return;
      }

      expect(sink.lost).toBeNull();
      expect(poller.size).toBe(1);
      power.emit('resume');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sink.lost).toBeNull();
      const attemptsWhileSleeping = requests.length;
      if (outcome === 'resume') {
        runLog.append({ n: 2 });
        runLog.end();
      } else if (outcome === 'missing') {
        host.runs.delete(sink.run.runId);
      }
      online = outcome !== 'offline';
      power.emit('unlock-screen');
      await vi.advanceTimersByTimeAsync(1);
      expect(requests.length).toBeGreaterThan(attemptsWhileSleeping);
      expect(requests.slice(attemptsWhileSleeping).every(request =>
        request.op === 'poll' && request.runs[0].runId === sink.run.runId && request.runs[0].cursor === cursor)).toBe(true);
      if (outcome === 'resume') {
        expect(sink.text()).toBe('{"n":1}\n{"n":2}\n');
        expect(sink.done).toBe(true);
        expect(sink.lost).toBeNull();
        expect(poller.size).toBe(0);
      } else if (outcome === 'missing') {
        expect(sink.lost).toMatchObject({ reason: 'missing', error: { code: 'REMOTE_AGENT_EXPIRED' } });
        expect(poller.size).toBe(0);
      } else {
        expect(sink.lost).toBeNull();
        await vi.advanceTimersByTimeAsync(REMOTE_AGENT_READ_GIVE_UP_MS + 10_000);
        expect(sink.lost?.reason).toBe('unreachable');
      }
    } finally {
      poller.unregister(sink.run.runId);
      sleep();
    }
  });

  it.each(['live', 'missing', 'offline'] as const)('keeps the original cursor through shadow sleep and a slow reconnect (%s)', async outcome => {
    vi.useFakeTimers();
    const power = new EventEmitter();
    const stop = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => { power.on(event, listener); return () => { power.off(event, listener); }; },
      now: Date.now, monotonicNow: Date.now, getSystemIdleTime: () => Infinity, startSampling: () => () => {}, log: vi.fn(),
    });
    const sink = collector(randomUUID());
    const host = fakeHost();
    const runLog = host.add(sink.run.runId);
    runLog.append({ n: 1 });
    let online = true;
    const poller = new RemoteAgentPoller(
      async args => {
        if (!online) throw createDeviceUnresponsiveError('host');
        return host.invoke(args);
      }, undefined, Date.now, undefined, undefined, undefined, undefined, undefined,
      { now: remoteWakeNow, hold: REMOTE_AGENT_WAKE_GATE.isHeld, subscribeAwake: REMOTE_AGENT_WAKE_GATE.subscribeAwake },
    );
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      expect(sink.text()).toBe('{"n":1}\n');
      const cursor = Buffer.byteLength(sink.text());
      online = false;
      await vi.advanceTimersByTimeAsync(REMOTE_AGENT_READ_GIVE_UP_MS - 5_000);
      power.emit('suspend');
      await vi.advanceTimersByTimeAsync(320_000);
      power.emit('resume');
      await vi.advanceTimersByTimeAsync(5_400);
      expect(sink.lost).toBeNull();
      power.emit('suspend');
      await vi.advanceTimersByTimeAsync(620_000);
      power.emit('resume');
      power.emit('unlock-screen');
      await vi.advanceTimersByTimeAsync(7_700);
      expect(sink.lost).toBeNull();
      if (outcome === 'live') {
        runLog.append({ n: 2 });
        runLog.end();
      } else if (outcome === 'missing') {
        host.runs.delete(sink.run.runId);
      }
      online = outcome !== 'offline';
      await vi.advanceTimersByTimeAsync(20_000);
      if (outcome === 'live') {
        expect(host.calls.at(-1)?.runs[0]).toEqual({ runId: sink.run.runId, cursor });
        expect(sink.text()).toBe('{"n":1}\n{"n":2}\n');
        expect(sink.done).toBe(true);
      } else {
        expect(sink.lost?.reason).toBe(outcome === 'missing' ? 'missing' : 'unreachable');
      }
    } finally {
      poller.unregister(sink.run.runId);
      stop();
    }
  });

  it('keeps the full reconnect budget after a locked shadow user-input false wake during sleep', async () => {
    vi.useFakeTimers();
    const power = new EventEmitter();
    let sample: (() => void) | undefined;
    let idleSeconds = Number.POSITIVE_INFINITY;
    const stop = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => { power.on(event, listener); return () => { power.off(event, listener); }; },
      now: Date.now,
      monotonicNow: Date.now,
      getSystemIdleTime: () => idleSeconds,
      startSampling: (listener) => { sample = listener; return () => { sample = undefined; }; },
      log: vi.fn(),
    });
    const sink = collector(randomUUID());
    const host = fakeHost();
    const runLog = host.add(sink.run.runId);
    runLog.append({ n: 1 });
    let online = true;
    const poller = new RemoteAgentPoller(
      async args => {
        if (!online) throw createDeviceUnresponsiveError('host');
        return host.invoke(args);
      }, undefined, Date.now, undefined, undefined, undefined, undefined, undefined,
      { now: remoteWakeNow, hold: REMOTE_AGENT_WAKE_GATE.isHeld, subscribeAwake: REMOTE_AGENT_WAKE_GATE.subscribeAwake },
    );
    const tickSample = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        sample?.();
      }
    };
    const jump = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      sample?.();
      await Promise.resolve();
    };
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      const cursor = Buffer.byteLength(sink.text());
      power.emit('lock-screen');
      power.emit('suspend');
      online = false;
      await jump(143_000);
      idleSeconds = 8;
      await tickSample(10_000);
      idleSeconds = Number.POSITIVE_INFINITY;
      await jump(55_000);
      await jump(300_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sink.lost).toBeNull();
      power.emit('resume');
      await tickSample(2_500);
      power.emit('unlock-screen');
      await vi.advanceTimersByTimeAsync(24_000);
      expect(sink.lost).toBeNull();
      runLog.append({ n: 2 });
      runLog.end();
      online = true;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(host.calls.at(-1)?.runs[0]).toEqual({ runId: sink.run.runId, cursor });
      expect(sink.done).toBe(true);
    } finally {
      poller.unregister(sink.run.runId);
      stop();
    }
  });

  it('does not count sleep toward a temporary share refusal outage', async () => {
    vi.useFakeTimers();
    const power = new EventEmitter();
    const stop = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => { power.on(event, listener); return () => { power.off(event, listener); }; },
      now: Date.now, monotonicNow: Date.now, getSystemIdleTime: () => Infinity, startSampling: () => () => {}, log: vi.fn(),
    });
    const sink = collector(randomUUID());
    const host = fakeHost();
    const runLog = host.add(sink.run.runId);
    runLog.append({ n: 1 });
    let shareUnavailable = false;
    const gate = {
      now: remoteWakeNow,
      shareRefusalNow: createSleepTimeoutGate('remote-agent-stream').now,
      hold: REMOTE_AGENT_WAKE_GATE.isHeld,
      subscribeAwake: REMOTE_AGENT_WAKE_GATE.subscribeAwake,
    };
    const poller = new RemoteAgentPoller(async args => {
      if (shareUnavailable) throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] temporarily unavailable');
      return host.invoke(args);
    }, undefined, Date.now, undefined, undefined, undefined, undefined, undefined, gate);
    try {
      poller.register(sink.run);
      await vi.advanceTimersByTimeAsync(1);
      expect(sink.text()).toBe('{"n":1}\n');
      shareUnavailable = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sink.lost).toBeNull();
      power.emit('suspend');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      power.emit('resume');
      power.emit('unlock-screen');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sink.lost).toBeNull();
      shareUnavailable = false;
      runLog.append({ n: 2 });
      runLog.end();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sink.text()).toBe('{"n":1}\n{"n":2}\n');
      expect(sink.done).toBe(true);
      expect(sink.lost).toBeNull();
    } finally {
      poller.unregister(sink.run.runId);
      stop();
    }
  });

  it.each(['DEVICE_UNRESPONSIVE', 'REMOTE_AGENT_SHARE_UNAVAILABLE', 'serialized-share-unavailable'])('keeps the cursor through a %s outage while another controller keeps polling', async code => {
    vi.useFakeTimers();
    const host = fakeHost();
    const affected = collector(randomUUID());
    const healthy = collector(randomUUID());
    const affectedLog = host.add(affected.run.runId);
    const healthyLog = host.add(healthy.run.runId);
    affectedLog.append({ n: 1 });
    healthyLog.append({ n: 10 });
    const requests: Array<{ op: string; runs: Array<{ runId: string; cursor: number }> }> = [];
    let circuitOpen = true;
    const poller = new RemoteAgentPoller(remoteAgentInvoker('host', async (_device, _channel, args) => {
      requests.push(args[0] as typeof requests[number]);
      if (requests.length > 1 && circuitOpen) {
        if (code === 'DEVICE_UNRESPONSIVE') throw createDeviceUnresponsiveError('host');
        if (code === 'serialized-share-unavailable') throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] temporarily unavailable');
        return { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_SHARE_UNAVAILABLE] temporarily unavailable' } };
      }
      return { ok: true, result: await host.invoke(args) };
    }));
    const other = new RemoteAgentPoller(args => host.invoke(args));
    try {
      poller.register(affected.run);
      other.register(healthy.run);
      await vi.advanceTimersByTimeAsync(1);
      expect(affected.text()).toBe('{"n":1}\n');
      expect(affected.lost).toBeNull();
      expect(poller.size).toBe(1);

      healthyLog.append({ n: 11 });
      healthyLog.end();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(healthy.text()).toBe('{"n":10}\n{"n":11}\n');
      expect(healthy.done).toBe(true);
      expect(healthy.lost).toBeNull();
      expect(affected.lost).toBeNull();
      expect(requests.length).toBeGreaterThan(2);
      expect(requests.slice(1).every(request => request.runs[0].cursor === Buffer.byteLength(affected.text()))).toBe(true);

      affectedLog.append({ n: 2 });
      affectedLog.end();
      circuitOpen = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(affected.text()).toBe('{"n":1}\n{"n":2}\n');
      expect(affected.done).toBe(true);
      expect(affected.lost).toBeNull();
      expect(poller.size).toBe(0);
      expect(requests.every(request => request.op === 'poll')).toBe(true);
    } finally {
      poller.unregister(affected.run.runId);
      other.unregister(healthy.run.runId);
    }
  });

  it.each(['DEVICE_UNRESPONSIVE', 'REMOTE_AGENT_SHARE_UNAVAILABLE'])('cancels %s retries when the run is unregistered', async code => {
    vi.useFakeTimers();
    const sink = collector(randomUUID());
    const invoke = vi.fn(async () => { throw Object.assign(new Error(code), { code }); });
    const poller = new RemoteAgentPoller(invoke);
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(1);
    expect(sink.lost).toBeNull();
    expect(poller.size).toBe(1);
    poller.unregister(sink.run.runId);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(invoke).toHaveBeenCalledOnce();
    expect(sink.lost).toBeNull();
    expect(poller.size).toBe(0);
  });

  it.each(['ACCESS_REVOKED', 'REMOTE_AGENT_SHARE_UNAVAILABLE'])('bounds temporary %s by the link outage window', async code => {
    vi.useFakeTimers();
    let failure = 'DEVICE_OFFLINE';
    const sink = collector(randomUUID());
    const recoverAuthorization = vi.fn(() => new Promise<void>(() => undefined));
    sink.run.recoverAuthorization = recoverAuthorization;
    const { remoteAgentInvoker } = await import('../controller/runClient');
    const poller = new RemoteAgentPoller(remoteAgentInvoker('d', async () => ({
      ok: false, error: { code: failure, message: 'refused by target device' },
    })));
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(1);
    failure = code;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.lost).toBeNull();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(sink.lost?.reason).toBe('unreachable');
    expect(recoverAuthorization).toHaveBeenCalledOnce();

    const firstFailure = collector(randomUUID());
    const firstRecovery = vi.fn(() => new Promise<void>(() => undefined));
    firstFailure.run.recoverAuthorization = firstRecovery;
    const firstPoller = new RemoteAgentPoller(async () => { throw Object.assign(new Error(code), { code }); });
    firstPoller.register(firstFailure.run);
    await vi.advanceTimersByTimeAsync(1);
    if (code === 'REMOTE_AGENT_SHARE_UNAVAILABLE') {
      expect(firstFailure.lost).toBeNull();
      await vi.advanceTimersByTimeAsync(130_000);
      expect(firstFailure.lost?.reason).toBe('unreachable');
      expect(firstPoller.size).toBe(0);
    }
    expect(firstRecovery).toHaveBeenCalledTimes(code === 'REMOTE_AGENT_SHARE_UNAVAILABLE' ? 1 : 0);
    expect(firstFailure.lost?.error.code).toBe(code);
    expect(recoverAuthorization).toHaveBeenCalledOnce();
  });

  it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED', 'REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_SHARE_REMOVED'])('does not recover an initial explicit %s denial', async code => {
    vi.useFakeTimers();
    const sink = collector(randomUUID());
    const recoverAuthorization = vi.fn(async () => undefined);
    sink.run.recoverAuthorization = recoverAuthorization;
    const invoke = vi.fn(async () => ({ ok: false, error: {
      code,
      message: code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED'
        ? '[REMOTE_AGENT_SHARE_UNAVAILABLE] unavailable'
        : `[${code}] denied`,
    } }));
    const poller = new RemoteAgentPoller(remoteAgentInvoker('host', invoke));
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(sink.lost?.reason).toBe('read-failed');
    expect(poller.size).toBe(0);
    expect(invoke).toHaveBeenCalledOnce();
    expect(recoverAuthorization).not.toHaveBeenCalled();
  });

  it('resumes polling after temporary share refusal without replaying data', async () => {
    vi.useFakeTimers();
    const sink = collector(randomUUID());
    let failure: string | null = 'DEVICE_OFFLINE';
    const poller = new RemoteAgentPoller(async () => {
      if (failure) throw Object.assign(new Error(failure), { code: failure });
      return { runs: [{ runId: sink.run.runId, cursor: 2, data: Buffer.from('ok').toString('base64'), done: true }] };
    });
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(1);
    failure = 'REMOTE_AGENT_SHARE_UNAVAILABLE';
    await vi.advanceTimersByTimeAsync(5_000);
    failure = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sink.lost).toBeNull();
    expect(sink.text()).toBe('ok');
    expect(sink.done).toBe(true);
  });

  it('keeps polling through an open device circuit and resumes once it closes', async () => {
    vi.useFakeTimers();
    const sink = collector(randomUUID());
    let circuitOpen = true;
    const { remoteAgentInvoker } = await import('../controller/runClient');
    const poller = new RemoteAgentPoller(remoteAgentInvoker('d', async () => {
      if (circuitOpen) {
        throw Object.assign(new Error('target device d is unresponsive (circuit open)'), { code: 'DEVICE_UNRESPONSIVE' });
      }
      return { ok: true, result: { runs: [{ runId: sink.run.runId, cursor: 2, data: Buffer.from('ok').toString('base64'), done: true }] } };
    }));
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.lost).toBeNull();
    circuitOpen = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sink.lost).toBeNull();
    expect(sink.text()).toBe('ok');
    expect(sink.done).toBe(true);
  });

  it('slows down when the other computer keeps answering immediately with nothing new', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const sink = collector(randomUUID());
    new RemoteAgentPoller(async () => {
      polls += 1;
      return { runs: [] };
    }).register(sink.run);
    await vi.advanceTimersByTimeAsync(0);
    const burst = polls;
    expect(burst).toBeLessThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(polls).toBeLessThanOrEqual(burst + 4);
  });

  it('asks for smaller polls after timeouts and sizes them from the measured return speed', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const asked: number[] = [];
    const replies: Array<{ cursor: number; resolve(raw: unknown): void }> = [];
    const runId = randomUUID();
    const sink = collector(runId);
    let timeouts = 7;
    new RemoteAgentPoller(async (args) => {
      const request = args[0] as { maxBytes?: number; runs: Array<{ cursor: number }> };
      asked.push(request.maxBytes ?? -1);
      if (timeouts > 0) {
        timeouts -= 1;
        throw Object.assign(new Error('INVOKE_TIMEOUT: no reply'), { code: 'INVOKE_TIMEOUT' });
      }
      return new Promise((resolve) => replies.push({ cursor: request.runs[0].cursor, resolve }));
    }, undefined, () => clock).register(sink.run);
    for (let i = 0; i < 20 && replies.length === 0; i++) await vi.advanceTimersByTimeAsync(5_000);
    const full = 1536 * 1024, min = 64 * 1024;
    expect(asked.slice(0, 8)).toEqual([full, full / 2, full / 4, full / 8, full / 16, min, min, min]);
    const data = Buffer.alloc(256 * 1024, 'a');
    const reply = () => {
      const { cursor, resolve } = replies.shift()!;
      resolve({ runs: [{ runId, from: cursor, cursor: cursor + data.length, data: data.toString('base64') }] });
    };
    clock += 10_000;
    reply();
    for (let i = 0; i < 5 && asked.at(-1) !== 256 * 1024; i++) await vi.advanceTimersByTimeAsync(0);
    expect(asked.at(-1)).toBe(256 * 1024);
    clock += 100;
    reply();
    for (let i = 0; i < 5 && asked.at(-1) !== full; i++) await vi.advanceTimersByTimeAsync(0);
    expect(asked.at(-1)).toBe(full);
    expect(sink.lost).toBeNull();
  });
});

describe('link errors', () => {
  it.each([
    ['INVOKE_TIMEOUT', 'no invoke-result within 30000ms after first socket write', 'REMOTE_AGENT_TIMEOUT', true],
    ['TIMEOUT', 'request timed out', 'REMOTE_AGENT_TIMEOUT', true],
    ['BACKPRESSURE', 'request expired before socket write within 10000ms', 'REMOTE_AGENT_LINK_BUSY', true],
    ['BACKPRESSURE', '[REMOTE_AGENT_SHARE_UNAVAILABLE] shared request failed before socket write', 'REMOTE_AGENT_LINK_BUSY', true],
    ['DEVICE_UNRESPONSIVE', 'target device host is unresponsive (circuit open)', 'REMOTE_AGENT_UNRESPONSIVE', true],
    ['DEVICE_OFFLINE', 'target device is offline', 'REMOTE_AGENT_OFFLINE', true],
    ['ACCESS_REVOKED', 'access revoked', 'REMOTE_AGENT_ACCESS_DENIED', false],
    ['REMOTE_DISABLED', 'remote control disabled', 'REMOTE_AGENT_ACCESS_DENIED', false],
  ] as const)('preserves %s through invocation and terminal polling', async (code, detail, displayCode, retryable) => {
    vi.useFakeTimers();
    const transport = vi.fn(async () => ({ ok: false, error: { code, message: detail } }));
    const invoke = remoteAgentInvoker('host', transport);
    const error = await invoke([{ op: 'caps' }]).catch((e: unknown) => e);
    expect(transport).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ code, message: expect.stringContaining(`[${displayCode}]`) });
    expect((error as Error).message).toContain(detail);
    expect((error as Error).message).toContain(`[${code}]`);
    expect(isRetryableLinkError(error)).toBe(retryable);
    expect(remoteAgentErrorFrom(error).code).toBe(displayCode);
    const sink = collector(randomUUID());
    const poller = new RemoteAgentPoller(invoke);
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(60_000);
    if (retryable) {
      expect(sink.lost).toBeNull();
      await vi.advanceTimersByTimeAsync(70_000);
    }
    expect(sink.lost).toMatchObject({
      reason: retryable ? 'unreachable' : 'read-failed',
      error: { code: displayCode, message: expect.stringContaining(detail) },
    });
  });

  it('classifies a thrown serialized timeout without inventing a transport code', async () => {
    const invoke = remoteAgentInvoker('host', async () => {
      throw new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write');
    });
    const error = await invoke([{ op: 'caps' }]).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: expect.stringMatching(/^\[REMOTE_AGENT_TIMEOUT\] \[DEVICE_LINK_TIMEOUT\]/) });
    expect((error as { code?: string }).code).toBeUndefined();
  });

  it('names an outdated other computer and keeps link codes for retry decisions', async () => {
    const { remoteAgentInvoker } = await import('../controller/runClient');
    const { isRetryableLinkError } = await import('../controller/poller');
    const old = remoteAgentInvoker('d', async () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'x' not allowed remotely" } }));
    await expect(old([{ op: 'caps' }])).rejects.toMatchObject({ code: 'REMOTE_AGENT_PEER_TOO_OLD', message: expect.stringMatching(/^\[REMOTE_AGENT_PEER_TOO_OLD\]/) });
    const offline = remoteAgentInvoker('d', async () => {
      throw Object.assign(new Error('[DEVICE_LINK_NOT_CONNECTED] not connected'), { code: 'NOT_CONNECTED' });
    });
    const error = await offline([{ op: 'caps' }]).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^\[REMOTE_AGENT_UNAVAILABLE\] \[DEVICE_LINK_NOT_CONNECTED\]/);
    expect(isRetryableLinkError(error)).toBe(true);
    const host = remoteAgentInvoker('d', async () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_BUSY] too many tasks' } }));
    const busy = await host([{ op: 'caps' }]).catch((e: unknown) => e);
    expect((busy as Error).message).toBe('[REMOTE_AGENT_BUSY] too many tasks');
    expect(isRetryableLinkError(busy)).toBe(false);
  });

  it.each([
    'Transport disabled by current host policy',
    'Encrypted transport required',
    'Untrusted transport mode',
  ])('keeps transport policy denial %s unavailable instead of calling the other computer outdated', async detail => {
    const { remoteAgentInvoker } = await import('../controller/runClient');
    const invoke = remoteAgentInvoker('d', async () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: detail } }));
    const error = await invoke([{ op: 'caps' }]).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: expect.stringMatching(/^\[REMOTE_AGENT_UNAVAILABLE\]/) });
    expect((error as Error).message).toContain(detail);
    expect((error as Error).message).not.toContain('REMOTE_AGENT_PEER_TOO_OLD');
  });

  it('keeps a thrown transport policy denial unavailable', async () => {
    const invoke = remoteAgentInvoker('d', async () => {
      throw Object.assign(new Error('Transport disabled by current host policy'), { code: 'CHANNEL_NOT_ALLOWED' });
    });
    const error = await invoke([{ op: 'caps' }]).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: expect.stringMatching(/^\[REMOTE_AGENT_UNAVAILABLE\]/) });
    expect((error as Error).message).toContain('Transport disabled by current host policy');
  });

  it('holds the 2-minute outage cutoff while the peer is actively delivering business frames, up to the 5-minute ceiling', async () => {
    vi.useFakeTimers();
    let clock = 0;
    let congested = true;
    const sink = collector(randomUUID());
    const poller = new RemoteAgentPoller(
      async () => {
        if (congested) throw Object.assign(new Error('INVOKE_TIMEOUT: head-of-line'), { code: 'INVOKE_TIMEOUT' });
        return { runs: [{ runId: sink.run.runId, cursor: 4, data: Buffer.from('done').toString('base64'), done: true }] };
      },
      undefined,
      () => clock,
      () => true,
    );
    poller.register(sink.run);
    for (let step = 0; step < 30; step += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      clock += 5_000;
    }
    expect(sink.lost).toBeNull();
    congested = false;
    await vi.advanceTimersByTimeAsync(5_000);
    clock += 5_000;
    expect(sink.done).toBe(true);
    expect(sink.text()).toBe('done');

    const wedged = collector(randomUUID());
    new RemoteAgentPoller(
      async () => {
        throw Object.assign(new Error('INVOKE_TIMEOUT: wedged'), { code: 'INVOKE_TIMEOUT' });
      },
      undefined,
      () => clock,
      () => true,
    ).register(wedged.run);
    for (let elapsed = 0; elapsed <= REMOTE_AGENT_CONGESTED_GIVE_UP_MS + 10_000 && !wedged.lost; elapsed += 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      clock += 5_000;
    }
    expect(wedged.lost?.reason).toBe('unreachable');
  });

  it('treats transient Agent-Net transport errors as retryable without cascade-killing concurrent runs and warns on non-retryable batch failure', async () => {
    vi.useFakeTimers();
    const { isRetryableLinkError } = await import('../controller/poller');
    for (const code of [
      'SESSION_REPLACED',
      'LINK_TIMEOUT',
      'AGENT_NET_SOCKET_CLOSED',
      'AGENT_NET_SESSION_CLOSED',
      'AGENT_NET_TRANSPORT_BACKPRESSURE',
      'NATIVE_CONNECTION_CLOSED',
      'NATIVE_CONNECT_TIMEOUT',
      'NATIVE_TRANSPORT_BACKPRESSURE',
      'ECONNRESET',
      'ETIMEDOUT',
    ]) {
      expect(isRetryableLinkError(Object.assign(new Error(`transient ${code}`), { code })), code).toBe(true);
    }
    expect(isRetryableLinkError(Object.assign(new Error('[REMOTE_AGENT_FORBIDDEN] denied'), { code: 'REMOTE_AGENT_FORBIDDEN' }))).toBe(false);

    let clock = 0;
    const transientErrors = ['SESSION_REPLACED', 'LINK_TIMEOUT', 'NATIVE_CONNECTION_CLOSED'];
    let attempt = 0;
    const warn = vi.fn();
    const runs = [collector(randomUUID()), collector(randomUUID()), collector(randomUUID())];
    const poller = new RemoteAgentPoller(
      async () => {
        const code = transientErrors[attempt++];
        if (code) throw Object.assign(new Error(`transient ${code}`), { code });
        return {
          runs: runs.map((r) => ({
            runId: r.run.runId,
            cursor: 2,
            data: Buffer.from('ok').toString('base64'),
            done: true,
          })),
        };
      },
      { warn },
      () => clock,
    );
    for (const r of runs) poller.register(r.run);
    for (let i = 0; i < 6 && runs.some((r) => !r.done); i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      clock += 5_000;
    }
    expect(runs.every((r) => r.lost === null && r.done && r.text() === 'ok')).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    const fatalRun = collector(randomUUID());
    new RemoteAgentPoller(
      async () => {
        throw Object.assign(new Error('[REMOTE_AGENT_FORBIDDEN] secret-user-prompt-should-not-matter'), { code: 'REMOTE_AGENT_FORBIDDEN' });
      },
      { warn },
      () => clock,
    ).register(fatalRun.run);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fatalRun.lost?.reason).toBe('read-failed');
    expect(warn).toHaveBeenCalledWith(
      'remote agent poller terminating runs after non-retryable poll failure',
      { reason: 'read-failed', code: 'REMOTE_AGENT_FORBIDDEN', runCount: 1 },
    );
  });

  it('clears ambient task-action authorization before running the shared poll loop and run callbacks', async () => {
    let current = true;
    const decision = await admitTaskAction(
      { sessionId: 'session-sender', server: 'cindy_helper', tool: 'send_to_session', args: { targetSessionId: 'target' } },
      {
        key: 'turn-1',
        ownerInput: true,
        delegated: true,
        assertCurrent: async () => {
          if (!current) throw new TaskActionAuthorizationError('The active input changed.');
        },
      },
    );
    if (!decision.ok || !decision.run) throw new Error('expected send_to_session action to be admitted');

    const seenInInvoke: boolean[] = [];
    const seenInOnData: boolean[] = [];
    let onDataChecked = 0;
    let onLostSawAuth: boolean | undefined;
    let timerSawStore: boolean | undefined;

    const runAId = randomUUID();
    const runBId = randomUUID();
    const delivered = new Set<string>();
    const poller = new RemoteAgentPoller(async (args) => {
      seenInInvoke.push(hasTaskActionAuthorization());
      await assertTaskActionCurrent();
      const req = args[0] as { runs: Array<{ runId: string; cursor: number }> };
      const fresh = req.runs.filter((r) => !delivered.has(r.runId));
      if (fresh.length > 0) {
        for (const r of fresh) delivered.add(r.runId);
        return {
          runs: fresh.map((r) => ({
            runId: r.runId,
            cursor: 1,
            data: Buffer.from('x').toString('base64'),
          })),
        };
      }
      throw Object.assign(new Error('[REMOTE_AGENT_FORBIDDEN] stop'), { code: 'REMOTE_AGENT_FORBIDDEN' });
    });

    const runA: PolledRun = {
      runId: runAId,
      onData: () => {
        seenInOnData.push(hasTaskActionAuthorization());
        onDataChecked += 1;
      },
      onLost: () => {
        onLostSawAuth = hasTaskActionAuthorization();
      },
    };
    const runB: PolledRun = {
      runId: runBId,
      onData: () => {
        seenInOnData.push(hasTaskActionAuthorization());
        onDataChecked += 1;
      },
      onLost: () => {},
    };

    await decision.run(async () => {
      setTimeout(() => {
        timerSawStore = hasTaskActionAuthorization();
      }, 0);
      poller.register(runA);
      poller.register(runB);
    });
    current = false;

    await vi.waitFor(() => {
      expect(timerSawStore).toBe(true);
      expect(onDataChecked).toBe(2);
      expect(onLostSawAuth).toBe(false);
    });

    expect(seenInInvoke.length).toBeGreaterThanOrEqual(2);
    expect(seenInInvoke.every((flag) => flag === false)).toBe(true);
    expect(seenInOnData).toEqual([false, false]);
  });

  it('recovers authorization on fast-restart ACCESS_REVOKED even after noteRecovered and clears grace on poll success', async () => {
    vi.useFakeTimers();
    const clock = 1_000;
    const tracker = createPeerRestartNoticeTracker({ now: () => clock });
    const peerId = 'exec-fast-restart';
    tracker.noteRestarting(peerId);
    tracker.noteRecovered(peerId);
    expect(tracker.isRestarting(peerId)).toBe(false);
    expect(tracker.wasRecentlyRestarted(peerId)).toBe(true);

    let reauthorized = false;
    const sink = collector(randomUUID());
    const recoverAuthorization = vi.fn(async (options?: { force?: boolean }) => {
      if (options?.force) reauthorized = true;
    });
    sink.run.recoverAuthorization = recoverAuthorization;
    const poller = new RemoteAgentPoller(
      async () => {
        if (!reauthorized) throw Object.assign(new Error('grant lost on restart'), { code: 'ACCESS_REVOKED' });
        return { runs: [{ runId: sink.run.runId, cursor: 0, missing: true }] };
      },
      undefined,
      () => clock,
      undefined,
      () => tracker.wasRecentlyRestarted(peerId),
      (cb) => tracker.onRecovered(peerId, cb),
      () => tracker.noteAuthorized(peerId),
      () => tracker.noteAuthorized(peerId),
    );
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverAuthorization).toHaveBeenCalledOnce();
    expect(recoverAuthorization).toHaveBeenCalledWith({ force: true });
    expect(sink.lost?.reason).toBe('missing');
    expect(poller.size).toBe(0);
    expect(tracker.wasRecentlyRestarted(peerId)).toBe(false);
  });

  it('terminates immediately and clears restart grace when forced reauthorization returns authoritative revocation', async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const tracker = createPeerRestartNoticeTracker({ now: () => clock });
    const peerId = 'ps:share-revoked:exec-1';
    tracker.noteRestarting(peerId);
    tracker.noteRecovered(peerId);

    const sink = collector(randomUUID());
    const recoverAuthorization = vi.fn(async () => {
      throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
    });
    sink.run.recoverAuthorization = recoverAuthorization;
    sink.run.canRecoverAuthorization = () => true;

    const invoke = vi.fn(async () => {
      throw Object.assign(new Error('Provider share access is unavailable'), { code: 'ACCESS_REVOKED' });
    });
    const poller = new RemoteAgentPoller(
      invoke,
      undefined,
      () => clock,
      undefined,
      () => tracker.wasRecentlyRestarted(peerId),
      (cb) => tracker.onRecovered(peerId, cb),
      () => tracker.noteAuthorized(peerId),
      () => tracker.noteAuthorized(peerId),
    );
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverAuthorization).toHaveBeenCalledWith({ force: true });
    expect(sink.lost?.reason).toBe('read-failed');
    expect(sink.lost?.error.code).toBe('REMOTE_AGENT_SHARE_PAUSED');
    expect(poller.size).toBe(0);
    expect(tracker.wasRecentlyRestarted(peerId)).toBe(false);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('terminates immediately on post-restart ACCESS_REVOKED for non-share / non-reauthorizable runs', async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const tracker = createPeerRestartNoticeTracker({ now: () => clock });
    const ownDeviceId = 'own-device-revoked';
    tracker.noteRestarting(ownDeviceId);
    tracker.noteRecovered(ownDeviceId);
    expect(tracker.wasRecentlyRestarted(ownDeviceId)).toBe(true);

    const sink = collector(randomUUID());
    sink.run.recoverAuthorization = vi.fn(async () => undefined);
    sink.run.canRecoverAuthorization = () => false;

    const invoke = vi.fn(async () => {
      throw Object.assign(new Error('access revoked by target device'), { code: 'ACCESS_REVOKED' });
    });
    const poller = new RemoteAgentPoller(
      invoke,
      undefined,
      () => clock,
      undefined,
      () => tracker.wasRecentlyRestarted(ownDeviceId),
      (cb) => tracker.onRecovered(ownDeviceId, cb),
      () => tracker.noteAuthorized(ownDeviceId),
    );
    poller.register(sink.run);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(sink.lost).toEqual({
      reason: 'read-failed',
      error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' },
    });
    expect(poller.size).toBe(0);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
