import { createIpcError } from '../../shared/ipc-errors.js';
import { MODEL_DOCUMENT_LIMIT, type ModelPageConnection } from '../../shared/officialModelPaging.js';

const retired = () => createIpcError('CONNECTION_CANCELLED', 'The model picker is no longer active');
interface Document { ready: PromiseWithResolvers<void>; sequence: number; page?: AbortController }

export function createModelPageConnection(postControl: (stream: ModelPageConnection, documents: string[], sequence: number,
  signal: AbortSignal) => Promise<void>, reconnect: (stream: ModelPageConnection) => void) {
  function connection(stream: ModelPageConnection) {
    const documents = new Map<string, Document>();
    let revision = 0, scheduled = false;
    let published = '';
    let flight: AbortController | undefined;
    function changed() {
      if (scheduled || stream.signal.aborted) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const ids = [...documents.keys()];
        const identity = ids.join(',');
        if (stream.signal.aborted || published === identity) return;
        published = identity;
        flight?.abort();
        flight = new AbortController();
        const signal = AbortSignal.any([stream.signal, flight.signal]);
        void postControl(stream, ids, ++revision, signal).then(() => {
          if (!signal.aborted) for (const id of ids) documents.get(id)?.ready.resolve();
        }, error => {
          if (signal.aborted) return;
          for (const doc of documents.values()) doc.ready.reject(error);
          if (error?.code !== 'UNSUPPORTED_CAPABILITY') reconnect(stream);
        });
      });
    }
    return { documents, changed };
  }
  const streams = new WeakMap<ModelPageConnection, ReturnType<typeof connection>>();
  return (stream: ModelPageConnection, id: string, lifetime: AbortSignal, cancel: boolean) => {
    stream.signal.throwIfAborted();
    lifetime.throwIfAborted();
    let state = streams.get(stream);
    if (!state) streams.set(stream, state = connection(stream));
    const { documents, changed } = state;
    let document = documents.get(id);
    if (!document) {
      if (cancel) return;
      if (documents.size >= MODEL_DOCUMENT_LIMIT) throw createIpcError('PRECONDITION_FAILED', 'Too many active model pickers');
      const ready = Promise.withResolvers<void>();
      documents.set(id, document = { ready, sequence: 0 });
      const dispose = () => {
        stream.signal.removeEventListener('abort', dispose);
        lifetime.removeEventListener('abort', dispose);
        ready.reject(retired());
        documents.delete(id);
        changed();
      };
      stream.signal.addEventListener('abort', dispose, { once: true });
      lifetime.addEventListener('abort', dispose, { once: true });
      changed();
    }
    const sequence = ++document.sequence;
    document.page?.abort(retired());
    document.page = cancel ? undefined : new AbortController();
    const causes = [stream.signal, lifetime];
    if (document.page) causes.push(document.page.signal);
    return { sequence, connection: stream.id, ready: document.ready.promise, signal: AbortSignal.any(causes) };
  };
}
