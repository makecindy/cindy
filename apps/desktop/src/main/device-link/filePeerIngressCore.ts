import type { FileHandle } from 'node:fs/promises';
import { canServePeerInvoke, FILE_PEER_CHANNEL, FILE_PEER_WRITE_BATCH_BYTES, RPC_BODY_MAX_BYTES } from '@cindy/device-link';
import { readFileVersion } from './fileVersion.js';

export function parsePeerInvoke(text: unknown, body: unknown): { channel: string; args: unknown[] } {
  if (
    typeof text !== 'string' ||
    text.length > 4 * 1024 * 1024 ||
    (body !== undefined &&
      (!(body instanceof Uint8Array) || !body.length || body.length > RPC_BODY_MAX_BYTES))
  )
    throw new Error('FILE_PEER_DENIED');
  const payload = JSON.parse(text);
  if (
    typeof payload.channel !== 'string' ||
    !Array.isArray(payload.args) ||
    !canServePeerInvoke(payload.channel, payload.args)
  )
    throw new Error('FILE_PEER_DENIED');
  if (body !== undefined) {
    const request = (payload.args[0] as { action?: unknown; request?: unknown }).request as
      Record<string, unknown> | undefined;
    if (
      payload.channel !== FILE_PEER_CHANNEL ||
      !request ||
      typeof request !== 'object' ||
      request.op !== 'write' ||
      request.data !== undefined
    )
      throw new Error('FILE_PEER_DENIED');
    request.data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  return payload;
}

export type PeerSource = {
  fileSize: number; start: number; file?: FileHandle; previewBytes?: Buffer;
  size: number; absPath: string; version: string; sourceVersion?: string; offset: number;
};

export async function readPeerBlock(s: PeerSource, requestedBytes: number, check: () => void) {
  check();
  if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1 || requestedBytes > FILE_PEER_WRITE_BATCH_BYTES ||
      !Number.isSafeInteger(s.offset) || s.offset < 0 || s.offset > s.size) throw new Error('FILE_PEER_BLOCK');
  const bytes = Buffer.alloc(Math.min(requestedBytes, s.size - s.offset));
  if (s.previewBytes) {
    if (bytes.length) {
      s.previewBytes.copy(bytes, 0, s.offset, s.offset + bytes.length);
    }
  } else {
    const file = s.file;
    if (!file) throw new Error('FILE_PEER_CLOSED');
    const stat = await file.stat();
    if (stat.size !== s.fileSize) throw new Error('FILE_PEER_CHANGED');
    check();
    const current = await readFileVersion(file, s.absPath, stat, s.sourceVersion);
    check();
    if (current.version !== s.version) throw new Error('FILE_PEER_CHANGED');
    if (bytes.length) {
      if (current.bytes) {
        current.bytes.copy(bytes, 0, s.start + s.offset, s.start + s.offset + bytes.length);
      } else {
        const read = await file.read(bytes, 0, bytes.length, s.start + s.offset);
        if (read.bytesRead !== bytes.length) throw new Error('FILE_PEER_CHANGED');
      }
    }
  }
  check();
  return bytes;
}

export async function consumePeerBlock(
  source: PeerSource & { busy: boolean }, offset: unknown, length: number, check: () => void,
  consumed: (eof: boolean) => Promise<void> | void, checkDelivery: () => void,
) {
  check();
  if (source.busy || offset !== source.offset) throw new Error('FILE_PEER_BLOCK');
  source.busy = true;
  try {
    const bytes = await readPeerBlock(source, length, check);
    check();
    source.offset += bytes.length;
    await consumed(!bytes.length);
    checkDelivery();
    return bytes.toString('base64');
  } finally { source.busy = false; }
}

type PeerSink = { size: number; offset: number; busy: boolean; file: Pick<FileHandle, 'write'> };
export async function writePeerBlock(s: PeerSink | undefined, offset: unknown, base64: unknown, check: () => void, assertDeliveryCurrent = check) {
  if (typeof base64 !== 'string' || base64.length > Math.ceil(FILE_PEER_WRITE_BATCH_BYTES / 3) * 4)
    throw new Error('FILE_PEER_BLOCK');
  const bytes = Buffer.from(base64, 'base64');
  if (!s || s.busy || offset !== s.offset || bytes.length > FILE_PEER_WRITE_BATCH_BYTES ||
      s.offset + bytes.length > s.size || bytes.toString('base64') !== base64)
    throw new Error('FILE_PEER_BLOCK');
  check();
  s.busy = true;
  try {
    const written = await s.file.write(bytes, 0, bytes.length, s.offset);
    assertDeliveryCurrent();
    if (written.bytesWritten !== bytes.length) throw new Error('FILE_PEER_CLOSED');
    s.offset += bytes.length;
  } finally {
    s.busy = false;
  }
}

type Reply = {
  timer: ReturnType<typeof setTimeout>;
  resolve(value?: string): void;
  reject(error: Error): void;
  current(): boolean;
};

export function settlePeerReply(replies: Map<string, Reply>, id: unknown, ok: unknown, value: unknown) {
  if (typeof id !== 'string' || typeof ok !== 'boolean' ||
      (value !== undefined && (typeof value !== 'string' || value.length > 4 * 1024 * 1024)))
    throw new Error('FILE_PEER_REPLY');
  const pending = replies.get(id);
  if (!pending) return;
  replies.delete(id);
  clearTimeout(pending.timer);
  if (!pending.current()) pending.reject(new Error('FILE_PEER_CANCELLED'));
  else if (ok) pending.resolve(value as string | undefined);
  else pending.reject(new Error('FILE_PEER_UNAVAILABLE'));
}
