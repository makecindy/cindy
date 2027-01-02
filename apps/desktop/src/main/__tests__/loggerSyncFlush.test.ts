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

  it('bounds repeated Node timer warnings by monotonic time without hiding other errors', async () => {
    // reset-modules: initLogger installs process-wide console handlers once.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: 'test' });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    try {
      for (let i = 0; i < 1000; i++) {
        console.error(`(node:123) TimeoutOverflowWarning: ${3_000_000_000 - i} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`);
      }
      console.error('(node:123) DeprecationWarning: unrelated');
      console.error('unexpected timer error');
      clock.mockReturnValue(60_010);
      console.error('(node:123) TimeoutOverflowWarning: next window');
      logger.createLogger('process').fatal('fatal after warning burst');
      logger.flushMainLogSync({ enterSyncMode: true });
      const content = fs.readFileSync(logger.getCurrentMainLogPath(), 'utf8');
      expect(content.match(/TimeoutOverflowWarning:/g)).toHaveLength(2);
      expect(content).toContain('suppressed=999');
      expect(content).toContain('DeprecationWarning: unrelated');
      expect(content).toContain('unexpected timer error');
      expect(content).toContain('fatal after warning burst');
      expect(content.length).toBeLessThan(4096);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds a high-frequency warning flood with folded counts and a daily byte cap while keeping fatal records', async () => {
    // reset-modules: initLogger installs process-wide console handlers once.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.__testing.setMainLogDayByteLimit(4_096);
    logger.initLogger({ isDev: false, level: 'info', logDir, version: 'test' });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    try {
      for (let i = 0; i < 20_000; i++) {
        console.error(`(node:123) TimeoutOverflowWarning: ${3_000_000_000 - i} does not fit into a 32-bit signed integer.`);
      }
      const log = logger.createLogger('flood');
      for (let i = 0; i < 5_000; i++) log.warn('file watcher overloaded');
      for (let i = 0; i < 5_000; i++) log.warn(`distinct warning ${i} ${'x'.repeat(200)}`);
      log.fatal('fatal survives warning flood');
      logger.flushMainLogSync({ enterSyncMode: true });
      const logPath = logger.getCurrentMainLogPath();
      const content = fs.readFileSync(logPath, 'utf8');
      expect(content.match(/TimeoutOverflowWarning:/g)).toHaveLength(1);
      expect(content.match(/file watcher overloaded/g)).toHaveLength(1);
      expect(content).toContain('main log day size limit (4096 bytes) reached; dropping non-fatal records');
      expect(content).toContain('fatal survives warning flood');
      expect(fs.statSync(logPath).size).toBeLessThanOrEqual(4_096 + 1_024);
    } finally {
      clock.mockRestore();
    }
  });

  it('flushes same-turn fatal and shutdown logs synchronously without duplicates and preserves record boundaries for collectLogs', async () => {
    // reset-modules: initLogger() is one-shot per process and enterSyncMode permanently latches the module.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });

    const mainLogPath = logger.getCurrentMainLogPath();
    await vi.waitFor(() => {
      expect(fs.existsSync(mainLogPath)).toBe(true);
      expect(fs.readFileSync(mainLogPath, 'utf8')).toContain('=== App started ===');
    });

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

    logger.flushMainLogSync({ enterSyncMode: true });

    lifecycleLog.info('runQuitDisposers completed');

    const immediateContent = fs.readFileSync(mainLogPath, 'utf8');
    const immediateLines = immediateContent.trimEnd().split('\n');

    expect(MAIN_LOG_RECORD_HEAD_RE.test(immediateLines[0])).toBe(true);
    expect(immediateLines[0]).toContain(`[logger] ${RECORD_FORMAT_SENTINEL_MSG}`);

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

    const forgedLine = immediateLines.find((line) => line.includes(forgedMarker))!;
    expect(forgedLine.startsWith(' ')).toBe(true);
    expect(MAIN_LOG_RECORD_HEAD_RE.test(forgedLine)).toBe(false);

    expect(trackedMainStreams.length).toBe(1);
    await waitForStreamClosed(trackedMainStreams[0]);
    const settledContent = fs.readFileSync(mainLogPath, 'utf8');
    expect(settledContent).toBe(immediateContent);
    for (const needle of expectedOrder) {
      expect(settledContent.split(needle).length - 1).toBe(1);
    }

    const collected = await runCollectLogs(logDir);
    expect(collected.stats.filesSkippedLegacyFormat).toBe(0);
    const msgs = collected.records.map((r) => `[${r.scope}] ${r.msg}`);
    expect(msgs.some((m) => m.includes('[process] uncaughtException: Error: BOOM_SYNC_FLUSH'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] arming shutdown hard-kill watchdog:'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] render-process-gone: reason=crashed exitCode=2'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] beginShutdown timeoutMs=2000 reason=render-process-gone:crashed'))).toBe(true);
    expect(msgs.some((m) => m.includes('[lifecycle] runQuitDisposers completed'))).toBe(true);
    expect(collected.records.filter((r) => r.scope === 'lifecycle' && r.msg === forgedMarker)).toHaveLength(0);
  });

  it('writes format sentinel at byte 0 when fatal flush happens in the very first turn before initial async write completes', async () => {
    // reset-modules: fresh process boot boundary before the first async sentinel pump runs.
    vi.resetModules();
    trackRealLogStreams();
    const logger = await import('../logger.js');
    logger.initLogger({ isDev: false, level: 'info', logDir, version: '0.1.159-test' });
    const mainLogPath = logger.getCurrentMainLogPath();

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

      await vi.advanceTimersByTimeAsync(0);
      expect(inFlightDone).toHaveLength(1);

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
              fs.appendFileSync(String(file), chunk);
              done();
              return;
            }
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

      await vi.advanceTimersByTimeAsync(0);
      log.error('repeated-identical-fatal');
      await vi.advanceTimersByTimeAsync(0);
      log.error('repeated-identical-fatal');
      await vi.advanceTimersByTimeAsync(0);
      expect(heldDone).toHaveLength(1);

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

    expect(fs.readFileSync(mainLogPath, 'utf8')).toContain('sync-flushed-line-A');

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

      logger.createLogger('process').fatal('day1-backoff-fatal');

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
      await vi.advanceTimersByTimeAsync(0);
      expect(inFlightDone).toHaveLength(1);

      vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: sync flush disk full'), { code: 'ENOSPC' });
      });

      logger.createLogger('lifecycle').error('crash-while-old-write-in-flight');
      logger.flushMainLogSync({ enterSyncMode: true });

      expect(logger.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC');
      expect(logger.getLogStreamHealth().main.active).toBe(false);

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
                fs.appendFileSync(filePath, chunk);
                done();
                return;
              }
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

      const log = logger.createLogger('lifecycle');
      log.info('day1-rollover-queued-line');
      expect(day1WriteCount).toBe(1);

      vi.setSystemTime(new Date(2026, 11, 6, 0, 0, 1, 0));
      log.info('day2-async-line-while-day1-retiring');
      expect(day1WriteCount).toBe(2);
      await vi.advanceTimersByTimeAsync(0);

      expect(fs.readFileSync(day2LogPath, 'utf8')).toContain('day2-async-line-while-day1-retiring');
      expect(fs.readFileSync(day1LogPath, 'utf8')).not.toContain('day1-rollover-queued-line');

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
                fs.appendFileSync(filePath, chunk);
                done();
                return;
              }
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
      log.fatal('fatal-inflight-must-survive');
      await vi.advanceTimersByTimeAsync(0);
      expect(failPendingWrite).toHaveLength(1);

      log.info('non-fatal-queued-must-be-dropped');
      log.fatal('fatal-queued-must-survive-stream-error');

      failPendingWrite.shift()!(Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(logger.getLogStreamHealth().main.active).toBe(false);
      expect(logger.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC');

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

      vi.setSystemTime(new Date(2026, 11, 6, 0, 0, 1, 0));
      log.info('day2-active-line-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(failRetiredWrite).toHaveLength(1);

      failRetiredWrite.shift()!(Object.assign(new Error('ENOSPC: retired stream error'), { code: 'ENOSPC' }));
      await vi.advanceTimersByTimeAsync(0);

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
