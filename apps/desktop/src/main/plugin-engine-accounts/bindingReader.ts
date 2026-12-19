import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';

const MAX_CACHED_BINDINGS = 128;
const WARNING_INTERVAL_MS = 60_000;

const BINDING_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { bytes, engineKey, key, maxBindings, maxProviders } = workerData;
try {
  const file = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
  const bindings = file?.bindings;
  if (!bindings || !Object.hasOwn(bindings, key)) {
    parentPort.postMessage(null);
  } else {
    const keys = Object.keys(bindings);
    const value = keys.indexOf(key) >= Math.max(0, keys.length - maxBindings) ? bindings[key] : null;
    const providers = file?.engines?.[engineKey];
    const suffixes = Array.isArray(providers?.accounts) ? Object.entries(providers.providers ?? {})
      .filter(([suffix, item]) => /^[a-z0-9]{8}$/.test(suffix) && item && typeof item === 'object')
      .slice(0, maxProviders)
      .map(([suffix]) => suffix) : [];
    parentPort.postMessage(value && typeof value.accountId === 'string' && value.accountId.length <= 64 ? {
      accountId: value.accountId, suffixes,
      ...(typeof value.via === 'string' && value.via.length <= 300 ? { via: value.via } : {}),
    } : null);
  }
} catch {
  parentPort.postMessage({ invalid: true });
}
`;

type BindingRecord = { accountId: string; via?: string; suffixes: string[] } | null;

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

function projectBinding(bytes: Buffer, engineKey: string, key: string, maxBindings: number, maxProviders: number): Promise<BindingRecord> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(BINDING_WORKER, {
      eval: true,
      workerData: { bytes, engineKey, key, maxBindings, maxProviders },
      transferList: bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [],
    });
    worker.once('message', (result: BindingRecord | { invalid: true }) => {
      if (result && 'invalid' in result) reject(new Error('Invalid binding file'));
      else resolve(result);
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Binding reader exited without a result')));
  });
}

export function createPluginEngineBindingReader(
  maxBytes: number,
  maxBindings: number,
  maxProviders: number,
  reportFailure: (reason: 'file' | 'projection') => void,
) {
  const lastWarning: Partial<Record<'file' | 'projection', number>> = {};
  const warn = (reason: 'file' | 'projection') => {
    const now = Date.now();
    if (now - (lastWarning[reason] ?? -Infinity) < WARNING_INTERVAL_MS) return;
    lastWarning[reason] = now;
    reportFailure(reason);
  };
  let projectionQueue: Promise<unknown> = Promise.resolve();
  let cache: {
    scope: string;
    file: string;
    identity: string;
    bindings: Map<string, Promise<BindingRecord>>;
  } | undefined;

  return async (file: string, scope: string, key: string, isCurrent: () => boolean): Promise<BindingRecord> => {
    try {
      const stat = await lstat(file, { bigint: true });
      if (!isCurrent() || !stat.isFile() || stat.size > BigInt(maxBytes)) return null;
      const version = identity(stat);
      if (cache?.scope !== scope || cache.file !== file || cache.identity !== version) {
        cache = { scope, file, identity: version, bindings: new Map() };
      }
      const currentCache = cache;
      const { bindings } = currentCache;
      let pending = bindings.get(key);
      if (!pending) {
        pending = projectionQueue.then(async () => {
          if (cache !== currentCache || !isCurrent()) {
            bindings.delete(key);
            return null;
          }
          const entry = await readBoundedFileNoFollowWithStat(file, maxBytes, { nonBlocking: true });
          if (!isCurrent() || !entry || identity(entry.stat) !== version) {
            bindings.delete(key);
            return null;
          }
          try {
            return await projectBinding(entry.bytes, key.slice(0, key.indexOf('|')), key, maxBindings, maxProviders);
          } catch {
            bindings.delete(key);
            if (isCurrent()) warn('projection');
            return null;
          }
        }).catch(error => {
          bindings.delete(key);
          throw error;
        });
        projectionQueue = pending.catch(() => undefined);
        bindings.set(key, pending);
        if (bindings.size > MAX_CACHED_BINDINGS) bindings.delete(bindings.keys().next().value!);
      }
      const result = await pending;
      if (!isCurrent()) return null;
      const current = await lstat(file, { bigint: true });
      return isCurrent() && identity(current) === version ? result : null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (isCurrent() && code !== 'ENOENT' && code !== 'FILE_CONTENT_CHANGED') warn('file');
      return null;
    }
  };
}
