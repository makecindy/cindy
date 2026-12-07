import path from 'node:path';
import { findHostIpcEntry, matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../shared/ipc-errors.js';
import type { HostIpcProxy } from './host-ipc-proxy.js';

type Document = { id: string; signal: AbortSignal };
type Stream = { id: string; owner: HostIpcOwnerStamp; signal: AbortSignal };
const watch = findHostIpcEntry('git-context:watch')!;
const unwatch = findHostIpcEntry('git-context:unwatch')!;

export function createHostGitWatchClient(proxy: HostIpcProxy, readOwner: () => HostIpcOwnerStamp) {
  type Intent = {
    owner: HostIpcOwnerStamp;
    document: Document;
    directory: string;
    refs: number;
    pending: Promise<unknown>;
  };
  const documents = new Map<string, Map<string, Intent>>();
  let stream: Stream | undefined;

  function send(intent: Intent, enabled: boolean) {
    const target = stream;
    if (!target || !matchesHostIpcOwnerStamp(intent.owner, target.owner)) return Promise.resolve();
    const wait = intent.pending.catch(() => {}).then(() => {
      if (stream !== target || target.signal.aborted || !matchesHostIpcOwnerStamp(intent.owner, readOwner())) return;
      return proxy.invoke(enabled ? watch : unwatch, [intent.directory, target.id], {
        id: intent.document.id, signal: target.signal,
      }).catch(error => {
        if (stream === target && !target.signal.aborted) throw error;
      });
    });
    intent.pending = wait;
    return wait;
  }
  return {
    update(next: Stream | undefined) {
      if (next === stream) return;
      stream = next;
      if (!next) return;
      for (const intents of documents.values()) for (const [key, intent] of intents) {
        if (!matchesHostIpcOwnerStamp(intent.owner, next.owner)) intents.delete(key);
        else if (intent.refs > 0 && !intent.document.signal.aborted) void send(intent, true).catch(() => {});
      }
    },
    async change(document: Document, directory: unknown, enabled: boolean) {
      if (typeof directory !== 'string' || directory.length > 32768 || directory.includes('\0') || !path.isAbsolute(directory))
        throw createIpcError('INVALID_PARAMS', 'Invalid workdir');
      document.signal.throwIfAborted();
      const owner = readOwner();
      if (!owner.dataOwnerId) throw createIpcError('PRECONDITION_FAILED', 'No active project owner');
      const key = path.resolve(directory);
      let intents = documents.get(document.id);
      if (!intents) {
        if (!enabled) return;
        intents = new Map();
        const observed = intents;
        documents.set(document.id, observed);
        document.signal.addEventListener('abort', () => {
          documents.delete(document.id);
          for (const intent of observed.values()) {
            intent.refs = 0;
            void send(intent, false).catch(() => {});
          }
        }, { once: true });
      }
      let intent = intents.get(key);
      if (intent && !matchesHostIpcOwnerStamp(intent.owner, owner)) {
        intents.delete(key);
        intent = undefined;
      }
      if (!intent) {
        if (!enabled) return;
        if (intents.size >= 64) throw createIpcError('PRECONDITION_FAILED', 'Too many Git watches');
        intent = { owner, document, directory: key, refs: 0, pending: Promise.resolve() };
        intents.set(key, intent);
      }
      if (enabled) {
        if (++intent.refs === 1) {
          try { await send(intent, true); }
          catch (error) {
            if (intents.get(key) === intent && intent.refs === 1) intents.delete(key);
            throw error;
          }
        }
      } else if (intent.refs > 0 && --intent.refs === 0) {
        try { await send(intent, false); }
        finally { if (intent.refs === 0 && intents.get(key) === intent) intents.delete(key); }
      }
    },
  };
}
