import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => 'test', getPath: () => '' },
}));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-log-budget-'));
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('被丢弃的写入不占当日预算,存储恢复后仍能继续写', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const mainWritten: string[] = [];
  let failing = true;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const isMain = String(file).endsWith('.log');
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (isMain && failing) {
          done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          return;
        }
        if (isMain) mainWritten.push(String(chunk));
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { createLogger, initLogger, getLogStreamHealth, __testing } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: path.join(root, 'budget') });
    __testing.setMainLogDayByteLimit(512);
    const logger = createLogger('budget');
    for (let i = 0; i < 40; i += 1) logger.info(`dropped line ${i}`);
    await vi.waitFor(() => expect(getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC'));

    failing = false;
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_500);
      logger.info('recovered line');
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    expect(mainWritten.some((line) => line.includes('recovered line'))).toBe(true);
  } finally {
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('初始化前发出的告警不占用初始化后的折叠窗口', async () => {
  // reset-modules: initLogger 每进程只初始化一次,需从全新模块状态开始
  vi.resetModules();
  const { createLogger, initLogger, flushMainLogSync } = await import('../logger.js');
  const dir = path.join(root, 'preinit');
  const logger = createLogger('mcp-app-binding');
  logger.warn('pre-init warning');
  initLogger({ isDev: false, level: 'trace', logDir: dir });
  logger.warn('pre-init warning');
  flushMainLogSync();
  const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
  const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  expect(text).toContain('pre-init warning');
});

it('普通告警的折叠窗口用单调时钟,系统时钟回拨不会长期压制', async () => {
  // reset-modules: initLogger 每进程只初始化一次,上一个用例的日志槽位与 fs 桩不能带入
  vi.resetModules();
  const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
  const dir = path.join(root, 'fold');
  initLogger({ isDev: false, level: 'trace', logDir: dir });
  const logger = createLogger('fold');
  const perfNow = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const foldCount = (): number => {
    flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    return text.split('folded message').length - 1;
  };
  try {
    logger.warn('folded message');
    expect(foldCount()).toBe(1);

    perfNow.mockReturnValue(1_000 + 59_000);
    logger.warn('folded message');
    expect(foldCount()).toBe(1);

    perfNow.mockReturnValue(1_000 + 61_000);
    logger.warn('folded message');
    expect(foldCount()).toBe(2);
  } finally {
    perfNow.mockRestore();
  }
});

it('带结构化上下文的重复告警每次都留痕,只有纯文本告警按 scope + message 折叠', async () => {
  // reset-modules: initLogger 每进程只初始化一次,折叠窗口需从全新模块状态开始
  vi.resetModules();
  const { createLogger, initLogger, flushMainLogSync } = await import('../logger.js');
  const dir = path.join(root, 'context-warn');
  initLogger({ isDev: false, level: 'trace', logDir: dir });
  const logger = createLogger('renewal');
  logger.warn('renewed login was not saved', { code: 'ENOSPC' });
  logger.warn('renewed login was not saved', { code: 'ENOSPC' });
  logger.warn({ ghostId: 'g1', stage: 'read', code: 'EIO' }, 'read ghost secret failed');
  logger.warn({ ghostId: 'g1', stage: 'read', code: 'EIO' }, 'read ghost secret failed');
  logger.warn('repeated plain warning');
  logger.warn('repeated plain warning');
  flushMainLogSync();
  const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
  const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  expect(text.split('renewed login was not saved').length - 1).toBe(2);
  expect(text.split('read ghost secret failed').length - 1).toBe(2);
  expect(text.split('repeated plain warning').length - 1).toBe(1);
});

it('渲染进程转发来的重复告警每次留痕,不按纯文本折叠', async () => {
  // reset-modules: initLogger 每进程只初始化一次,折叠窗口需从全新模块状态开始
  vi.resetModules();
  const { initLogger, flushMainLogSync, writeFromRenderer } = await import('../logger.js');
  const dir = path.join(root, 'renderer-warn');
  initLogger({ isDev: false, level: 'trace', logDir: dir });
  const line = 'open failed {"code":"PRECONDITION_FAILED","remoteCode":null,"hasSharedRecovery":false}';
  writeFromRenderer('warn', 'side-chat', line);
  writeFromRenderer('warn', 'side-chat', line);
  flushMainLogSync();
  const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
  const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  expect(text.split('open failed').length - 1).toBe(2);
});

it('部分写入后失败时不把已落盘的字节退回当日预算', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const dir = path.join(root, 'partial');
  let failing = false;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (isMain && failing) {
          try { fs.appendFileSync(name, String(chunk).slice(0, 1500)); } catch { }
          done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          return;
        }
        if (isMain) { try { fs.appendFileSync(name, String(chunk)); } catch { } }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { createLogger, initLogger, getLogStreamHealth, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('partial');
    logger.info(`kept line ${'a'.repeat(200)}`);
    await vi.waitFor(() => {
      const written = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
      expect(written).toBeTruthy();
    });

    failing = true;
    logger.info(`big line ${'b'.repeat(2000)}`);
    await vi.waitFor(() => expect(getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC'));

    failing = false;
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_500);
      for (let i = 0; i < 40; i += 1) logger.info(`after recovery ${i} ${'c'.repeat(120)}`);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    const notice = text.match(/\[[^\]]+\] \[WARN\s*\] \[logger\] main log day size limit \(4096 bytes\) reached; dropping non-fatal records\n/);
    expect(Buffer.byteLength(text) - Buffer.byteLength(notice ? notice[0] : '')).toBeLessThanOrEqual(4096);
  } finally {
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('时钟回拨到旧日期时保留在途写入的预留', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const dir = path.join(root, 'rollback');
  let mainStreams = 0;
  let dayOneDone: ((err?: Error | null) => void) | null = null;
  let heldChunk = '';
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const holdFirstWrite = isMain && ++mainStreams === 1;
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (holdFirstWrite) { heldChunk = String(chunk); dayOneDone = done; return; }
        if (isMain) { try { fs.appendFileSync(name, String(chunk)); } catch { } }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('rollback');
    logger.info(`day one big line ${'x'.repeat(3400)}`);
    await tick();
    expect(dayOneDone).not.toBeNull();

    vi.setSystemTime(new Date(2026, 11, 31, 0, 0, 1));
    logger.info(`day two line ${'y'.repeat(100)}`);
    await tick();

    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 58));
    for (let i = 0; i < 40; i += 1) {
      logger.info(`day one more ${i} ${'z'.repeat(120)}`);
      await tick();
    }
    const dayOneFile = fs.readdirSync(dir).find((name) => name.includes('2026-12-30'));
    expect(dayOneFile).toBeTruthy();
    fs.appendFileSync(path.join(dir, dayOneFile!), heldChunk);
    dayOneDone!();
    await tick();
    flushMainLogSync();
    const dayOne = fs.readdirSync(dir)
      .filter((name) => name.includes('2026-12-30'))
      .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
      .join('');
    const notice = dayOne.match(/\[[^\]]+\] \[WARN\s*\] \[logger\] main log day size limit \(4096 bytes\) reached; dropping non-fatal records\n/);
    expect(Buffer.byteLength(dayOne) - Buffer.byteLength(notice ? notice[0] : '')).toBeLessThanOrEqual(4096);
  } finally {
    vi.useRealTimers();
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('时钟回拨后在途写入成功落盘时按文件实际大小重算当日预算', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const dir = path.join(root, 'rollback-success');
  let mainStreams = 0;
  let dayOneDone: ((err?: Error | null) => void) | null = null;
  let firstPayloadBytes = 0;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const holdFirstWrite = isMain && ++mainStreams === 1;
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (isMain) { try { fs.appendFileSync(name, String(chunk)); } catch { } }
        if (holdFirstWrite) { firstPayloadBytes = Buffer.byteLength(String(chunk)); dayOneDone = done; return; }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('rollback');
    logger.info(`day one line ${'x'.repeat(1200)}`);
    await tick();
    expect(dayOneDone).not.toBeNull();
    expect(firstPayloadBytes).toBeGreaterThan(1100);

    vi.setSystemTime(new Date(2026, 11, 31, 0, 0, 1));
    logger.info(`day two line ${'y'.repeat(100)}`);
    await tick();

    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 58));
    logger.info(`day one restore ${'z'.repeat(100)}`);
    await tick();
    dayOneDone!();
    await tick();
    logger.info(`day one after ${'w'.repeat(1100)}`);
    await tick();
    flushMainLogSync();
    const dayOne = fs.readdirSync(dir)
      .filter((name) => name.includes('2026-12-30'))
      .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
      .join('');
    expect(dayOne).toContain('day one after');
    const notice = dayOne.match(/\[[^\]]+\] \[WARN\s*\] \[logger\] main log day size limit \(4096 bytes\) reached; dropping non-fatal records\n/);
    expect(notice).toBeNull();
    expect(Buffer.byteLength(dayOne)).toBeLessThanOrEqual(4096);
  } finally {
    vi.useRealTimers();
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it.skipIf(process.platform === 'win32')('主日志被外部删除后仍按已打开文件的实际大小计入当日预算', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const dir = path.join(root, 'unlinked');
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const tracked: { main: fs.WriteStream | null } = { main: null };
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    if (path.basename(String(args[0])).startsWith('main-')) tracked.main = stream;
    return stream;
  });
  try {
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('unlink');
    const settle = async (): Promise<void> => {
      await vi.waitFor(() => expect(tracked.main?.writableLength ?? 0).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    logger.info(`first line ${'a'.repeat(120)}`);
    await vi.waitFor(() => {
      const fd = (tracked.main as unknown as { fd?: unknown } | null)?.fd;
      expect(typeof fd).toBe('number');
      const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
      expect(file && fs.statSync(path.join(dir, file)).size > 0).toBe(true);
    });
    await settle();
    const activeName = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'))!;
    const activeFile = path.join(dir, activeName);
    const fd = (tracked.main as unknown as { fd: number }).fd;
    fs.unlinkSync(activeFile);
    for (let i = 0; i < 60; i += 1) {
      logger.info(`flood line ${i} ${'b'.repeat(120)}`);
      await settle();
    }
    const writtenBytes = fs.fstatSync(fd).size;
    expect(fs.existsSync(activeFile)).toBe(false);
    expect(writtenBytes).toBeLessThanOrEqual(4096 + 512);
    flushMainLogSync();
  } finally {
    try { (tracked.main as unknown as { end?: () => void } | null)?.end?.(); } catch (err) { void err; }
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('跨日后旧一天的失败写入不返还新一天的预算', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const chunksByFile = new Map<string, string[]>();
  let mainStreams = 0;
  let dayOneDone: ((err?: Error | null) => void) | null = null;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const holdFirstWrite = isMain && ++mainStreams === 1;
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (holdFirstWrite) {
          dayOneDone = done;
          return;
        }
        if (isMain) {
          try { fs.appendFileSync(name, String(chunk)); } catch { }
          const list = chunksByFile.get(name) ?? [];
          list.push(String(chunk));
          chunksByFile.set(name, list);
        }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: path.join(root, 'midnight') });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('midnight');
    logger.info(`day one line ${'x'.repeat(1600)}`);
    await tick();
    expect(dayOneDone).not.toBeNull();

    vi.setSystemTime(new Date(2026, 11, 31, 0, 0, 1));
    for (let i = 0; i < 20; i += 1) logger.info(`day two fill ${i} ${'y'.repeat(60)}`);
    await tick();
    dayOneDone!(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    await tick();
    for (let i = 0; i < 80; i += 1) {
      logger.info(`day two more ${i} ${'z'.repeat(60)}`);
      await tick();
    }
    flushMainLogSync();
    const dayTwo = [...chunksByFile.entries()]
      .filter(([name]) => name.includes('2026-12-31'))
      .map(([, list]) => list.join(''))
      .join('');
    const notice = dayTwo.match(/\[[^\]]+\] \[WARN\s*\] \[logger\] main log day size limit \(4096 bytes\) reached; dropping non-fatal records\n/);
    expect(notice).not.toBeNull();
    expect(Buffer.byteLength(dayTwo) - Buffer.byteLength(notice![0])).toBeLessThanOrEqual(4096);
  } finally {
    vi.useRealTimers();
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('并发写入进程同时准入时按磁盘共享预留拒绝超额记录', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'two-writers');
  const streams: fs.WriteStream[] = [];
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    streams.push(stream);
    return stream;
  });
  try {
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(4096);
    second.__testing.setMainLogDayByteLimit(4096);
    const firstLogger = first.createLogger('first-writer');
    const secondLogger = second.createLogger('second-writer');
    firstLogger.info(`first record ${'a'.repeat(3300)}`);
    secondLogger.info(`second record ${'b'.repeat(3300)}`);
    first.flushMainLogSync();
    second.flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    const kept = Number(text.includes('first record')) + Number(text.includes('second record'));
    expect(kept).toBe(1);
    expect(text).toContain('main log day size limit (4096 bytes) reached; dropping non-fatal records');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  } finally {
    open.mockRestore();
    first.flushMainLogSync({ enterSyncMode: true });
    second.flushMainLogSync({ enterSyncMode: true });
    await Promise.all(streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try { stream.end(); } catch { stream.destroy(); }
      }
      await closed;
    }));
  }
});

