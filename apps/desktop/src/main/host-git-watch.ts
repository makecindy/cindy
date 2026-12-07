import path from 'node:path';
import { findHostIpcEntry, matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../shared/ipc-errors.js';
import type { HostIpcProxy } from './host-ipc-proxy.js';

type Document = { id: string; signal: AbortSignal };
type Stream = { id: string; owner: HostIpcOwnerStamp; signal: AbortSignal };
const watch = findHostIpcEntry('git-context:watch')!;
const unwatch = findHostIpcEntry('git-context:unwatch')!;

export function createHostGitWatchClient(
  proxy: Pick<HostIpcProxy, 'invoke'>,
  readOwner: () => HostIpcOwnerStamp,
  reconnect: () => void,
) {
  type Intent = {
    owner: HostIpcOwnerStamp;
    document: Document;
    directory: string;
    refs: number;
    pending: Promise<unknown>;
    attach?: Promise<unknown>;
    cleanup?: Promise<unknown>;
    forget(): void;
  };
  const documents = new Map<string, Map<string, Intent>>();
  let stream: Stream | undefined;

  function send(intent: Intent, enabled: boolean) {
    const target = stream;
    if (!target || !matchesHostIpcOwnerStamp(intent.owner, target.owner)) return Promise.resolve();
    const isCurrent = () => stream === target && !target.signal.aborted && matchesHostIpcOwnerStamp(intent.owner, readOwner());
    const invoke = () => proxy.invoke(enabled ? watch : unwatch, [intent.directory, target.id], {
      id: intent.document.id, signal: target.signal,
    });
    const wait = intent.pending.catch(() => {}).then(async () => {
      if (!isCurrent()) return;
      try { await invoke(); }
      catch (error) {
        if (!isCurrent()) return;
        if (enabled) throw error;
        try { await invoke(); }
        catch {
          if (!isCurrent()) return;
          stream = undefined;
          reconnect();
          throw error;
        }
      }
    });
    intent.pending = wait;
    return wait;
  }

  function cleanup(intent: Intent) {
    intent.attach = undefined;
    if (intent.cleanup) return intent.cleanup;
    const flight = send(intent, false).finally(() => {
      if (intent.cleanup === flight) intent.cleanup = undefined;
      intent.forget();
    });
    return intent.cleanup = flight;
  }

  function attach(intent: Intent, retainedRefs: number) {
    intent.cleanup = undefined;
    const flight = send(intent, true).catch(error => {
      if (intent.attach === flight) {
        intent.attach = undefined;
        intent.refs = Math.min(intent.refs, retainedRefs);
        if (intent.refs === 0) void cleanup(intent).catch(() => {});
      }
      throw error;
    });
    return intent.attach = flight;
  }

  return {
    update(next: Stream | undefined) {
      if (next === stream) return;
      stream = next;
      if (!next) return;
      for (const intents of documents.values()) for (const [key, intent] of intents) {
        if (!matchesHostIpcOwnerStamp(intent.owner, next.owner)) intents.delete(key);
        else if (intent.refs > 0 && !intent.document.signal.aborted) void attach(intent, intent.refs).catch(() => {});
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
            void cleanup(intent).catch(() => {});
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
        const entries = intents;
        const newIntent: Intent = { owner, document, directory: key, refs: 0, pending: Promise.resolve(),
          forget() {
            if (newIntent.refs === 0 && !newIntent.cleanup && entries.get(key) === newIntent) entries.delete(key);
          },
        };
        entries.set(key, newIntent);
        intent = newIntent;
      }
      if (enabled) {
        intent.refs++;
        await (intent.attach ?? attach(intent, intent.refs - 1));
      } else if (intent.refs > 0 && --intent.refs === 0) {
        await cleanup(intent);
      }
    },
  };
}
