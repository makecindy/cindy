import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';

type Read = {
  id: string;
  current(): boolean;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
type ReadQueue = Map<string, Read[]>;
const MAX_TASKS_PER_READ = 8;
const queues = new Map<string, ReadQueue>();
const refreshes = new Map<string, { listeners: Set<() => void>; timer: ReturnType<typeof setInterval> }>();

function permitsSingleRead(error: unknown): boolean {
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const message = typeof record.message === 'string' ? record.message : String(error);
  const code = typeof record.code === 'string' && record.code !== 'IPC_ERROR'
    ? record.code : /^\[([^\]]+)\]/.exec(message)?.[1];
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || (code === 'PRECONDITION_FAILED' && message.replace(/^\[[^\]]+\]\s*/, '') === 'REMOTE_SESSION_BATCH_TOO_LARGE');
}

function isTask(value: unknown): value is { id: string; title: string } {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as { id?: unknown }).id === 'string'
    && typeof (value as { title?: unknown }).title === 'string';
}

function takeChunk(queue: ReadQueue): Read[] {
  const chunk: Read[] = [];
  let tasks = 0;
  for (const [id, reads] of queue) {
    if (tasks === MAX_TASKS_PER_READ) break;
    queue.delete(id);
    const wanted = reads.filter((read) => {
      const current = read.current();
      if (!current) read.resolve(null);
      return current;
    });
    if (wanted.length === 0) continue;
    chunk.push(...wanted);
    tasks += 1;
  }
  return chunk;
}

async function readChunk(reads: Read[], deviceId: string, invoke: RemoteInvoke): Promise<void> {
  const ids = [...new Set(reads.map((read) => read.id))];
  try {
    let value: unknown;
    try {
      value = await invoke(deviceId, 'local-db:sessions:get-many', [ids]);
    } catch (error) {
      if (!permitsSingleRead(error)) throw error;
      for (const id of ids) {
        const consumers = reads.filter((read) => read.id === id);
        if (!consumers.some((read) => read.current())) {
          consumers.forEach((read) => read.resolve(null));
          continue;
        }
        try {
          const row = await invoke(deviceId, 'local-db:sessions:get', [id]);
          if (row !== null && (!isTask(row) || row.id !== id)) throw new Error('Invalid task reply');
          consumers.forEach((read) => read.resolve(row));
        } catch (error) {
          consumers.forEach((read) => read.reject(error));
        }
      }
      return;
    }
    if (!Array.isArray(value) || value.some((row) => !isTask(row) || !ids.includes(row.id))
      || new Set(value.map((row) => row.id)).size !== value.length) throw new Error('Invalid task batch reply');
    const rows = new Map(value.map((row) => [row.id, row]));
    reads.forEach((read) => read.resolve(rows.get(read.id) ?? null));
  } catch (error) {
    reads.forEach((read) => read.reject(error));
  }
}

export function readCompanionTask(
  scope: string, deviceId: string, id: string, invoke: RemoteInvoke, current: () => boolean,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let queue = queues.get(scope);
    if (!queue) {
      queue = new Map();
      queues.set(scope, queue);
      const captured = queue;
      void Promise.resolve().then(async () => {
        try {
          while (captured.size) {
            const reads = takeChunk(captured);
            if (reads.length) await readChunk(reads, deviceId, invoke);
          }
        } finally {
          if (queues.get(scope) === captured) queues.delete(scope);
        }
      });
    }
    const read = { id, current, resolve, reject };
    const waiting = queue.get(id);
    if (waiting) waiting.push(read);
    else queue.set(id, [read]);
  });
}

export function subscribeCompanionTaskRefresh(scope: string, intervalMs: number, load: () => void): () => void {
  const key = JSON.stringify([scope, intervalMs]);
  let entry = refreshes.get(key);
  if (!entry) {
    const listeners = new Set<() => void>();
    entry = { listeners, timer: setInterval(() => listeners.forEach((listener) => listener()), intervalMs) };
    refreshes.set(key, entry);
  }
  const captured = entry;
  captured.listeners.add(load);
  return () => {
    captured.listeners.delete(load);
    if (captured.listeners.size === 0) {
      clearInterval(captured.timer);
      refreshes.delete(key);
    }
  };
}