it('共享日志目录中的存活写入进程预留计入当日上限,已退出进程的预留被忽略并清理', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 12, 0, 0));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    const dir = path.join(root, 'peer-reserve');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('peer');
    const livePeer = path.join(dir, `.main-log-reserve-${process.ppid}-${__testing.processStartIdentityKey(process.ppid)}-live`);
    fs.writeFileSync(livePeer, JSON.stringify({ '2026-12-30': 4000 }));
    logger.info(`blocked line ${'c'.repeat(300)}`);
    flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const withLivePeer = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(withLivePeer).not.toContain('blocked line');
    expect(withLivePeer).toContain('main log day size limit (4096 bytes) reached; dropping non-fatal records');
    expect(fs.existsSync(livePeer)).toBe(true);
    fs.unlinkSync(livePeer);
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
    const deadPid = Number(dead.stdout.toString());
    const stalePeer = path.join(dir, `.main-log-reserve-${deadPid}-m1-dead`);
    fs.writeFileSync(stalePeer, JSON.stringify({ '2026-12-30': 4000 }));
    logger.info(`accepted line ${'d'.repeat(120)}`);
    flushMainLogSync();
    const afterStale = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(afterStale).toContain('accepted line');
    expect(fs.existsSync(stalePeer)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('预留文件的进程实例与同号存活进程不符时按已退出处理并清理', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 12, 0, 0));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    const dir = path.join(root, 'pid-reuse');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(4096);
    const logger = createLogger('reuse');
    const reused = path.join(dir, `.main-log-reserve-${process.ppid}-m1-reused`);
    fs.writeFileSync(reused, JSON.stringify({ '2026-12-30': 4000 }));
    logger.info(`accepted after reuse ${'e'.repeat(120)}`);
    flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(text).toContain('accepted after reuse');
    expect(fs.existsSync(reused)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('重试退避期间被丢弃的记录不留下跨进程预留,同目录的健康写入方仍可落盘', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'dropped-reserve');
  const streams: fs.WriteStream[] = [];
  const mainStreams: fs.WriteStream[] = [];
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    streams.push(stream);
    if (path.basename(String(args[0])).startsWith('main-')) mainStreams.push(stream);
    return stream;
  });
  const reserveValues = (): number[] => fs.readdirSync(dir)
    .filter((name) => name.startsWith('.main-log-reserve-') && !name.endsWith('.tmp'))
    .flatMap((name) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>;
        return Object.values(parsed).filter((value): value is number => typeof value === 'number');
      } catch {
        return [];
      }
    });
  try {
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(4096);
    second.__testing.setMainLogDayByteLimit(4096);
    const firstLogger = first.createLogger('dropped-writer');
    const secondLogger = second.createLogger('second-writer');
    first.flushMainLogSync();
    second.flushMainLogSync();
    expect(reserveValues()).toEqual([]);
    mainStreams[0].destroy(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    await vi.waitFor(() => expect(first.getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC'));
    firstLogger.info(`dropped during backoff ${'p'.repeat(3300)}`);
    expect(reserveValues().filter((bytes) => bytes > 1000)).toEqual([]);
    secondLogger.info(`healthy peer ${'h'.repeat(650)}`);
    second.flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(text).toContain('healthy peer');
    expect(text).not.toContain('main log day size limit');
  } finally {
    open.mockRestore();
    first.flushMainLogSync({ enterSyncMode: true });
    second.flushMainLogSync({ enterSyncMode: true });
    await Promise.all(streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try { stream.end(); } catch { stream.destroy(); }
      }
      await closed;
    }));
  }
});

