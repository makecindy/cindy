import { createIpcError } from '../../shared/ipc-errors.js';
import { MODEL_DOCUMENT_LIMIT, type ModelPageConnection } from '../../shared/officialModelPaging.js';

const retired = () => createIpcError('CONNECTION_CANCELLED', 'The model picker is no longer active');

export function createModelPageConnection(postControl: (stream: ModelPageConnection, id: string, sequence: number,
  open: boolean) => Promise<void>, reconnect: (stream: ModelPageConnection) => void) {
  const streams = new WeakMap<ModelPageConnection, { next: number; tail: Promise<void>;
    documents: Map<string, { ready: Promise<void>; sequence: number; page?: AbortController }> }>();
  return (stream: ModelPageConnection, id: string, lifetime: AbortSignal, cancel: boolean) => {
    stream.signal.throwIfAborted();
    lifetime.throwIfAborted();
    let state = streams.get(stream);
    if (!state) {
      state = { next: 0, tail: Promise.resolve(), documents: new Map() };
      streams.set(stream, state);
    }
    const connection = state;
    const control = (open: boolean) => {
      const sequence = ++connection.next;
      return connection.tail = connection.tail.then(() => postControl(stream, id, sequence, open).catch(error => {
        if (!stream.signal.aborted && error?.code !== 'UNSUPPORTED_CAPABILITY') reconnect(stream);
        throw error;
      }));
    };
    let document = connection.documents.get(id);
    if (!document) {
      if (cancel) return;
      if (connection.documents.size >= MODEL_DOCUMENT_LIMIT) throw createIpcError('PRECONDITION_FAILED', 'Too many active model pickers');
      document = { ready: control(true), sequence: 0 };
      connection.documents.set(id, document);
      const dispose = () => {
        stream.signal.removeEventListener('abort', dispose);
        lifetime.removeEventListener('abort', dispose);
        connection.documents.delete(id);
        if (!stream.signal.aborted) void control(false).catch(() => {});
      };
      stream.signal.addEventListener('abort', dispose, { once: true });
      lifetime.addEventListener('abort', dispose, { once: true });
    }
    const sequence = ++document.sequence;
    document.page?.abort(retired());
    document.page = cancel ? undefined : new AbortController();
    const causes = [stream.signal, lifetime];
    if (document.page) causes.push(document.page.signal);
    return { sequence, connection: stream.id, ready: document.ready, signal: AbortSignal.any(causes) };
  };
}
