/**
 * loggerSyncFlush.test.ts —— 主进程致命崩溃/退出热路径下 `flushMainLogSync` 的行为回归锁。
 *
 * 测试价值（engineering-conventions.md §3.2）：
 * - 生产入口与可观察结果：经真实 `initLogger` / `createLogger` / `flushMainLogSync` 与真实
 *   `collectLogs` 采集管道，验证同事件循环 turn 内连续致命日志立即同步落盘、byte-0 格式哨兵
 *   完整、续行转义不被破坏、在途异步 WriteStream 批次在同步切换时按原序落盘且不重复、退役
 *   WriteStream 正常关闭 fd、写盘异常 fail-safe 不抛二次异常、跨午夜退避不丢新一天日志。
 * - Bug / 规则依据：生产 `v0.1.159` win32（`CN-YNGN-RESW`、`CN-5QNZ-8QKF`）崩溃热路径下
 *   `mainSlot` 异步 `WriteStream` 缓冲中的 `render-process-gone` / `uncaughtException` /
 *   `beginShutdown` 随进程退出丢失；遵守 `docs/dev-rules/log-upload-and-redaction.md` 记录边界与
 *   byte-0 哨兵不变量。
 * - 现有覆盖缺口：`loggerRecordFormat.test.ts` 等已有测试均异步轮询落盘，未验证同步刷盘、
 *   首写未完成/在途写未完成前即崩溃、同步/异步切换去重以及同步写盘失败降级。
 * - 最小失败输入：同 turn 连续写多条主日志（含在途异步批次）后零等待调用 `flushMainLogSync()` 并同步读盘。
 * - 独立文件原因：`initLogger()` 模块级幂等且 `enterSyncMode: true` 不可逆切换模块状态，
 *   需要显式模拟全新进程实例并配合独立 `mkdtempSync` 目录隔离生命周期。
 * - tier：`unit`（纯本机临时目录，无子进程、无网络）。
 */
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAIN_LOG_RECORD_HEAD_RE,
  RECORD_FORMAT_SENTINEL_MSG,
} from '../../shared/mainLogRecordFormat';
import { collectLogs } from '../log-upload/collect';

type ProcessEventName = 'uncaughtException' | 'unhandledRejection' | 'exit';

const PROCESS_EVENTS: ProcessEventName[] = ['uncaughtException', 'unhandledRejection', 'exit'];

function snapshotGlobals() {
  const listenersBefore = new Map(
    PROCESS_EVENTS.map((event) => [event, new Set(process.listeners(event))]),
  );
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
    trace: console.trace,
  };
  return () => {
    for (const event of PROCESS_EVENTS) {
      const previous = listenersBefore.get(event) ?? new Set();
      for (const listener of process.listeners(event)) {
        if (!previous.has(listener)) {
          process.removeListener(event, listener);
        }
      }
    }
    Object.assign(console, origConsole);
  };
}

async function waitForStreamClosed(stream: fs.WriteStream): Promise<void> {
  if (stream.closed) return;
  await once(stream, 'close');
}

async function closeAllTrackedStreams(streams: fs.WriteStream[]): Promise<void> {
  await Promise.all(
    streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try {
          stream.end();
        } catch {
          stream.destroy();
        }
      }
      await closed;
    }),
  );
  streams.length = 0;
}

async function runCollectLogs(logDir: string) {
  return collectLogs(
    {
      logDir,
      listDir: (dir) => fs.promises.readdir(dir),
      openFile: async (file) => {
        const data = await fs.promises.readFile(file).catch(() => null);
        if (!data) return null;
        return {
          size: async () => data.length,
          read: async (offset: number, length: number) => data.subarray(offset, offset + length),
          close: async () => {},
        };
      },
      now: Date.now,
      homeDir: '/unused-home',
      joinPath: path.join,
      yieldToEventLoop: async () => {},
    },
    { reason: 'manual', anchors: [] },
  );
}