it('同步模式追加成功后按磁盘实际大小重算当日预算,连续写入不会提前触发上限', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
  const dir = path.join(root, 'sync-append');
  initLogger({ isDev: false, level: 'trace', logDir: dir });
  __testing.setMainLogDayByteLimit(4096);
  const logger = createLogger('sync-writer');
  flushMainLogSync({ enterSyncMode: true });
  for (let i = 0; i < 5; i += 1) logger.info(`sync record ${i} ${'s'.repeat(520)}`);
  const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
  const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  for (let i = 0; i < 5; i += 1) expect(text).toContain(`sync record ${i}`);
  expect(text).not.toContain('main log day size limit');
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
});

it('跨日打开新日志流时保留已准入记录的跨进程预留', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'new-day-reserve');
  const streams: fs.WriteStream[] = [];
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    streams.push(stream);
    return stream;
  });
  const origRename = fs.renameSync.bind(fs);
  let armed = false;
  let publications = 0;
  let interleaved = false;
  let secondLogger: ReturnType<typeof second.createLogger> | null = null;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    origRename(from, to);
    if (!armed || interleaved || !String(to).includes('.main-log-reserve-')) return;
    publications += 1;
    if (publications !== 2) return;
    interleaved = true;
    secondLogger!.info(`peer record ${'b'.repeat(3000)}`);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 0, 0));
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(8192);
    second.__testing.setMainLogDayByteLimit(8192);
    const firstLogger = first.createLogger('first-writer');
    secondLogger = second.createLogger('second-writer');
    first.flushMainLogSync();
    second.flushMainLogSync();
    vi.setSystemTime(new Date(2026, 11, 31, 0, 0, 1));
    armed = true;
    firstLogger.info(`first record ${'a'.repeat(5800)}`);
    armed = false;
    expect(interleaved).toBe(true);
    first.flushMainLogSync();
    second.flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.includes('2026-12-31') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(text).toContain('first record');
    expect(text).not.toContain('peer record');
    expect(text).toContain('main log day size limit (8192 bytes) reached; dropping non-fatal records');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  } finally {
    armed = false;
    vi.useRealTimers();
    rename.mockRestore();
    open.mockRestore();
    first.flushMainLogSync({ enterSyncMode: true });
    second.flushMainLogSync({ enterSyncMode: true });
    await Promise.all(streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try { stream.end(); } catch { stream.destroy(); }
      }
      await closed;
    }));
  }
});

