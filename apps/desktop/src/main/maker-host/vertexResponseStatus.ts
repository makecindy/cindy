import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';

const active = new AsyncLocalStorage<symbol>();
const create = channel('undici:request:create');
const headers = channel('undici:request:headers');

export function observeVertexStatus(base: string, signal: AbortSignal) {
  const id = Symbol();
  const target = URL.parse(base);
  let request: object | undefined;
  let status: number | undefined;
  let ambiguous = false;
  const start = (message: unknown) => {
    if (active.getStore() !== id || !target || !message || typeof message !== 'object' || !('request' in message)) return;
    const candidate = message.request;
    if (!candidate || typeof candidate !== 'object' || !('origin' in candidate) || candidate.origin !== target.origin
      || !('method' in candidate) || candidate.method !== 'POST' || !('path' in candidate)
      || typeof candidate.path !== 'string') return;
    const pathname = candidate.path.split('?', 1)[0];
    if (!pathname.startsWith(target.pathname.replace(/\/$/, '') + '/') || !pathname.endsWith(':streamGenerateContent')) return;
    if (request) ambiguous = true;
    request = candidate;
  };
  const receive = (message: unknown) => {
    if (!request || !message || typeof message !== 'object' || !('request' in message)
      || message.request !== request || !('response' in message)) return;
    const response = message.response;
    if (response && typeof response === 'object' && 'statusCode' in response && typeof response.statusCode === 'number') {
      if (status !== undefined) ambiguous = true;
      status = response.statusCode;
    }
  };
  const close = () => {
    create.unsubscribe(start);
    headers.unsubscribe(receive);
    signal.removeEventListener('abort', close);
    request = undefined;
  };
  signal.throwIfAborted();
  create.subscribe(start);
  headers.subscribe(receive);
  signal.addEventListener('abort', close, { once: true });
  return { run: <T>(send: () => T) => active.run(id, send), close, status: () => ambiguous ? undefined : status };
}
