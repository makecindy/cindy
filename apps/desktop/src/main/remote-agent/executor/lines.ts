import type { Readable } from 'node:stream';

export function onLines(stream: Readable, onLine: (line: string) => boolean | void): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = '';
    let settled = false;
    const emit = (line: string): boolean => onLine(line.endsWith('\r') ? line.slice(0, -1) : line) !== false;
    const cleanup = (): void => {
      stream.off('data', handleData);
      stream.off('end', handleEnd);
      stream.off('error', handleError);
      stream.off('close', handleClose);
    };
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const stop = (): void => {
      settle();
      stream.destroy();
    };
    function handleData(chunk: string): void {
      let start = 0;
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        const line = pending + chunk.slice(start, end);
        pending = '';
        start = end + 1;
        if (!emit(line)) {
          stop();
          return;
        }
      }
      pending += chunk.slice(start);
    }
    function handleEnd(): void {
      if (pending) emit(pending);
      settle();
    }
    function handleError(error: Error): void {
      settle(error);
    }
    function handleClose(): void {
      settle(Object.assign(new Error('Stream closed before end'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
    }
    stream.setEncoding('utf8');
    stream.on('data', handleData);
    stream.on('end', handleEnd);
    stream.on('error', handleError);
    stream.on('close', handleClose);
  });
}