it('跨进程预留发布失败时拒绝非致命记录并写入上限提示', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'publish-failure');
  const streams: fs.WriteStream[] = [];
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    streams.push(stream);
    return stream;
  });
  try {
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(8192);
    second.__testing.setMainLogDayByteLimit(8192);
    const firstLogger = first.createLogger('first-writer');
    const secondLogger = second.createLogger('second-writer');
    firstLogger.info(`first small ${'s'.repeat(80)}`);
    secondLogger.info(`second small ${'t'.repeat(80)}`);
    first.flushMainLogSync();
    second.flushMainLogSync();
    await new Promise((resolve) => setImmediate(resolve));
    const origRename = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).includes('.main-log-reserve-')) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      origRename(from, to);
    });
    try {
      firstLogger.info(`first record ${'a'.repeat(5000)}`);
      secondLogger.info(`second record ${'b'.repeat(5000)}`);
      first.flushMainLogSync();
      second.flushMainLogSync();
    } finally {
      rename.mockRestore();
    }
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(text).not.toContain('first record');
    expect(text).not.toContain('second record');
    expect(text).toContain('main log day size limit (8192 bytes) reached; dropping non-fatal records');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  } finally {
    open.mockRestore();
    first.flushMainLogSync({ enterSyncMode: true });
    second.flushMainLogSync({ enterSyncMode: true });
    await Promise.all(streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try { stream.end(); } catch { stream.destroy(); }
      }
      await closed;
    }));
  }
});

