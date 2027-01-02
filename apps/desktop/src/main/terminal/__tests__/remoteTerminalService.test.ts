import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import {
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  REMOTE_TERMINAL_IDLE_TIMEOUT_MS,
  REMOTE_TERMINAL_MAX_INPUT_BYTES,
  remoteTerminalPushDataChunks,
  type RemoteTerminalOpenReply,
  type RemoteTerminalPushPayload,
  type RemoteTerminalReadReply,
  type RemoteTerminalStatusReply,
} from '@cindy/device-link';

const loggerCalls = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => loggerCalls,
}));

import { HostTerminalService } from '../hostTerminalService.js';
import { RemoteTerminalHostService } from '../remoteTerminalService.js';

interface FakePty extends IPty {
  __triggerData: (chunk: string) => void;
  __triggerExit: (info: { exitCode: number; signal?: number }) => void;
  __writes: string[];
  __resizes: Array<{ cols: number; rows: number }>;
  __killed: boolean;
}

function createFakePtyHarness() {
  const spawned: FakePty[] = [];
  const spawn = vi.fn((command: string, _args: string[], opts: { cols?: number; rows?: number }) => {
    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(info: { exitCode: number; signal?: number }) => void> = [];
    const fake: FakePty = {
      pid: 2000 + spawned.length,
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      process: command,
      handleFlowControl: false,
      onData: ((listener: (chunk: string) => void) => {
        dataListeners.push(listener);
        return {
          dispose: () => {
            const idx = dataListeners.indexOf(listener);
            if (idx >= 0) dataListeners.splice(idx, 1);
          },
        };
      }) as unknown as IPty['onData'],
      onExit: ((listener: (info: { exitCode: number; signal?: number }) => void) => {
        exitListeners.push(listener);
        return {
          dispose: () => {
            const idx = exitListeners.indexOf(listener);
            if (idx >= 0) exitListeners.splice(idx, 1);
          },
        };
      }) as unknown as IPty['onExit'],
      write: (data: string) => {
        fake.__writes.push(data);
      },
      resize: (cols: number, rows: number) => {
        fake.__resizes.push({ cols, rows });
      },
      clear: () => {},
      kill: () => {
        fake.__killed = true;
      },
      pause: () => {},
      resume: () => {},
      __triggerData: (chunk: string) => {
        for (const fn of [...dataListeners]) fn(chunk);
      },
      __triggerExit: (info) => {
        for (const fn of [...exitListeners]) fn(info);
      },
      __writes: [],
      __resizes: [],
      __killed: false,
    };
    spawned.push(fake);
    return fake;
  });
  return { spawn, spawned };
}

const TEST_CWD = realpathSync(tmpdir());

it('returns connected PIDs on host start and restart with asynchronous assignment', async () => {
  const harness = createFakePtyHarness();
  const service = new HostTerminalService({ spawn: (...args) => {
    const pty = harness.spawn(...args);
    const pid = pty.pid;
    Object.assign(pty, { pid: 0 });
    queueMicrotask(() => Object.assign(pty, { pid }));
    return pty;
  } });
  try {
    const scope = {
      key: 'delayed', revision: '1', defaultCwd: TEST_CWD, environment: {}, assertCurrent() {},
    };
    const job = await service.start(scope, { program: { command: process.execPath, args: [] } });
    expect(job.pid).toBe(2000);
    harness.spawned[0]!.__triggerExit({ exitCode: 0 });
    expect(await service.restart(scope, job.id)).toMatchObject({ id: job.id, pid: 2001 });
  } finally {
    service.disposeScoped();
  }
});

