import fs from 'node:fs';
import path from 'node:path';

import { isValidPluginStoragePart } from '../../shared/pluginIdentity.js';

export const GHOST_KV_MAX_BYTES = 64 * 1024;

interface GhostKvLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GhostKvStore {
  read(instanceKey: string): Record<string, unknown>;
  readStrict(instanceKey: string): Record<string, unknown>;
  write(instanceKey: string, value: Record<string, unknown>): void;
  remove(instanceKey: string): void;
}

export function removeGhostKvBestEffort(
  store: Pick<GhostKvStore, 'remove'>,
  instanceKey: string,
  log: GhostKvLogger,
): void {
  try {
    store.remove(instanceKey);
  } catch (error) {
    log.warn('ghost KV 清理失败', {
      instanceKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export class GhostKvError extends Error {
  constructor(
    readonly code: 'INVALID_VALUE' | 'TOO_LARGE' | 'INVALID_GHOST_ID',
    message: string,
  ) {
    super(message);
    this.name = 'GhostKvError';
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function serializeGhostKvValue(value: unknown): string {
  if (!isPlainObject(value)) {
    throw new GhostKvError('INVALID_VALUE', 'KV 值必须是 JSON object');
  }
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new GhostKvError('INVALID_VALUE', 'KV 值必须可 JSON 序列化');
  }
  if (typeof text !== 'string') {
    throw new GhostKvError('INVALID_VALUE', 'KV 值必须可 JSON 序列化');
  }
  if (Buffer.byteLength(text, 'utf8') > GHOST_KV_MAX_BYTES) {
    throw new GhostKvError('TOO_LARGE', `KV 序列化后超过 ${GHOST_KV_MAX_BYTES} 字节上限`);
  }
  return text;
}

export function isValidGhostKvValue(v: unknown): v is Record<string, unknown> {
  try {
    serializeGhostKvValue(v);
    return true;
  } catch {
    return false;
  }
}

export function createGhostKvStore(options: {
  getRootDir: () => string;
  log?: GhostKvLogger;
  validate?(instanceKey: string, value: Record<string, unknown>): boolean;
  onWrite?(instanceKey: string): void;
}): GhostKvStore {
  const { getRootDir, log } = options;

  const fileFor = (instanceKey: string): string => {
    if (!isValidPluginStoragePart(instanceKey)) {
      throw new GhostKvError('INVALID_GHOST_ID', `非法 ghostId: ${String(instanceKey)}`);
    }
    return path.join(getRootDir(), `${instanceKey}.json`);
  };

  return {
    read(instanceKey) {
      let file: string;
      try {
        file = fileFor(instanceKey);
      } catch {
        return {};
      }
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        return {};
      }
      try {
        const parsed: unknown = JSON.parse(text);
        return isPlainObject(parsed) ? parsed : {};
      } catch {
        log?.warn('ghost KV 文件损坏,按空对象处理', { instanceKey });
        return {};
      }
    },

    readStrict(instanceKey) {
      const file = fileFor(instanceKey);
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw err;
      }
      const parsed: unknown = JSON.parse(text);
      return isPlainObject(parsed) ? parsed : {};
    },

    write(instanceKey, value) {
      const file = fileFor(instanceKey);
      const text = serializeGhostKvValue(value);
      if (options.validate && !options.validate(instanceKey, value)) throw new GhostKvError('INVALID_VALUE', 'Invalid registered setting');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
      options.onWrite?.(instanceKey);
    },

    remove(instanceKey) {
      let file: string;
      try {
        file = fileFor(instanceKey);
      } catch {
        return;
      }
      fs.rmSync(file, { force: true });
    },
  };
}