it('对端预留目录无法枚举时拒绝非致命记录并写入上限提示', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'enum-failure');
  const streams: fs.WriteStream[] = [];
  const origCreateWriteStream = fs.createWriteStream.bind(fs);
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = origCreateWriteStream(...args);
    streams.push(stream);
    return stream;
  });
  const origReaddir = fs.readdirSync.bind(fs);
  let hidePeers = false;
  const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
    if (hidePeers && path.resolve(String(target)) === path.resolve(dir)) {
      throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
    }
    return (origReaddir as unknown as (target: fs.PathLike, options?: unknown) => unknown)(target, options);
  }) as unknown as typeof fs.readdirSync);
  try {
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(8192);
    second.__testing.setMainLogDayByteLimit(8192);
    const firstLogger = first.createLogger('first-writer');
    const secondLogger = second.createLogger('second-writer');
    firstLogger.info(`first small ${'s'.repeat(80)}`);
    secondLogger.info(`second small ${'t'.repeat(80)}`);
    first.flushMainLogSync();
    second.flushMainLogSync();
    await new Promise((resolve) => setImmediate(resolve));
    hidePeers = true;
    try {
      firstLogger.info(`first record ${'a'.repeat(5000)}`);
      secondLogger.info(`second record ${'b'.repeat(5000)}`);
    } finally {
      hidePeers = false;
    }
    first.flushMainLogSync();
    second.flushMainLogSync();
    const file = fs.readdirSync(dir).find((name) => name.startsWith('main-') && name.endsWith('.log'));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
    expect(text).not.toContain('first record');
    expect(text).not.toContain('second record');
    expect(text).toContain('main log day size limit (8192 bytes) reached; dropping non-fatal records');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  } finally {
    readdir.mockRestore();
    open.mockRestore();
    first.flushMainLogSync({ enterSyncMode: true });
    second.flushMainLogSync({ enterSyncMode: true });
    await Promise.all(streams.map(async (stream) => {
      if (stream.closed) return;
      const closed = once(stream, 'close').catch(() => undefined);
      if (!stream.writableEnded && !stream.destroyed) {
        try { stream.end(); } catch { stream.destroy(); }
      }
      await closed;
    }));
  }
});

