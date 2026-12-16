import fs from 'node:fs/promises';
import path from 'node:path';

import type { WindowsMuteFailure } from './windowsMute.js';

export function createWindowsMuteLog(logsDir: string): WindowsMuteFailure {
  const file = path.join(logsDir, 'host-mute.log');
  const previous = new Map<string, number>();
  let pending = Promise.resolve();

  return (stage, code) => {
    const key = stage + ':' + code;
    const now = Date.now();
    const last = previous.get(key);
    if (last !== undefined && now >= last && now - last < 60_000) return;
    previous.set(key, now);
    const line = JSON.stringify({ level: 'warn', operation: 'hostMute', stage, code }) + '\n';
    pending = pending.then(async () => {
      const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (info && (!info.isFile() || info.nlink !== 1)) return;
      const rotate = info && info.size >= 64 * 1024;
      if (rotate) await fs.rename(file, file + '.1');
      await fs.appendFile(file, line, { mode: 0o600, flag: !info || rotate ? 'ax' : 'a' });
    }).catch(() => undefined);
  };
}
