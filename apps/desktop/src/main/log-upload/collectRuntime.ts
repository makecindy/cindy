import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildRemoteDaemonPaths,
  resolveRemoteDaemonRoot,
} from '../../../../remote-daemon/src/paths.js';
import { getLogDir } from '../logger';
import {
  collectLogs,
  type CollectDeps,
  type CollectRequest,
  type ExtraAuxiliaryFile,
  type ExtraMainLogDir,
} from './collect';
import type { RandomAccessFile } from './mainLogReader';
import type { CollectResult } from './types';

let boundHostLogDir: string | null = null;

export function registerBoundHostLogDir(dir: string | null): void {
  const trimmed = dir?.trim();
  boundHostLogDir = trimmed ? path.resolve(trimmed) : null;
}

function resolveExtraAuxiliaryFiles(): ExtraAuxiliaryFile[] {
  const daemonRoot = resolveRemoteDaemonRoot({
    overrideRoot: process.env.CINDY_REMOTE_DAEMON_ROOT,
  });
  const daemonPaths = buildRemoteDaemonPaths(daemonRoot);
  return [
    {
      path: path.join(daemonPaths.logsDir, 'remote-daemon-errors.log'),
      scope: 'remote-daemon/diag-error',
      format: 'diag-error',
    },
  ];
}

function resolveExtraMainLogDirs(logDir: string): ExtraMainLogDir[] {
  if (!boundHostLogDir) return [];
  const resolvedDesktopLogDir = path.resolve(logDir);
  if (boundHostLogDir === resolvedDesktopLogDir) return [];
  return [{ prefix: 'host', dir: boundHostLogDir }];
}

async function openReadOnly(
  filePath: string,
): Promise<(RandomAccessFile & { close(): Promise<void> }) | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, 'r');
  } catch {
    return null;
  }
  return {
    async size() {
      const stat = await handle.stat();
      return stat.size;
    },
    async read(offset: number, length: number) {
      if (length <= 0) return Buffer.alloc(0);
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return buffer.subarray(0, read);
    },
    async close() {
      await handle.close();
    },
  };
}

function collectDeps(): CollectDeps {
  const logDir = getLogDir();
  if (!logDir || !path.isAbsolute(logDir)) throw new Error('log directory unavailable');
  return {
    logDir,
    extraMainLogDirs: resolveExtraMainLogDirs(logDir),
    extraAuxiliaryFiles: resolveExtraAuxiliaryFiles(),
    listDir: (dir) => fs.promises.readdir(dir),
    openFile: openReadOnly,
    now: () => Date.now(),
    homeDir: os.homedir(),
    yieldToEventLoop: () => new Promise<void>((resolve) => setImmediate(resolve)),
    joinPath: (...parts) => path.join(...parts),
  };
}

export function collectLogsFromDisk(request: CollectRequest): Promise<CollectResult> {
  return collectLogs(collectDeps(), request);
}
