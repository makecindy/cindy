import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  createLogger,
  getCurrentMainLogPath,
  getLogDir,
  initLogger,
} from '../logger.js';
import { collectLogs } from '../log-upload/collect.js';

let tempRoot = '';

afterAll(async () => {
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('logger current.log stable pointer', () => {
  it('maintains current.log symlinks in both logDir and userData/logs without affecting collectLogs', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-logger-ptr-'));
    const buildLogDir = path.join(tempRoot, 'build', 'apps', 'desktop', 'logs');
    const userDataDir = path.join(tempRoot, 'user-data');

    initLogger({
      isDev: false,
      level: 'info',
      logDir: buildLogDir,
      userDataDir,
      version: '0.1.200-test',
    });

    const log = createLogger('diag-test');
    log.info('pointer smoke test');

    const activePath = getCurrentMainLogPath();
    expect(getLogDir()).toBe(buildLogDir);
    expect(path.dirname(activePath)).toBe(buildLogDir);
    expect(path.basename(activePath)).toMatch(/^main-\d{4}-\d{2}-\d{2}\.log$/);

    for (let i = 0; i < 40; i += 1) {
      const stat = await fs.stat(activePath).catch(() => null);
      if (stat && stat.size > 0) break;
      // real-wait: polls a real fs WriteStream open + sentinel flush; fake timers cannot advance disk I/O.
      await new Promise((r) => setTimeout(r, 25));
    }

    const localPointer = path.join(buildLogDir, 'current.log');
    const userDataPointer = path.join(userDataDir, 'logs', 'current.log');
    expect(await fs.readlink(localPointer)).toBe(path.basename(activePath));

    const localReal = await fs.realpath(localPointer);
    const userDataReal = await fs.realpath(userDataPointer);
    const activeReal = await fs.realpath(activePath);
    expect(localReal).toBe(activeReal);
    expect(userDataReal).toBe(activeReal);

    const opened: string[] = [];
    await collectLogs(
      {
        logDir: buildLogDir,
        listDir: (dir) => fs.readdir(dir),
        openFile: async (filePath) => {
          opened.push(path.basename(filePath));
          const fh = await fs.open(filePath, 'r');
          const stat = await fh.stat();
          return {
            size: async () => stat.size,
            read: async (offset, length) => {
              const buf = Buffer.allocUnsafe(Math.max(0, Math.min(length, stat.size - offset)));
              const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
              return buf.subarray(0, bytesRead);
            },
            close: () => fh.close(),
          };
        },
        now: () => Date.now(),
        homeDir: os.homedir(),
        yieldToEventLoop: async () => undefined,
        joinPath: (...parts) => path.join(...parts),
      },
      { reason: 'manual', anchors: [] },
    );
    expect(opened).not.toContain('current.log');
    expect(opened).toContain(path.basename(activePath));
  });
});
