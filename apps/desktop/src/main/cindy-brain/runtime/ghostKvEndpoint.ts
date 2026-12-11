import { GHOST_KV_MAX_BYTES, GhostKvError } from '../ghostKvStore.js';

export interface GhostKvRequestOutcome {
  status: number;
  body?: string;
}

interface BoundedBodySource {
  headers: { get(name: string): string | null };
  body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<unknown>;
    };
  } | null;
}

export async function readBoundedBodyText(request: BoundedBodySource): Promise<string> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > GHOST_KV_MAX_BYTES) {
    throw new GhostKvError('TOO_LARGE', 'content-length 声明超限');
  }
  const body = request.body;
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > GHOST_KV_MAX_BYTES) {
        throw new GhostKvError('TOO_LARGE', 'body 流超限');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface GhostKvEndpointStore {
  read(instanceKey: string): Record<string, unknown>;
  write(instanceKey: string, value: Record<string, unknown>): void;
}

export async function handleGhostKvRequest(args: {
  method: string;
  readBodyText: () => Promise<string>;
  store: GhostKvEndpointStore;
  ghostId: string;
  isCurrent?: () => boolean;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<GhostKvRequestOutcome> {
  const { method, readBodyText, store, ghostId: instanceKey, log } = args;
  const isCurrent = args.isCurrent ?? (() => true);
  if (!isCurrent()) return { status: 403 };

  if (method === 'GET') {
    try {
      return { status: 200, body: JSON.stringify(store.read(instanceKey)) };
    } catch (err) {
      log?.warn('ghost KV 读取意外失败', { instanceKey, err: String(err) });
      return { status: 500 };
    }
  }

  if (method === 'PUT' || method === 'POST') {
    let text: string;
    try {
      text = await readBodyText();
    } catch (err) {
      if (!isCurrent()) return { status: 403 };
      if (err instanceof GhostKvError && err.code === 'TOO_LARGE') {
        return { status: 413 };
      }
      return { status: 400 };
    }
    if (!isCurrent()) return { status: 403 };
    if (Buffer.byteLength(text, 'utf8') > GHOST_KV_MAX_BYTES) {
      return { status: 413 };
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { status: 400 };
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { status: 400 };
    }
    try {
      if (!isCurrent()) return { status: 403 };
      store.write(instanceKey, value as Record<string, unknown>);
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostKvError) {
        return { status: err.code === 'TOO_LARGE' ? 413 : 400 };
      }
      log?.warn('ghost KV 写入意外失败', { instanceKey, err: String(err) });
      return { status: 500 };
    }
  }

  return { status: 405 };
}
