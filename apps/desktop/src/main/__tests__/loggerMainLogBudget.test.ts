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
