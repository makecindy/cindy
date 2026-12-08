import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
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

function resolveExtraAuxiliaryFiles(): ExtraAuxiliaryFile[] {
  const brand = CURRENT_CINDY_REGION === 'cn' ? 'Cindy' : 'CindyGlobal';
  let daemonRoot: string;
  if (process.platform === 'darwin') {
    daemonRoot = path.join(os.homedir(), 'Library', 'Application Support', brand, 'remote-daemon');
  } else if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    daemonRoot = path.join(base, brand, 'remote-daemon');
  } else {
    const xdg = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
    daemonRoot = path.join(xdg, brand.toLowerCase(), 'remote-daemon');
  }
  return [
    {
      path: path.join(daemonRoot, 'logs', 'remote-daemon-errors.log'),
      scope: 'remote-daemon/diag-error',
    },
  ];
}

function resolveExtraMainLogDirs(logDir: string): ExtraMainLogDir[] {
  const dirs: ExtraMainLogDir[] = [];
  const seen = new Set<string>([path.resolve(logDir)]);
  const push = (prefix: string, candidate: string | null | undefined) => {
    if (!candidate || !path.isAbsolute(candidate)) return;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push({ prefix, dir: resolved });
  };

  const explicitHostDataDir = process.env.CINDY_HOST_DATA_DIR?.trim();
  if (explicitHostDataDir && path.isAbsolute(explicitHostDataDir)) {
    push('host', path.join(explicitHostDataDir, 'logs'));
  } else {
    const appDataDir =
      process.env.CINDY_HOST_APP_DATA_DIR?.trim() ||
      process.env.APPDATA ||
      (process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : process.platform === 'win32'
          ? path.join(os.homedir(), 'AppData', 'Roaming')
          : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')));
    const hostRegion = CURRENT_CINDY_REGION === 'cn' ? 'cn' : 'global';
    push('host', path.join(appDataDir, 'CindyHost', hostRegion, 'logs'));
  }

  return dirs;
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
