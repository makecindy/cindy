import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';

type Read = {
  id: string;
  source: 'task' | 'topic-list';
  current(): boolean;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
interface ReadQueue {
  waiting: Map<string, Read[]>;
  reading: Set<string>;
  active: number;
}
const MAX_TASKS_PER_READ = 8;
const MAX_ACTIVE_READS = 2;
const queues = new Map<string, ReadQueue>();
const refreshes = new Map<string, { listeners: Set<() => void>; timer: ReturnType<typeof setInterval> }>();

function remoteFailure(error: unknown): { code: string | undefined; message: string } {
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const message = typeof record.message === 'string' ? record.message : String(error);
  const code = typeof record.code === 'string' && record.code !== 'IPC_ERROR'
    ? record.code : /^\[([^\]]+)\]/.exec(message)?.[1];
  return { code, message };
}

export function isMissingTask(error: unknown): boolean {
  return remoteFailure(error).code === 'NOT_FOUND';
}

function permitsSingleRead(error: unknown): boolean {
  const { code, message } = remoteFailure(error);
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || (code === 'PRECONDITION_FAILED' && message.replace(/^\[[^\]]+\]\s*/, '') === 'REMOTE_SESSION_BATCH_TOO_LARGE');
}

function isTask(value: unknown): value is { id: string; title: string } {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as { id?: unknown }).id === 'string'
    && typeof (value as { title?: unknown }).title === 'string';
}

function takeChunk({ waiting, reading }: ReadQueue): Read[] {
  const chunk: Read[] = [];
  let tasks = 0;
  for (const [id, reads] of waiting) {
    if (tasks === MAX_TASKS_PER_READ) break;
    if (reading.has(id)) continue;
    if (reading.size && reads.some((read) => read.source !== 'topic-list')) break;
    waiting.delete(id);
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

function pump(scope: string, queue: ReadQueue, deviceId: string, invoke: RemoteInvoke): void {
  while (queue.active < MAX_ACTIVE_READS) {
    const reads = takeChunk(queue);
    if (reads.length === 0) break;
    const ids = new Set(reads.map((read) => read.id));
    queue.active += 1;
    ids.forEach((id) => queue.reading.add(id));
    void readChunk(reads, deviceId, invoke).finally(() => {
      queue.active -= 1;
      ids.forEach((id) => queue.reading.delete(id));
      pump(scope, queue, deviceId, invoke);
    });
  }
  if (queue.active === 0 && queues.get(scope) === queue) queues.delete(scope);
}

export function readCompanionTask(
  scope: string, deviceId: string, id: string, invoke: RemoteInvoke, current: () => boolean,
  source: Read['source'] = 'task',
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let queue = queues.get(scope);
    if (!queue) {
      queue = { waiting: new Map(), reading: new Set(), active: 0 };
      queues.set(scope, queue);
    }
    const target = queue;
    const read = { id, source, current, resolve, reject };
    const waiting = target.waiting.get(id);
    if (waiting) {
      waiting.push(read);
      return;
    }
    target.waiting.set(id, [read]);
    if (target.waiting.size === 1) void Promise.resolve().then(() => pump(scope, target, deviceId, invoke));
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
