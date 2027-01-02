export const STORAGE_CONNECTIONS_PER_HOST = 6;
export const DOWNLOAD_STALL_TIMEOUT_MS = 15_000;
export const DOWNLOAD_STALLED = 'OSS_DOWNLOAD_STALLED';

export function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number, code: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms);
  });
  return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
}

export function trackStreamEnd(
  src: ReadableStream<Uint8Array>,
  onEnd: (error?: unknown) => void,
  stallMs?: number,
): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  let ended = false;
  const fire = (error?: unknown): void => {
    if (!ended) {
      ended = true;
      onEnd(error);
    }
  };
  void reader.closed.then(() => fire(), fire);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await (stallMs === undefined
          ? reader.read()
          : readWithin(reader, stallMs, DOWNLOAD_STALLED));
        if (done) {
          controller.close();
          fire();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        fire(err);
      }
    },
    cancel(reason) {
      fire();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

export function createConnectionLine(connectionsPerHost = Infinity) {
  const lines = new Map<string, Array<() => void>>();
  return (host: string, onConnected: () => void) => {
    const line = lines.get(host) ?? [];
    lines.set(host, line);
    const place = () => onConnected();
    line.push(place);
    return {
      waiting: line.length > connectionsPerHost,
      leave() {
        const index = line.indexOf(place);
        if (index < 0) return;
        line.splice(index, 1);
        if (index < connectionsPerHost) line[connectionsPerHost - 1]?.();
        if (!line.length) lines.delete(host);
      },
    };
  };
}
