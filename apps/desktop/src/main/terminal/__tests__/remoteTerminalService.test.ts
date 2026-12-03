/**
 * 测试价值
 * - 生产入口与可观察结果：经真实 `HostTerminalService` + `RemoteTerminalHostService` 验证远程终端的
 *   权限开关拦截、PTY 全生命周期（open/write/resize/exit/restart/close）、跨控制端隔离、输出背压与
 *   环形缓冲截断、断线/关闭/空闲超时回收，以及日志不泄露任何终端交互内容。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/device-link-remote-terminal.md 与
 *   docs/dev-rules/log-upload-and-redaction.md。
 * - 现有覆盖缺口：`ptyManager.test.ts` 仅覆盖本地 UI 与宿主作业，未覆盖远程终端的开关门控、背压截断与回收。
 * - 最小失败输入：开关关闭时调用 open、突发输出超过 pending/ring 上限、断线或空闲后 PTY 残留、或日志打印用户输入输出。
 * - tier：unit（内存 fake PTY + vi.useFakeTimers()，无真实子进程）。
 */
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import {
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  REMOTE_TERMINAL_MAX_INPUT_BYTES,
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

    // Controller B cannot access Controller A's terminal session.
    await expect(
      service.handleInvoke('phone-b', { op: 'write', sessionId: opened.sessionId, data: 'whoami\r' }, sendPush),
    ).rejects.toThrow('REMOTE_TERMINAL_NOT_FOUND');

    // Oversized input is rejected before reaching PTY.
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
    await Promise.resolve(); // flush PtyManager microtask write batch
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

    // Exit & restart flow
    pty.__triggerExit({ exitCode: 0 });
    expect(pushes[pushes.length - 1]!.event).toEqual({ type: 'exit', exit: { code: 0, signal: null } });

    const restarted = (await service.handleInvoke(
      'phone-a',
      { op: 'restart', sessionId: opened.sessionId, cols: 80, rows: 24 },
      sendPush,
    )) as RemoteTerminalOpenReply;
    expect(restarted.sessionId).toBe(opened.sessionId);
    expect(restarted.generation).not.toBe(opened.generation);
    expect(harness.spawned).toHaveLength(2);

    // Close cleans up PTY cleanly
    await service.handleInvoke('phone-a', { op: 'close', sessionId: opened.sessionId }, sendPush);
    expect(harness.spawned[1]!.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);

    // Privacy check: no terminal input, output, or cwd appeared in any logger call.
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

    // Flood 2 KiB synchronously (exceeds both 256B pending and 512B ring).
    for (let i = 0; i < 32; i += 1) {
      pty.__triggerData(`line-${String(i).padStart(2, '0')}-${'a'.repeat(55)}\n`);
    }

    await vi.advanceTimersByTimeAsync(200);
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((p) => p.event.type === 'data' && Buffer.byteLength(p.event.chunk, 'utf8') <= 128)).toBe(true);
    expect(pushes.some((p) => p.event.type === 'data' && p.event.truncated === true && (p.event.droppedBytes ?? 0) > 0)).toBe(true);

    // Reconnect re-attach + read with stale cursor reports resetRequired + truncated + bounded tail.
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

    // controllerGone disposes only phone-a's PTY.
    service.controllerGone('phone-a');
    expect(harness.spawned[0]!.__killed).toBe(true);
    expect(harness.spawned[1]!.__killed).toBe(false);
    expect(service.activeSessionCount()).toBe(1);

    // Ping keeps phone-b alive past half-timeout, then letting it sit triggers watchdog.
    await vi.advanceTimersByTimeAsync(6_000);
    await service.handleInvoke('phone-b', { op: 'ping', sessionId: s2.sessionId }, sendPush);
    expect(service.activeSessionCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.spawned[1]!.__killed).toBe(true);
    expect(service.activeSessionCount()).toBe(0);
    expect(pushes.some((p) => p.sessionId === s2.sessionId && p.event.type === 'closed' && p.event.reason === 'idle-timeout')).toBe(true);

    // closeAll('disabled') notifies and kills active sessions immediately.
    const s3 = (await service.handleInvoke('phone-a', { op: 'open' }, sendPush)) as RemoteTerminalOpenReply;
    expect(s1.sessionId).not.toBe(s3.sessionId);
    service.closeAll('disabled');
    expect(harness.spawned[2]!.__killed).toBe(true);
    expect(pushes.some((p) => p.sessionId === s3.sessionId && p.event.type === 'closed' && p.event.reason === 'disabled')).toBe(true);
  });
});