describe('RemoteTerminalHostService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    loggerCalls.info.mockClear();
    loggerCalls.warn.mockClear();
    loggerCalls.debug.mockClear();
    loggerCalls.error.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('blocks open/write when remoteTerminalEnabled is off while status reports disabled without leaking cwd', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    let enabled = false;
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => enabled,
      getDefaultCwd: () => TEST_CWD,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const status = (await service.handleInvoke('phone-1', { op: 'status' }, sendPush)) as RemoteTerminalStatusReply;
    expect(status).toEqual({ version: 1, enabled: false });
    expect(status.defaultCwd).toBeUndefined();

    await expect(service.handleInvoke('phone-1', { op: 'open' }, sendPush)).rejects.toThrow(
      'REMOTE_TERMINAL_DISABLED',
    );
    expect(harness.spawned).toHaveLength(0);

    enabled = true;
    const statusOn = (await service.handleInvoke('phone-1', { op: 'status' }, sendPush)) as RemoteTerminalStatusReply;
    expect(statusOn).toEqual({ version: 1, enabled: true, defaultCwd: TEST_CWD });
  });

  it('returns connected PIDs on open, reattach and restart', async () => {
    vi.useRealTimers();
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: (...args) => {
      const pty = harness.spawn(...args);
      const pid = pty.pid;
      Object.assign(pty, { pid: 0 });
      queueMicrotask(() => Object.assign(pty, { pid }));
      return pty;
    } });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });
    const sendPush = vi.fn();
    const opened = await service.handleInvoke('phone-a', { op: 'open' }, sendPush) as RemoteTerminalOpenReply;
    const { sessionId } = opened;
    try {
      expect(harness.spawned[0]!.pid).toBe(2000);
      await expect(service.handleInvoke('phone-a', { op: 'open', sessionId }, sendPush))
        .resolves.toMatchObject({ pid: 2000, reattached: true });
      expect(opened.pid).toBe(2000);
      harness.spawned[0]!.__triggerExit({ exitCode: 0 });
      await expect(service.handleInvoke('phone-a', { op: 'restart', sessionId }, sendPush))
        .resolves.toMatchObject({ pid: 2001 });
    } finally {
      await service.handleInvoke('phone-a', { op: 'close', sessionId }, sendPush);
    }
  });

  it('runs full lifecycle, isolates controllers, enforces input limits, and never logs terminal content', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      flushIntervalMs: 40,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const opened = (await service.handleInvoke(
      'phone-a',
      { op: 'open', cols: 72, rows: 20 },
      sendPush,
    )) as RemoteTerminalOpenReply;
    expect(opened.status).toBe('running');
    expect(opened.cols).toBe(72);
    expect(opened.rows).toBe(20);
    expect(harness.spawned).toHaveLength(1);
    const pty = harness.spawned[0]!;

    await expect(
      service.handleInvoke('phone-b', { op: 'write', sessionId: opened.sessionId, data: 'whoami\r' }, sendPush),
    ).rejects.toThrow('REMOTE_TERMINAL_NOT_FOUND');

    await expect(
      service.handleInvoke(
        'phone-a',
        { op: 'write', sessionId: opened.sessionId, data: 'x'.repeat(REMOTE_TERMINAL_MAX_INPUT_BYTES + 1) },
        sendPush,
      ),
    ).rejects.toThrow('REMOTE_TERMINAL_INPUT_TOO_LARGE');

    const secretInput = 'TOP_SECRET_TOKEN_XYZ=12345\r';
    const secretOutput = 'SECRET_STDOUT_LEAK_GUARD_999\r\n';
    await service.handleInvoke('phone-a', { op: 'write', sessionId: opened.sessionId, data: secretInput }, sendPush);
    await Promise.resolve();
    expect(pty.__writes).toEqual([secretInput]);

    await service.handleInvoke(
      'phone-a',
      { op: 'resize', sessionId: opened.sessionId, cols: 90, rows: 28 },
      sendPush,
    );
    expect(pty.__resizes).toEqual([{ cols: 90, rows: 28 }]);

    pty.__triggerData(secretOutput);
    await vi.advanceTimersByTimeAsync(40);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.event).toMatchObject({ type: 'data', chunk: secretOutput });

    pty.__triggerExit({ exitCode: 0 });
    expect(pushes[pushes.length - 1]!.event).toEqual({
      type: 'exit',
      exit: { code: 0, signal: null },
      cursor: 1,
    });

    const restarted = (await service.handleInvoke(
      'phone-a',
      { op: 'restart', sessionId: opened.sessionId, cols: 80, rows: 24 },
      sendPush,
    )) as RemoteTerminalOpenReply;
    expect(restarted.sessionId).toBe(opened.sessionId);
    expect(restarted.generation).not.toBe(opened.generation);
    expect(harness.spawned).toHaveLength(2);

    await service.handleInvoke('phone-a', { op: 'close', sessionId: opened.sessionId }, sendPush);
    expect(harness.spawned[1]!.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);

    const serializedLogs = JSON.stringify([
      ...loggerCalls.info.mock.calls,
      ...loggerCalls.warn.mock.calls,
      ...loggerCalls.debug.mock.calls,
      ...loggerCalls.error.mock.calls,
    ]);
    expect(serializedLogs).not.toContain('TOP_SECRET_TOKEN_XYZ');
    expect(serializedLogs).not.toContain('SECRET_STDOUT_LEAK_GUARD_999');
    expect(serializedLogs).not.toContain(TEST_CWD);
  });

  it('bounds burst output with pending/ring truncation and supports reconnect catch-up', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      ringMaxBytes: 512,
      pendingMaxBytes: 256,
      maxPushBytes: 128,
      flushIntervalMs: 40,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const opened = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    const pty = harness.spawned[0]!;

    for (let i = 0; i < 32; i += 1) {
      pty.__triggerData(`line-${String(i).padStart(2, '0')}-${'a'.repeat(55)}\n`);
    }

    await vi.advanceTimersByTimeAsync(200);
    expect(pushes.length).toBeGreaterThan(0);
    expect(
      pushes.every((p) => {
        if (p.event.type !== 'data') return false;
        const text = remoteTerminalPushDataChunks(p.event)
          .map((c) => c.data)
          .join('');
        return Buffer.byteLength(text, 'utf8') <= 128;
      }),
    ).toBe(true);
    expect(pushes.some((p) => p.event.type === 'data' && p.event.truncated === true && (p.event.droppedBytes ?? 0) > 0)).toBe(true);

    const reattached = (await service.handleInvoke(
      'phone-a',
      { op: 'open', sessionId: opened.sessionId },
      sendPush,
    )) as RemoteTerminalOpenReply;
    expect(reattached.reattached).toBe(true);

    const readReply = (await service.handleInvoke(
      'phone-a',
      { op: 'read', sessionId: opened.sessionId, cursor: 0, generation: opened.generation },
      sendPush,
    )) as RemoteTerminalReadReply;
    expect(readReply.resetRequired).toBe(true);
    expect(readReply.truncated).toBe(true);
    expect(readReply.droppedBytes).toBeGreaterThan(0);
    const totalRetained = readReply.chunks.reduce((sum, c) => sum + Buffer.byteLength(c.data, 'utf8'), 0);
    expect(totalRetained).toBeLessThanOrEqual(512);
    expect(readReply.chunks.map((c) => c.data).join('')).toContain('line-31');

    service.closeAll('closed');
  });

  it('cleans up PTYs on controllerGone, toggle-off closeAll, and idle watchdog timeout', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      idleTimeoutMs: 10_000,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const s1 = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    const s2 = (await service.handleInvoke('phone-b', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    expect(service.activeSessionCount()).toBe(2);

    service.controllerGone('phone-a');
    expect(harness.spawned[0]!.__killed).toBe(true);
    expect(harness.spawned[1]!.__killed).toBe(false);
    expect(service.activeSessionCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(6_000);
    await service.handleInvoke('phone-b', { op: 'ping', sessionId: s2.sessionId }, sendPush);
    expect(service.activeSessionCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.spawned[1]!.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);
    expect(pushes.some((p) => p.sessionId === s2.sessionId && p.event.type === 'closed' && p.event.reason === 'idle-timeout')).toBe(true);

    const s3 = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    expect(s1.sessionId).not.toBe(s3.sessionId);
    service.closeAll('disabled');
    expect(harness.spawned[2]!.__killed).toBe(true);
    expect(pushes.some((p) => p.sessionId === s3.sessionId && p.event.type === 'closed' && p.event.reason === 'disabled')).toBe(true);
  });

  it('assigns unique monotonic seq across multi-byte UTF-8 frames exceeding maxPushBytes', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      maxPushBytes: 8 * 1024,
      pendingMaxBytes: 32 * 1024,
      ringMaxBytes: 64 * 1024,
      flushIntervalMs: 40,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const opened = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    const pty = harness.spawned[0]!;

    const cjkPayload = '汉'.repeat(4096);
    pty.__triggerData(cjkPayload);

    await vi.advanceTimersByTimeAsync(200);
    const dataPushes = pushes
      .map((p) => p.event)
      .filter((e): e is Extract<RemoteTerminalPushPayload['event'], { type: 'data' }> => e.type === 'data');
    expect(dataPushes.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < dataPushes.length; i += 1) {
      expect(Buffer.byteLength(dataPushes[i]!.chunk, 'utf8')).toBeLessThanOrEqual(8 * 1024);
      if (i > 0) {
        expect(dataPushes[i]!.seq).toBeGreaterThan(dataPushes[i - 1]!.seq);
      }
    }
    expect(dataPushes.map((d) => d.chunk).join('')).toBe(cjkPayload);

    const readReply = (await service.handleInvoke(
      'phone-a',
      { op: 'read', sessionId: opened.sessionId, cursor: 0, generation: opened.generation },
      sendPush,
    )) as RemoteTerminalReadReply;
    expect(readReply.chunks.map((c) => c.data).join('')).toBe(cjkPayload);
    service.closeAll('closed');
  });

  it('enforces session quotas across concurrent opens and coalesces duplicate sessionId opens', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      maxSessionsPerController: 2,
      maxSessionsTotal: 3,
    });
    const sendPush = vi.fn();

    const results = await Promise.allSettled([
      service.handleInvoke('phone-a', { op: 'open' }, sendPush),
      service.handleInvoke('phone-a', { op: 'open' }, sendPush),
      service.handleInvoke('phone-a', { op: 'open' }, sendPush),
      service.handleInvoke('phone-a', { op: 'open' }, sendPush),
      service.handleInvoke('phone-a', { op: 'open' }, sendPush),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    expect(harness.spawned).toHaveLength(2);

    await expect(
      service.handleInvoke('phone-b', { op: 'open', cwd: 'relative/path' }, sendPush),
    ).rejects.toThrow(/REMOTE_TERMINAL_INVALID/);

    const [r1, r2] = (await Promise.all([
      service.handleInvoke('phone-b', { op: 'open', sessionId: 'shared-sid-1' }, sendPush),
      service.handleInvoke('phone-b', { op: 'open', sessionId: 'shared-sid-1' }, sendPush),
    ])) as [RemoteTerminalOpenReply, RemoteTerminalOpenReply];
    expect(r1.sessionId).toBe('shared-sid-1');
    expect(r2.sessionId).toBe('shared-sid-1');
    expect(r1.generation).toBe(r2.generation);
    expect(harness.spawned).toHaveLength(3);

    service.closeAll('closed');
  });

  it('aborts in-flight open when controller is revoked during async cwd resolution', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    let allowed = true;
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      isControllerAllowed: () => allowed,
      getDefaultCwd: () => TEST_CWD,
    });
    const sendPush = vi.fn();

    const openPromise = service.handleInvoke('phone-a', { op: 'open' }, sendPush);
    allowed = false;
    service.controllerGone('phone-a');

    await expect(openPromise).rejects.toThrow(/ACCESS_REVOKED/);
    expect(harness.spawned).toHaveLength(0);
    expect(service.activeSessionCount()).toBe(0);
  });

  it('removes broken session instead of reporting running when restart spawn fails', async () => {
    const harness = createFakePtyHarness();
    let spawnCount = 0;
    const flakySpawn = vi.fn((...args: Parameters<typeof harness.spawn>) => {
      spawnCount += 1;
      if (spawnCount === 2) {
        throw new Error('EAGAIN: fork failed');
      }
      return harness.spawn(...args);
    });
    const terminalService = new HostTerminalService({ spawn: flakySpawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });
    const sendPush = vi.fn();

    const opened = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    harness.spawned[0]!.__triggerExit({ exitCode: 1 });

    await expect(
      service.handleInvoke('phone-a', { op: 'restart', sessionId: opened.sessionId }, sendPush),
    ).rejects.toThrow(/REMOTE_TERMINAL_SPAWN_FAILED/);

    expect(service.activeSessionCount()).toBe(0);
    await expect(
      service.handleInvoke('phone-a', { op: 'ping', sessionId: opened.sessionId }, sendPush),
    ).rejects.toThrow(/REMOTE_TERMINAL_NOT_FOUND/);
  });

  it('preserves per-chunk seq boundaries inside coalesced push batches', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      flushIntervalMs: 40,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    await service.handleInvoke('phone-a', { op: 'open' }, sendPush);
    const pty = harness.spawned[0]!;
    pty.__triggerData('A');
    pty.__triggerData('B');

    await vi.advanceTimersByTimeAsync(40);
    expect(pushes).toHaveLength(1);
    const ev = pushes[0]!.event;
    expect(ev.type).toBe('data');
    if (ev.type === 'data') {
      expect(ev.seq).toBe(2);
      expect(remoteTerminalPushDataChunks(ev)).toEqual([
        { seq: 1, data: 'A' },
        { seq: 2, data: 'B' },
      ]);
    }
    service.closeAll('closed');
  });

  it('keeps active outputting sessions alive without pings and reaps after 10 minutes of silence', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const opened = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    const pty = harness.spawned[0]!;

    expect(REMOTE_TERMINAL_IDLE_TIMEOUT_MS).toBe(10 * 60_000);

    for (let step = 0; step < 4; step += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      pty.__triggerData(`step-${step}\r\n`);
    }
    expect(pty.__killed).toBe(false);
    expect(service.activeSessionCount()).toBe(1);
    expect(pushes.some((p) => p.event.type === 'closed')).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    const reattached = (await service.handleInvoke(
      'phone-a',
      { op: 'open', sessionId: opened.sessionId },
      sendPush,
    )) as RemoteTerminalOpenReply;
    expect(reattached.reattached).toBe(true);
    expect(reattached.generation).toBe(opened.generation);

    const readReply = (await service.handleInvoke(
      'phone-a',
      { op: 'read', sessionId: opened.sessionId, cursor: 0, generation: opened.generation },
      sendPush,
    )) as RemoteTerminalReadReply;
    expect(readReply.chunks.map((c) => c.data).join('')).toContain('step-3');

    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(pty.__killed).toBe(false);
    expect(service.activeSessionCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(pty.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);
    expect(
      pushes.some(
        (p) =>
          p.sessionId === opened.sessionId &&
          p.event.type === 'closed' &&
          p.event.reason === 'idle-timeout',
      ),
    ).toBe(true);
  });

  it('refreshes custom idle timer on pty output and closes once output stops', async () => {
    const harness = createFakePtyHarness();
    const terminalService = new HostTerminalService({ spawn: harness.spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      idleTimeoutMs: 10_000,
    });
    const pushes: RemoteTerminalPushPayload[] = [];
    const sendPush = (_ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => {
      pushes.push(payload);
    };

    const opened = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    const pty = harness.spawned[0]!;

    for (let step = 0; step < 5; step += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      pty.__triggerData('.');
    }
    expect(pty.__killed).toBe(false);
    expect(service.activeSessionCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(pty.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);
    expect(
      pushes.some(
        (p) =>
          p.sessionId === opened.sessionId &&
          p.event.type === 'closed' &&
          p.event.reason === 'idle-timeout',
      ),
    ).toBe(true);
  });

  it('rejects open with REMOTE_TERMINAL_SPAWN_FAILED when PTY exits with pid 0 before startup completes', async () => {
    vi.useRealTimers();
    const harness = createFakePtyHarness();
    const spawn = vi.fn((command: string, args: string[], opts: { cols?: number; rows?: number }) => {
      const pty = harness.spawn(command, args, opts);
      (pty as { pid: number }).pid = 0;
      queueMicrotask(() => pty.__triggerExit({ exitCode: 1 }));
      return pty;
    });
    const terminalService = new HostTerminalService({ spawn });
    const service = new RemoteTerminalHostService({
      terminalService,
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });

    await expect(service.handleInvoke('phone-a', { op: 'open' }, () => {})).rejects.toThrow(
      'REMOTE_TERMINAL_SPAWN_FAILED',
    );
    expect(service.activeSessionCount()).toBe(0);

    let triggerConcurrentExit!: () => void;
    const concurrentSpawn = vi.fn((command: string, args: string[], opts: { cols?: number; rows?: number }) => {
      const pty = harness.spawn(command, args, opts);
      (pty as { pid: number }).pid = 0;
      triggerConcurrentExit = () => pty.__triggerExit({ exitCode: 1 });
      return pty;
    });
    const concurrentService = new RemoteTerminalHostService({
      terminalService: new HostTerminalService({ spawn: concurrentSpawn }),
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });

    const firstOpen = concurrentService.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-concurrent-fail' }, () => {});
    await vi.waitFor(() => expect(concurrentSpawn).toHaveBeenCalledTimes(1));
    const reattachOpen = concurrentService.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-concurrent-fail' }, () => {});
    triggerConcurrentExit();

    await expect(firstOpen).rejects.toThrow('REMOTE_TERMINAL_SPAWN_FAILED');
    await expect(reattachOpen).rejects.toThrow('REMOTE_TERMINAL_SPAWN_FAILED');
    expect(concurrentService.activeSessionCount()).toBe(0);
  });

  it('counts PID-0 starting sessions only once toward controller and total session quotas', async () => {
    vi.useRealTimers();
    const harness = createFakePtyHarness();
    const spawnedPtys: Array<ReturnType<typeof harness.spawn>> = [];
    const spawn = vi.fn((command: string, args: string[], opts: { cols?: number; rows?: number }) => {
      const pty = harness.spawn(command, args, opts);
      (pty as { pid: number }).pid = 0;
      spawnedPtys.push(pty);
      return pty;
    });
    const service = new RemoteTerminalHostService({
      terminalService: new HostTerminalService({ spawn }),
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
      maxSessionsPerController: 3,
      maxSessionsTotal: 3,
    });

    const p1 = service.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-pid0-1' }, () => {});
    const p2 = service.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-pid0-2' }, () => {});
    await vi.waitFor(() => expect(spawnedPtys).toHaveLength(2));

    const p3 = service.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-pid0-3' }, () => {});
    await vi.waitFor(() => expect(spawnedPtys).toHaveLength(3));

    await expect(
      service.handleInvoke('phone-a', { op: 'open', sessionId: 'sess-pid0-4' }, () => {}),
    ).rejects.toThrow('REMOTE_TERMINAL_LIMIT');

    spawnedPtys.forEach((pty, index) => {
      (pty as { pid: number }).pid = 100 + index;
    });
    const replies = (await Promise.all([p1, p2, p3])) as RemoteTerminalOpenReply[];
    expect(replies.map((r) => r.sessionId)).toEqual(['sess-pid0-1', 'sess-pid0-2', 'sess-pid0-3']);
    service.closeAll('closed');
  });

  it('reattaches a concurrent open during PID-0 startup with updated push callback, size, and reconnected flag', async () => {
    vi.useRealTimers();
    const harness = createFakePtyHarness();
    let activePty!: ReturnType<typeof harness.spawn>;
    const spawn = vi.fn((command: string, args: string[], opts: { cols?: number; rows?: number }) => {
      const pty = harness.spawn(command, args, opts);
      (pty as { pid: number }).pid = 0;
      activePty = pty;
      return pty;
    });
    const service = new RemoteTerminalHostService({
      terminalService: new HostTerminalService({ spawn }),
      isEnabled: () => true,
      getDefaultCwd: () => TEST_CWD,
    });

    const firstPushes: RemoteTerminalPushPayload[] = [];
    const secondPushes: RemoteTerminalPushPayload[] = [];
    const firstPush = vi.fn((_ch: string, payload: unknown) => {
      firstPushes.push(payload as RemoteTerminalPushPayload);
    });
    const secondPush = vi.fn((_ch: string, payload: unknown) => {
      secondPushes.push(payload as RemoteTerminalPushPayload);
    });
    const firstOpen = service.handleInvoke(
      'phone-a',
      { op: 'open', sessionId: 'sess-concurrent-ok', cols: 80, rows: 24 },
      firstPush,
    ) as Promise<RemoteTerminalOpenReply>;
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

    const secondOpen = service.handleInvoke(
      'phone-a',
      { op: 'open', sessionId: 'sess-concurrent-ok', cols: 120, rows: 40 },
      secondPush,
    ) as Promise<RemoteTerminalOpenReply>;

    (activePty as { pid: number }).pid = 4321;
    const [firstReply, secondReply] = await Promise.all([firstOpen, secondOpen]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(firstReply.reattached).toBe(false);
    expect(secondReply.reattached).toBe(true);
    expect(secondReply.generation).toBe(firstReply.generation);
    expect(secondReply.cols).toBe(120);
    expect(secondReply.rows).toBe(40);
    expect(activePty.__resizes).toContainEqual({ cols: 120, rows: 40 });

    firstPushes.length = 0;
    secondPushes.length = 0;
    activePty.__triggerData('hello-new-callback');
    await vi.waitFor(() => expect(secondPushes.length).toBeGreaterThan(0));
    expect(firstPushes).toHaveLength(0);
    expect(
      secondPushes
        .flatMap((p) => (p.event.type === 'data' ? remoteTerminalPushDataChunks(p.event).map((c) => c.data) : []))
        .join(''),
    ).toContain('hello-new-callback');

    service.closeAll('closed');
  });
});
