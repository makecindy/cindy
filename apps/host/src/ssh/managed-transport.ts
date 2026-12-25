import type { RemoteHost } from '@cindy/maker-remote-ssh';

export function managedSshTransport(
  host: RemoteHost, check: () => void, signal?: AbortSignal, beforeDispatch = check,
):
  Pick<RemoteHost, 'id' | 'exec' | 'execStream'> {
  return {
    id: host.id,
    async exec(command, options) {
      check();
      const result = await host.exec(command, { ...options, signal, beforeDispatch, beforeInput: check });
      check();
      return result;
    },
    async execStream(command, options) {
      check();
      const stream = await host.execStream(command, { ...options, signal, beforeDispatch: check });
      const abort = () => stream.kill();
      try { signal?.throwIfAborted(); check(); } catch (error) { abort(); throw error; }
      signal?.addEventListener('abort', abort, { once: true });
      stream.onClose(() => signal?.removeEventListener('abort', abort));
      return {
        ...stream,
        write(data) { check(); return stream.write(data); },
        end(data) { check(); stream.end(data); },
      };
    },
  };
}
