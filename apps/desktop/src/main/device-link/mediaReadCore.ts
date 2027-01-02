import type { FileHandle } from 'node:fs/promises';
import {
  FILE_PEER_MAX_BYTES, FILE_PEER_START_BYTES, FILE_PEER_WRITE_BATCH_BYTES, parseFilePeerRange,
} from '@cindy/device-link';
import { readFileVersion } from './fileVersion.js';

const INLINE_IMAGE_MAX_BYTES = 512 * 1024;
const INLINE_ORIGINAL_MAX_BYTES = 768 * 1024;

export async function readPreparedMedia(
  request: { mediaStart?: unknown; inlineOriginal?: unknown; playbackRange?: unknown },
  metadata: { version: string; mimeType: string; size: number; ossKey: string },
  file: FileHandle, identity: { bytes?: Buffer; version: string }, path: string, sourceVersion?: string,
) {
  const { size, mimeType, version } = metadata;
  const range = request.playbackRange === undefined ? undefined : parseFilePeerRange(request.playbackRange);
  const video = mimeType.startsWith('video/') && size > 0 && size <= FILE_PEER_MAX_BYTES;
  if (range && (!video || range.version !== version || range.end >= size ||
      range.end - range.start >= FILE_PEER_WRITE_BATCH_BYTES)) throw new Error('FILE_PEER_CHANGED');
  const imageLimit = request.inlineOriginal === true ? INLINE_ORIGINAL_MAX_BYTES : INLINE_IMAGE_MAX_BYTES;
  const image = mimeType.startsWith('image/') && size <= imageLimit;
  if (!range && !(video && request.mediaStart === 'video') && !(image && request.mediaStart === 'image')) return;
  const start = range?.start ?? 0;
  const length = range ? range.end - start + 1 : video ? Math.min(size, FILE_PEER_START_BYTES) : size;
  const bytes = identity.bytes?.subarray(start, start + length) ?? Buffer.alloc(length);
  if (!identity.bytes) {
    let offset = 0;
    while (offset < length) {
      const read = await file.read(bytes, offset, length - offset, start + offset);
      if (!read.bytesRead) throw new Error('FILE_PEER_CHANGED');
      offset += read.bytesRead;
    }
    const after = await file.stat();
    if (after.size !== size || (await readFileVersion(file, path, after, sourceVersion)).version !== identity.version)
      throw new Error('FILE_PEER_CHANGED');
  }
  return video
    ? { ...metadata, transferRequired: true, playbackOffset: start, playbackBase64: bytes.toString('base64') }
    : { ...metadata, inlineBase64: bytes.toString('base64') };
}