it('跨日切换后旧日期在途写入完成时清掉已失效的跨进程预留', async () => {
  // reset-modules: 需要两个各自独立的 logger 模块状态,模拟共享同一日志目录的两个写入进程
  vi.resetModules();
  const first = await import('../logger.js');
  // reset-modules: 第二个独立模块状态模拟共享同一日志目录的另一写入进程
  vi.resetModules();
  const second = await import('../logger.js');
  const dir = path.join(root, 'retired-reserve');
  let mainStreams = 0;
  let dayOneDone: ((err?: Error | null) => void) | null = null;
  let heldChunk = '';
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const holdFirstWrite = isMain && ++mainStreams === 1;
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (holdFirstWrite) { heldChunk = String(chunk); dayOneDone = done; return; }
        if (isMain) { try { fs.appendFileSync(name, String(chunk)); } catch { } }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    first.initLogger({ isDev: false, level: 'trace', logDir: dir });
    second.initLogger({ isDev: false, level: 'trace', logDir: dir });
    first.__testing.setMainLogDayByteLimit(8192);
    second.__testing.setMainLogDayByteLimit(8192);
    const firstLogger = first.createLogger('first-writer');
    const secondLogger = second.createLogger('second-writer');
    firstLogger.info(`day A batch ${'x'.repeat(3300)}`);
    await tick();
    await tick();
    expect(dayOneDone).not.toBeNull();

    vi.setSystemTime(new Date(2026, 11, 31, 0, 0, 1));
    firstLogger.info(`day B line ${'y'.repeat(100)}`);
    const dayOneFile = fs.readdirSync(dir).find((name) => name.includes('2026-12-30') && name.endsWith('.log'));
    expect(dayOneFile).toBeTruthy();
    fs.appendFileSync(path.join(dir, dayOneFile!), heldChunk);
    dayOneDone!();
    await tick();
    await tick();

    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 58));
    secondLogger.info(`second writer ${'q'.repeat(2000)}`);
    first.flushMainLogSync();
    second.flushMainLogSync();
    const text = fs.readFileSync(path.join(dir, dayOneFile!), 'utf8');
    expect(text).toContain('second writer');
    expect(text).not.toContain('main log day size limit');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
  } finally {
    vi.useRealTimers();
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('时钟在两个超限日期之间来回切换时每个日期只写一次上限提示', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  const dir = path.join(root, 'notice-dates');
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const name = String(file);
    const isMain = path.basename(name).startsWith('main-');
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (isMain) { try { fs.appendFileSync(name, String(chunk)); } catch { } }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 30, 23, 59, 59));
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(512);
    const logger = createLogger('notice-dates');
    for (let i = 0; i < 20; i += 1) {
      vi.setSystemTime(i % 2 === 0 ? new Date(2026, 11, 30, 23, 59, 59) : new Date(2026, 11, 31, 0, 0, 1));
      logger.info(`over cap ${i} ${'x'.repeat(500)}`);
      await tick();
    }
    flushMainLogSync();
    const texts = fs.readdirSync(dir)
      .filter((name) => name.startsWith('main-') && name.endsWith('.log'))
      .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
    expect(texts.length).toBe(2);
    for (const text of texts) {
      expect(text.split('main log day size limit (512 bytes) reached; dropping non-fatal records').length - 1).toBe(1);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
    }
  } finally {
    vi.useRealTimers();
    open.mockRestore();
    vi.restoreAllMocks();
  }
});

it('突发写入排队时准入不随队列长度重复扫描', async () => {
  // reset-modules: initLogger 每进程只初始化一次,当日预算与日志槽位需从全新模块状态开始
  vi.resetModules();
  const dir = path.join(root, 'burst-linear');
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation(() => {
    const stream = new Writable({ write(_chunk, _encoding, done) { done(); } });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { createLogger, initLogger, __testing, flushMainLogSync } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: dir });
    __testing.setMainLogDayByteLimit(8 * 1024 * 1024);
    const logger = createLogger('burst');
    const origByteLength = Buffer.byteLength;
    let calls = 0;
    const spy = vi.spyOn(Buffer, 'byteLength').mockImplementation(((value: unknown, encoding?: unknown) => {
      calls += 1;
      return (origByteLength as unknown as (value: unknown, encoding?: unknown) => number)(value, encoding);
    }) as unknown as typeof Buffer.byteLength);
    const count = 400;
    for (let i = 0; i < count; i += 1) logger.info(`burst record ${i}`);
    spy.mockRestore();
    expect(calls).toBeLessThan(count * 25);
    flushMainLogSync({ enterSyncMode: true });
  } finally {
    open.mockRestore();
    vi.restoreAllMocks();
  }
});