describe('logger mainSlot synchronous flush on fatal/shutdown hot path', () => {
  let restoreGlobals: (() => void) | null = null;
  let logDir = '';
  let trackedRealStreams: fs.WriteStream[] = [];
  let trackedMainStreams: fs.WriteStream[] = [];

  /** 透明捕获所有真实打开的日志流（含 mainSlot 与 agentSlot），确保 afterEach 在 rmSync 前确定性关闭全部 fd。 */
  function trackRealLogStreams(): void {
    const origCreateWriteStream = fs.createWriteStream.bind(fs);
    vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const stream = origCreateWriteStream(...args);
      trackedRealStreams.push(stream);
      if (String(args[0]).endsWith('.log')) {
        trackedMainStreams.push(stream);
      }
      return stream;
    });
  }

  beforeEach(() => {
    restoreGlobals = snapshotGlobals();
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-logger-sync-flush-'));
    trackedRealStreams = [];
    trackedMainStreams = [];
  });

  afterEach(async () => {
    // 无论用例通过还是断言失败，都必须先关闭全部真实日志流（mainSlot + agentSlot）并等待 close，
    // 避免 Windows 临时目录清理文件占用竞态与跨用例 fd 泄漏。
    await closeAllTrackedStreams(trackedRealStreams);
    trackedMainStreams = [];
    vi.restoreAllMocks();
    restoreGlobals?.();
    restoreGlobals = null;
    if (logDir) {
      fs.rmSync(logDir, { recursive: true, force: true });
      logDir = '';
    }
  });

  it('flushes same-turn fatal and shutdown logs synchronously without duplicates and preserves record boundaries for collectLogs', async () => {
    // reset-modules: initLogger() is one-shot per process and enterSyncMode permanently latches the module.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });

    // 先让启动哨兵与启动行经正常异步 WriteStream 落盘，复现已运行应用的常态。
    const mainLogPath = logger.getCurrentMainLogPath();
    await vi.waitFor(() => {
      expect(fs.existsSync(mainLogPath)).toBe(true);
      expect(fs.readFileSync(mainLogPath, 'utf8')).toContain('=== App started ===');
    });

    // 同一事件循环 turn 内连续产生崩溃与退出核心日志（含多行堆栈与伪造记录头攻击串）。
    const processLog = logger.createLogger('process');
    const lifecycleLog = logger.createLogger('lifecycle');
    const forgedMarker = 'FORGED_INFRA_IN_STACK_SHOULD_STAY_CONTINUATION';

    processLog.fatal(
      'uncaughtException:',
      `Error: BOOM_SYNC_FLUSH\n    at crashSite (/app/main.js:42:7)\n[2026-12-05T10:00:00.000+08:00] [INFO ] [lifecycle] ${forgedMarker}`,
    );
    lifecycleLog.info('arming shutdown hard-kill watchdog: pid=34456 grace=20s');
    lifecycleLog.error('render-process-gone: reason=crashed exitCode=2');
    lifecycleLog.info('beginShutdown timeoutMs=2000 reason=render-process-gone:crashed');

    // 零等待同步刷盘并切入同步模式。
    logger.flushMainLogSync({ enterSyncMode: true });

    // 紧接其后在 disposer 结束前记录的收尾日志也必须立即同步落盘。
    lifecycleLog.info('runQuitDisposers completed');

    const immediateContent = fs.readFileSync(mainLogPath, 'utf8');
    const immediateLines = immediateContent.trimEnd().split('\n');

    // Byte-0 必须是格式哨兵。
    expect(MAIN_LOG_RECORD_HEAD_RE.test(immediateLines[0])).toBe(true);
    expect(immediateLines[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);

    // 五条核心崩溃/退出日志全部在同一 tick 落盘且严格按发出顺序排列。
    const expectedOrder = [
      '[FATAL] [process] uncaughtException: Error: BOOM_SYNC_FLUSH',
      '[INFO ] [lifecycle] arming shutdown hard-kill watchdog: pid=34456 grace=20s',
      '[ERROR] [lifecycle] render-process-gone: reason=crashed exitCode=2',
      '[INFO ] [lifecycle] beginShutdown timeoutMs=2000 reason=render-process-gone:crashed',
      '[INFO ] [lifecycle] runQuitDisposers completed',
    ];
    let lastPos = -1;
    for (const needle of expectedOrder) {
      const pos = immediateContent.indexOf(needle);
      expect(pos).toBeGreaterThan(lastPos);
      lastPos = pos;
    }

    // 伪造记录头必须已被续行转义（以空格开头、不命中 head 正则）。
    const forgedLine = immediateLines.find((line) => line.includes(forgedMarker))!;
    expect(forgedLine.startsWith(' ')).toBe(true);
    expect(MAIN_LOG_RECORD_HEAD_RE.test(forgedLine)).toBe(false);

    // 确定性等待退役的异步 WriteStream 正常 close（同时验证零 fd 泄漏、无重复写入）。
    expect(trackedMainStreams.length).toBe(1);
    await waitForStreamClosed(trackedMainStreams[0]);
    const settledContent = fs.readFileSync(mainLogPath, 'utf8');
    expect(settledContent).toBe(immediateContent);
    for (const needle of expectedOrder) {
      expect(settledContent.split(needle).length - 1).toBe(1);
    }

    // 真实 collectLogs 采集必须认出 byte-0 哨兵、零跳过旧格式、完整采出全部基础设施崩溃记录。
    const collected = await runCollectLogs(logDir);
    expect(collected.stats.filesSkippedLegacyFormat).toBe(0);
    const msgs = collected.records.map((r) => `[${r.scope}] ${r.msg}`);
    expect(msgs.some((m) => m.includes('[process] uncaughtException: Error: BOOM_SYNC_FLUSH'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] arming shutdown hard-kill watchdog:'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] render-process-gone: reason=crashed exitCode=2'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] beginShutdown timeoutMs=2000 reason=render-process-gone:crashed'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] runQuitDisposers completed'))).toBe(true);
    // 伪造头不能产生独立的 lifecycle 记录。
    expect(collected.records.filter((r) => r.scope === 'lifecycle' && r.msg === forgedMarker)).toHaveLength(0);
  });

  it('writes format sentinel at byte 0 when fatal flush happens in the very first turn before initial async write completes', async () => {
    // reset-modules: fresh process boot boundary before the first async sentinel pump runs.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
    const mainLogPath = logger.getCurrentMainLogPath();

    // 不让出事件循环，在 initLogger 同一 turn 立即崩溃并同步刷盘。
    logger.createLogger('lifecycle').error('early-boot-crash-before-first-async-flush');
    logger.flushMainLogSync({ enterSyncMode: true });

    const content = fs.readFileSync(mainLogPath, 'utf8');
    const lines = content.trimEnd().split('\n');
    expect(lines[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);
    expect(lines[1]).toContain('=== App started ===');
    expect(lines[2]).toContain('early-boot-crash-before-first-async-flush');

    expect(trackedMainStreams.length).toBe(1);
    await waitForStreamClosed(trackedMainStreams[0]);
    const settled = fs.readFileSync(mainLogPath, 'utf8');
    expect(settled).toBe(content);
    expect(settled.split(RECORD_FORMAT_SENTINEL_MSG).length - 1).toBe(1);

    const collected = await runCollectLogs(logDir);
    expect(collected.stats.filesSkippedLegacyFormat).toBe(0);
    expect(collected.records.some((r) => r.msg.includes('early-boot-crash-before-first-async-flush'))).toBe(true);
  });

  // 回归依据（PR Review P1）：异步 WriteStream 已接收批次（含格式哨兵、先发日志，甚至与文件尾完全同字节的重复行）
  // 但写回调尚未完成时发生崩溃，flushMainLogSync() 必须严格按写操作完成状态接管全部在途批次并排在后续崩溃日志之前
  // 同步落盘、中止旧流，绝不靠文件尾字节匹配猜测完成态以免重复行被误判跳过而丢失或乱序。
  it('flushes an unconfirmed in-flight WriteStream batch ahead of queued crash logs with byte-0 sentinel intact', async () => {
    // reset-modules: fresh logger instance to hold a single in-flight write deterministically.
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const inFlightDone: Array<() => void> = [];
      const capturedMainStreams: Writable[] = [];
      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const isMain = String(file).endsWith('.log');
        const stream = new Writable({
          write(_chunk, _encoding, done) {
            if (isMain) {
              inFlightDone.push(() => done());
              return;
            }
            done();
          },
        });
        if (isMain) capturedMainStreams.push(stream);
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      const mainLogPath = logger.getCurrentMainLogPath();

      // 触发异步泵：把 [sentinel, === App started ===] 推进 mainInFlights，回调暂不返回。
      await vi.advanceTimersByTimeAsync(0);
      expect(inFlightDone).toHaveLength(1);

      // 在异步批次仍在途时发生崩溃并同步刷盘。
      logger.createLogger('lifecycle').error('fatal-crash-while-async-write-in-flight');
      logger.flushMainLogSync({ enterSyncMode: true });

      const content = fs.readFileSync(mainLogPath, 'utf8');
      const lines = content.trimEnd().split('\n');
      expect(lines[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);
      expect(content.indexOf(RECORD_FORMAT_SENTINEL_MSG)).toBeLessThan(content.indexOf('=== App started ==='));
      expect(content.indexOf('=== App started ===')).toBeLessThan(
        content.indexOf('fatal-crash-while-async-write-in-flight'),
      );
      expect(content.split(RECORD_FORMAT_SENTINEL_MSG).length - 1).toBe(1);
      expect(content.split('=== App started ===').length - 1).toBe(1);
      expect(content.split('fatal-crash-while-async-write-in-flight').length - 1).toBe(1);
      expect(capturedMainStreams[0]?.destroyed).toBe(true);

      // 释放挂起的回调后仍不得产生任何重复行。
      inFlightDone.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(fs.readFileSync(mainLogPath, 'utf8')).toBe(content);

      const collected = await runCollectLogs(logDir);
      expect(collected.stats.filesSkippedLegacyFormat).toBe(0);
      expect(
        collected.records.some((r) => r.msg.includes('fatal-crash-while-async-write-in-flight')),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not skip an unconfirmed in-flight batch whose bytes match the existing file suffix (repeated identical lines)', async () => {
    // reset-modules: fresh logger instance with frozen timestamp to emit two byte-identical lines.
    vi.resetModules();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 5, 16, 0, 0, 123));
      let writeIndex = 0;
      const heldDone: Array<() => void> = [];
      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const isMain = String(file).endsWith('.log');
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (!isMain) {
              done();
              return;
            }
            writeIndex++;
            if (writeIndex <= 2) {
              // 前两批（哨兵+启动行、第一条重复行）已真实落盘并完成回调。
              fs.appendFileSync(String(file), chunk);
              done();
              return;
            }
            // 第三批（同毫秒完全同字节的第二条重复行）仍在途、尚未落盘。
            heldDone.push(() => done());
          },
        });
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      const mainLogPath = logger.getCurrentMainLogPath();
      const log = logger.createLogger('lifecycle');

      // 批 1：哨兵 + 启动行落盘。
      await vi.advanceTimersByTimeAsync(0);
      // 批 2：第一条重复致命行落盘（此时文件尾正好是这条日志的精确字节）。
      log.error('repeated-identical-fatal');
      await vi.advanceTimersByTimeAsync(0);
      // 批 3：同毫秒再发一条完全同字节的日志，进入 mainInFlights 但尚未写入磁盘。
      log.error('repeated-identical-fatal');
      await vi.advanceTimersByTimeAsync(0);
      expect(heldDone).toHaveLength(1);

      // 紧接着发出后续关机日志并同步刷盘：绝不能因文件尾已匹配就跳过批 3。
      log.info('beginShutdown timeoutMs=2000 reason=uncaughtException');
      logger.flushMainLogSync({ enterSyncMode: true });

      const content = fs.readFileSync(mainLogPath, 'utf8');
      const repeatedCount = content.split('repeated-identical-fatal').length - 1;
      expect(repeatedCount).toBe(2);
      const secondRepeatedPos = content.lastIndexOf('repeated-identical-fatal');
      const shutdownPos = content.indexOf('beginShutdown timeoutMs=2000 reason=uncaughtException');
      expect(secondRepeatedPos).toBeLessThan(shutdownPos);

      heldDone.shift()!();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps async logging working without duplicates after a one-off flushMainLogSync() without enterSyncMode', async () => {
    // reset-modules: fresh logger instance not latched into sync mode.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
    const mainLogPath = logger.getCurrentMainLogPath();
    const log = logger.createLogger('lifecycle');

    log.info('sync-flushed-line-A');
    logger.flushMainLogSync();

    // Line A 立即可见。
    expect(fs.readFileSync(mainLogPath, 'utf8')).toContain('sync-flushed-line-A');

    // 后续日志仍通过异步 WriteStream 正常落盘，且 Line A 仅出现一次。
    log.info('async-line-B-after-flush');
    await vi.waitFor(() => {
      expect(fs.readFileSync(mainLogPath, 'utf8')).toContain('async-line-B-after-flush');
    });

    const content = fs.readFileSync(mainLogPath, 'utf8');
    expect(content.split('sync-flushed-line-A').length - 1).toBe(1);
    expect(content.split('async-line-B-after-flush').length - 1).toBe(1);
    expect(content.indexOf('sync-flushed-line-A')).toBeLessThan(content.indexOf('async-line-B-after-flush'));
  });

  it('degrades fail-safe without throwing when synchronous flush hits a disk error (ENOSPC/EACCES)', async () => {
    // reset-modules: fresh logger instance to observe lastFailure transition from healthy to ENOSPC.
    vi.resetModules();
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
    const mainLogPath = logger.getCurrentMainLogPath();
    await vi.waitFor(() => {
      expect(fs.existsSync(mainLogPath)).toBe(true);
    });

    const appendSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    const log = logger.createLogger('lifecycle');
    log.error('crash-on-full-disk');

    expect(() => logger.flushMainLogSync({ enterSyncMode: true })).not.toThrow();
    expect(() => log.info('post-sync-mode-line-on-full-disk')).not.toThrow();
    expect(appendSpy).toHaveBeenCalled();

    const health = logger.getLogStreamHealth().main;
    expect(health.initialized).toBe(true);
    expect(health.active).toBe(false);
    expect(health.lastFailure?.stage).toBe('write');
    expect(health.lastFailure?.code).toBe('ENOSPC');
    expect(stderrSpy).toHaveBeenCalled();

    expect(trackedMainStreams.length).toBe(1);
    await waitForStreamClosed(trackedMainStreams[0]);
  });

  // 回归依据（Review P2-1）：Day 1 处于失败退避期（mainSlot.stream === null）时暂存的旧日期 FATAL 行，
  // 跨午夜进入 Day 2 后若未清理且 pumpMainQueue 在遇到非当前日期队头时整队清空，会把 Day 2 新日志全部静默丢失。
  it('does not drop Day-2 logs when a Day-1 FATAL line was buffered during backoff before midnight rollover', async () => {
    // reset-modules: fresh logger instance driven by fake wall clock across midnight.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 59, 0));
      const day2Written: string[] = [];
      let mainOpenCount = 0;

      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const isMain = String(file).endsWith('.log');
        const openIdx = isMain ? ++mainOpenCount : 0;
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain && openIdx === 1) {
              done(Object.assign(new Error('ENOSPC: day1 full'), { code: 'ENOSPC' }));
              return;
            }
            if (isMain) day2Written.push(String(chunk));
            done();
          },
        });
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      await vi.advanceTimersByTimeAsync(0);

      expect(logger.getLogStreamHealth().main.active).toBe(false);
      expect(logger.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC');

      // 仍在 Day 1 退避期（mainSlot.stream === null）收到非致命 FATAL 日志，暂存进旧日期队列。
      logger.createLogger('process').fatal('day1-backoff-fatal');

      // 跨午夜进入 Day 2，写入新一天日志。
      await vi.advanceTimersByTimeAsync(2_000);
      const day2Log = logger.createLogger('lifecycle');
      day2Log.info('day2-first-line');
      day2Log.info('day2-second-line');
      await vi.advanceTimersByTimeAsync(0);

      const day2Text = day2Written.join('');
      const day2Lines = day2Text.trimEnd().split('\n');
      expect(day2Lines[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);
      expect(day2Text).toContain('day2-first-line');
      expect(day2Text).toContain('day2-second-line');
      expect(day2Text).not.toContain('day1-backoff-fatal');
      expect(logger.getLogStreamHealth().main.active).toBe(true);
      expect(logger.getLogStreamHealth().main.lastFailure).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 回归依据（Review P2-2）：已退役的旧 WriteStream 飞行中写回调晚到时若无条件 markSlotHealthy，
  // 会将切入同步模式后 appendMainLinesSync 刚记录的 ENOSPC 故障清成 null 并误报 active=true。
  it('does not let a late write callback from a retired WriteStream clear a sync-mode failure', async () => {
    // reset-modules: fresh logger instance to deterministically hold and release one in-flight stream write.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      const inFlightDone: Array<() => void> = [];
      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const isMain = String(file).endsWith('.log');
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain) {
              // 模拟内核已写入但 JS 回调尚未返回：退役流仅走 end()，随后晚到回调报告成功。
              fs.appendFileSync(String(file), chunk);
              inFlightDone.push(() => done());
              return;
            }
            done();
          },
        });
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      // 触发首次 setImmediate 泵，使初始写入进入旧 WriteStream 的飞行态（回调暂未返回）。
      await vi.advanceTimersByTimeAsync(0);
      expect(inFlightDone).toHaveLength(1);

      vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: sync flush disk full'), { code: 'ENOSPC' });
      });

      logger.createLogger('lifecycle').error('crash-while-old-write-in-flight');
      logger.flushMainLogSync({ enterSyncMode: true });

      expect(logger.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC');
      expect(logger.getLogStreamHealth().main.active).toBe(false);

      // 旧 WriteStream 飞行中的写回调晚到并报告成功：不得抹掉同步模式的 ENOSPC 故障。
      inFlightDone.shift()!();
      await vi.advanceTimersByTimeAsync(0);

      const health = logger.getLogStreamHealth().main;
      expect(health.lastFailure?.stage).toBe('write');
      expect(health.lastFailure?.code).toBe('ENOSPC');
      expect(health.active).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 回归依据（Codex Review P1）：跨午夜切流时 flushQueuedLinesForOldStream 写给旧流的收尾批次
  // 必须纳入 mainInFlights 跟踪，且不得阻塞新一天活跃流；若在旧流写回调完成前即发生致命崩溃，
  // flushMainLogSync() 必须同步补写旧日期未完成批次并中止旧流；旧流已提前销毁时则直接同步落盘旧日期行。
  it('tracks midnight rollover writes in-flight without blocking Day-2 and flushes them on fatal crash', async () => {
    // reset-modules: fresh logger instance driven by fake wall clock across midnight rollover.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 59, 0));
      const day1MainStreams: Writable[] = [];
      let mainOpenCount = 0;
      let day1WriteCount = 0;

      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const filePath = String(file);
        const isMain = filePath.endsWith('.log');
        const openIdx = isMain ? ++mainOpenCount : 0;
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain && openIdx === 1) {
              day1WriteCount++;
              if (day1WriteCount === 1) {
                // Day 1 首写正常落盘完成。
                fs.appendFileSync(filePath, chunk);
                done();
                return;
              }
              // Day 1 跨天收尾写故意挂起不落盘，模拟崩溃发生在旧流写完成之前。
              return;
            }
            if (isMain) {
              fs.appendFileSync(filePath, chunk);
            }
            done();
          },
        });
        if (isMain && openIdx === 1) {
          day1MainStreams.push(stream);
        }
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      await vi.advanceTimersByTimeAsync(0);

      const day1LogPath = path.join(logDir, 'main-2026-12-05.log');
      const day2LogPath = path.join(logDir, 'main-2026-12-06.log');
      expect(fs.existsSync(day1LogPath)).toBe(true);

      // Day 1 排队一条日志（尚未泵出），同一事件循环内跨午夜写入 Day 2 日志，
      // 确保走的是 ensureDailySlot -> flushQueuedLinesForOldStream 路径。
      const log = logger.createLogger('lifecycle');
      log.info('day1-rollover-queued-line');
      expect(day1WriteCount).toBe(1);

      vi.setSystemTime(new Date(2026, 11, 6, 0, 0, 1, 0));
      log.info('day2-async-line-while-day1-retiring');
      expect(day1WriteCount).toBe(2);
      // 推进一个事件循环：验证 Day 1 退役旧流的在途写不阻塞 Day 2 新流正常落盘。
      await vi.advanceTimersByTimeAsync(0);

      expect(fs.readFileSync(day2LogPath, 'utf8')).toContain('day2-async-line-while-day1-retiring');
      expect(fs.readFileSync(day1LogPath, 'utf8')).not.toContain('day1-rollover-queued-line');

      // 此时 Day 1 跨天收尾批次仍未完成，立刻发生致命崩溃并同步刷盘。
      log.fatal('day2-fatal-before-day1-rollover-finishes');
      logger.flushMainLogSync({ enterSyncMode: true });

      const day1Content = fs.readFileSync(day1LogPath, 'utf8');
      expect(day1Content.split('day1-rollover-queued-line').length - 1).toBe(1);
      expect(day1MainStreams[0]?.destroyed).toBe(true);

      const day2Content = fs.readFileSync(day2LogPath, 'utf8');
      expect(day2Content.split('\n')[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);
      expect(day2Content.split('day2-async-line-while-day1-retiring').length - 1).toBe(1);
      expect(day2Content.split('day2-fatal-before-day1-rollover-finishes').length - 1).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 回归依据（Codex Review P1）：跨午夜切流时若旧流已提前销毁，仍排队中的旧日期日志不得静默丢弃，
  // 应通过 fail-safe 同步追加落盘到旧日期文件。
  it('sync-flushes queued Day-1 lines when old stream is already destroyed before midnight rollover', async () => {
    // reset-modules: fresh logger instance driven by fake wall clock across midnight rollover.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 59, 0));
      const day1MainStreams: Writable[] = [];
      let mainOpenCount = 0;

      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const filePath = String(file);
        const isMain = filePath.endsWith('.log');
        const openIdx = isMain ? ++mainOpenCount : 0;
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain) fs.appendFileSync(filePath, chunk);
            done();
          },
        });
        if (isMain && openIdx === 1) day1MainStreams.push(stream);
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      await vi.advanceTimersByTimeAsync(0);

      const log = logger.createLogger('lifecycle');
      log.info('day1-queued-before-destroyed-rollover');
      // 同一事件循环内旧流提前销毁且墙钟已跨午夜（尚未进入 setImmediate 泵），
      // 此时下一条 Day 2 日志直接进入 ensureDailySlot -> flushQueuedLinesForOldStream。
      day1MainStreams[0]?.destroy();
      vi.setSystemTime(new Date(2026, 11, 6, 0, 0, 1, 0));

      log.info('day2-line-after-destroyed-day1');
      await vi.advanceTimersByTimeAsync(0);

      const day1Content = fs.readFileSync(path.join(logDir, 'main-2026-12-05.log'), 'utf8');
      const day2Content = fs.readFileSync(path.join(logDir, 'main-2026-12-06.log'), 'utf8');
      expect(day1Content.split('day1-queued-before-destroyed-rollover').length - 1).toBe(1);
      expect(day2Content.split('day2-line-after-destroyed-day1').length - 1).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 回归依据（Codex Review P1）：mainSlot 写流报错（如 ENOSPC）进入退避时，
  // 应丢弃普通待写行以避免内存增长，但必须保留在途和排队中的当前日期 FATAL 行，
  // 以便紧随其后的 flushMainLogSync() 在磁盘恢复后按原序落盘。
  it('preserves in-flight and queued FATAL lines while dropping non-fatal lines when stream errors', async () => {
    // reset-modules: fresh logger instance with deterministic in-flight write error on mainSlot.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      const failPendingWrite: Array<(err: Error) => void> = [];
      let mainWriteCount = 0;

      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const filePath = String(file);
        const isMain = filePath.endsWith('.log');
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain) {
              mainWriteCount++;
              if (mainWriteCount === 1) {
                // 首写（哨兵 + 启动行）正常落盘。
                fs.appendFileSync(filePath, chunk);
                done();
                return;
              }
              // 第二次写（包含在途 FATAL）挂起，随后以 ENOSPC 失败。
              failPendingWrite.push((err) => done(err));
              return;
            }
            done();
          },
        });
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      const mainLogPath = logger.getCurrentMainLogPath();
      await vi.advanceTimersByTimeAsync(0);

      const log = logger.createLogger('process');
      // 触发第二批异步写进入在途状态（含 FATAL 行）。
      log.fatal('fatal-inflight-must-survive');
      await vi.advanceTimersByTimeAsync(0);
      expect(failPendingWrite).toHaveLength(1);

      // 趁第二批仍在途时继续排队普通日志与 FATAL 日志。
      log.info('non-fatal-queued-must-be-dropped');
      log.fatal('fatal-queued-must-survive-stream-error');

      // 流写失败（ENOSPC），触发 write 回调与 stream.on('error') 进入退避。
      failPendingWrite.shift()!(Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(logger.getLogStreamHealth().main.active).toBe(false);
      expect(logger.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC');

      // 紧随其后的崩溃同步刷盘（此时真实 fs.appendFileSync 成功）必须保住全部 FATAL 且不写普通行。
      logger.flushMainLogSync({ enterSyncMode: true });

      const content = fs.readFileSync(mainLogPath, 'utf8');
      expect(content.split('\n')[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);
      expect(content.split('fatal-inflight-must-survive').length - 1).toBe(1);
      expect(content.split('fatal-queued-must-survive-stream-error').length - 1).toBe(1);
      expect(content.indexOf('fatal-inflight-must-survive')).toBeLessThan(
        content.indexOf('fatal-queued-must-survive-stream-error'),
      );
      expect(content).not.toContain('non-fatal-queued-must-be-dropped');
    } finally {
      vi.useRealTimers();
    }
  });

  // 回归依据（Codex Review P1）：跨午夜切流后 mainSlot.stream 已指向新一天流，若退役旧流的
  // 跨天收尾批次随后异步报错（如 ENOSPC），其 FATAL 行必须保留并在随后的 flushMainLogSync()
  // 中补写回旧日期文件，且不得污染新一天日志文件。
  it('retains fatal rollover writes when a retired old-day stream errors after midnight rollover', async () => {
    // reset-modules: fresh logger instance driven by fake wall clock across midnight rollover.
    vi.resetModules();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 59, 0));
      const failRetiredWrite: Array<(err: Error) => void> = [];
      let mainOpenCount = 0;
      let day1WriteCount = 0;

      vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
        const filePath = String(file);
        const isMain = filePath.endsWith('.log');
        const openIdx = isMain ? ++mainOpenCount : 0;
        const stream = new Writable({
          write(chunk, _encoding, done) {
            if (isMain && openIdx === 1) {
              day1WriteCount++;
              if (day1WriteCount === 1) {
                fs.appendFileSync(filePath, chunk);
                done();
                return;
              }
              failRetiredWrite.push((err) => done(err));
              return;
            }
            if (isMain) fs.appendFileSync(filePath, chunk);
            done();
          },
        });
        process.nextTick(() => stream.emit('open'));
        return stream as fs.WriteStream;
      });

      const logger = await import('../logger.js');
      logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
      await vi.advanceTimersByTimeAsync(0);

      const log = logger.createLogger('process');
      log.info('day1-retired-nonfatal-dropped');
      log.fatal('day1-retired-fatal-must-survive');

      // 同一事件循环跨午夜并写入 Day 2，使 Day 1 流退役且收尾批次在途。
      vi.setSystemTime(new Date(2026, 11, 6, 0, 0, 1, 0));
      log.info('day2-active-line-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(failRetiredWrite).toHaveLength(1);

      // 退役后的 Day 1 流异步报错，此时 mainSlot.stream 已指向 Day 2。
      failRetiredWrite.shift()!(Object.assign(new Error('ENOSPC: retired stream error'), { code: 'ENOSPC' }));
      await vi.advanceTimersByTimeAsync(0);

      // Day 2 正常写入不受影响，随后发生崩溃同步刷盘。
      log.info('day2-active-line-2');
      await vi.advanceTimersByTimeAsync(0);
      logger.flushMainLogSync({ enterSyncMode: true });

      const day1Content = fs.readFileSync(path.join(logDir, 'main-2026-12-05.log'), 'utf8');
      const day2Content = fs.readFileSync(path.join(logDir, 'main-2026-12-06.log'), 'utf8');
      expect(day1Content.split('day1-retired-fatal-must-survive').length - 1).toBe(1);
      expect(day1Content).not.toContain('day1-retired-nonfatal-dropped');
      expect(day2Content.split('day2-active-line-1').length - 1).toBe(1);
      expect(day2Content.split('day2-active-line-2').length - 1).toBe(1);
      expect(day2Content).not.toContain('day1-retired-fatal-must-survive');
    } finally {
      vi.useRealTimers();
    }
  });
});
