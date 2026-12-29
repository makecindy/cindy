import { PassThrough, Readable } from 'node:stream';
import type { ExecStreamHandle } from '@cindy/maker-remote-ssh';

export interface SshTarStream {
  stream: Readable;
  done: Promise<number | null | undefined>;
  stderr(): string;
  kill(): void;
}

type TarHandle = Pick<ExecStreamHandle,
  'onStdoutBytes' | 'onStderr' | 'onError' | 'onClose' | 'pause' | 'resume' | 'kill'
>;

export function sshTarStream(handle: TarHandle): SshTarStream {
  const stream = new PassThrough();
  let stderr = '';
  const done = Promise.withResolvers<number | null>();
  const unsubscribe: Array<() => void> = [];
  const resume = () => handle.resume?.();
  const finish = (code: number | null) => {
    stream.off('drain', resume);
    for (const remove of unsubscribe.splice(0)) remove();
    done.resolve(code);
  };
  stream.on('drain', resume);
  stream.once('error', () => finish(null));
  unsubscribe.push(
    handle.onError((error) => stream.destroy(error)),
    handle.onClose(({ code }) => {
      stream.end();
      finish(code ?? null);
    }),
    handle.onStdoutBytes((chunk) => {
      if (!stream.destroyed && !stream.write(chunk)) handle.pause?.();
    }),
    handle.onStderr((text) => {
      stderr = (stderr + text).slice(-2000);
    }),
  );
  return {
    stream,
    done: done.promise,
    stderr: () => stderr,
    kill: () => {
      finish(null);
      handle.kill();
    },
  };
}

export async function downloadSshDirectory(
  open: () => Promise<SshTarStream>,
  extract: (input: Readable) => Promise<number>,
  progress: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<number> {
  const cancelled = () => new Error('DOWNLOAD_CANCELLED');
  if (signal?.aborted) throw cancelled();
  let active: SshTarStream | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    const tar = active;
    active = undefined;
    tar?.kill();
    tar?.stream.destroy();
  };
  const cancellation = Promise.withResolvers<never>();
  const abort = () => {
    cancellation.reject(cancelled());
    stop();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const opening = open().then((tar) => {
      active = tar;
      if (signal?.aborted) stop();
      return tar;
    });
    const tar = await Promise.race([opening, cancellation.promise]);
    if (signal?.aborted) throw cancelled();
    let received = 0;
    let failure: unknown = tar.stream.errored;
    let streamEnded = false;
    const recordFailure = (error: Error) => { failure = error; };
    tar.stream.once('error', recordFailure);
    async function* chunks() {
      try {
        for await (const chunk of tar.stream) {
          if (signal?.aborted) break;
          received += chunk.length;
          progress(received);
          yield chunk;
        }
      } catch (error) {
        if (!stopped && !failure) failure = error;
      } finally {
        streamEnded = true;
      }
    }
    const input = Readable.from(chunks(), { objectMode: false });
    const destroyInput = input._destroy.bind(input);
    input._destroy = (error, callback) => {
      if (!streamEnded) stop();
      destroyInput(error, callback);
    };
    let skipped: number;
    try {
      skipped = await extract(input);
    } catch (error) {
      throw failure ?? error;
    } finally {
      tar.stream.off('error', recordFailure);
      input.destroy();
    }
    if (failure) throw failure;
    const code = await Promise.race([tar.done, cancellation.promise]);
    if (signal?.aborted) throw cancelled();
    if (code === 0) return skipped;
    if (code == null || !received) throw new Error(`remote tar failed (${code}): ${tar.stderr()}`);
    return skipped + 1;
  } catch (error) {
    stop();
    throw signal?.aborted ? cancelled() : error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
