import { File } from 'expo-file-system';
import { getRandomBytesAsync, randomUUID } from 'expo-crypto';
import { openNativeByteStream, toBase64Url, type NativeMediaStream } from '@cindy/agent-net/portable';
import { FILE_PEER_MAX_BYTES } from '@cindy/device-link';
import { MobileAgentNetEngine } from './agentNetNative';
import { inferAudioMimeType } from './localAudioMime';

export { inferAudioMimeType };

const MAX_LOCAL_MEDIA_STREAMS = 4;

const activeStreams = new Set<NativeMediaStream>();
let openingStreams = 0;

export interface LocalMediaPlaybackStreamOptions {
  uri: string;
  mimeType: string;
  size?: number;
  signal?: AbortSignal;
  protectLocalFile?: () => (() => void) | null | undefined;
}

function isValidLocalFileUri(uri: string): boolean {
  if (!uri.startsWith('file://') || uri.includes('\0')) return false;
  let path = uri.slice('file://'.length);
  const queryOrHash = path.search(/[?#]/);
  if (queryOrHash >= 0) path = path.slice(0, queryOrHash);
  try {
    path = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (!path || path.includes('\0')) return false;
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path);
}

async function readExactRange(file: File, start: number, end: number, assertActive: () => void): Promise<Uint8Array> {
  const expected = end - start + 1;
  const handle = file.open();
  try {
    handle.offset = start;
    if (handle.offset !== start) throw new Error('LOCAL_MEDIA_SEEK_FAILED');
    const first = await handle.readBytes(expected);
    assertActive();
    if (first.length === expected) return first;
    if (first.length === 0 || first.length > expected) throw new Error('LOCAL_MEDIA_SHORT_READ');
    const combined = new Uint8Array(expected);
    combined.set(first, 0);
    let offset = first.length;
    while (offset < expected) {
      const chunk = await handle.readBytes(expected - offset);
      assertActive();
      if (chunk.length === 0 || offset + chunk.length > expected) throw new Error('LOCAL_MEDIA_SHORT_READ');
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    return combined;
  } finally {
    handle.close();
  }
}

export async function openLocalMediaPlaybackStream(
  options: LocalMediaPlaybackStreamOptions,
): Promise<NativeMediaStream | null> {
  if (!MobileAgentNetEngine.available()) return null;
  if (!isValidLocalFileUri(options.uri)) throw new Error('INVALID_LOCAL_MEDIA_URI');
  for (const stream of activeStreams) {
    if (!stream.isOpen()) activeStreams.delete(stream);
  }
  if (activeStreams.size + openingStreams >= MAX_LOCAL_MEDIA_STREAMS) {
    throw new Error('MEDIA_SESSION_LIMIT');
  }
  const guard = () => {
    if (options.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  };
  guard();
  const releaseProtection = options.protectLocalFile?.() ?? undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseProtection?.();
  };
  openingStreams += 1;
  try {
    guard();
    const file = new File(options.uri);
    if (!file.exists) throw new Error('MEDIA_SOURCE_MISSING');
    const size = file.size;
    if (!Number.isSafeInteger(size) || size <= 0 || size > FILE_PEER_MAX_BYTES) {
      throw new Error('FILE_PEER_SIZE');
    }
    if (
      options.size !== undefined
      && Number.isSafeInteger(options.size)
      && options.size > 0
      && size !== options.size
    ) {
      throw new Error('FILE_PEER_SIZE');
    }
    const contentType = inferAudioMimeType(options.mimeType);
    const engine = await MobileAgentNetEngine.create(
      {
        seed: toBase64Url(await getRandomBytesAsync(32)),
        context: 'cindy-file-player',
        deviceId: randomUUID(),
        udp: false,
      },
      guard,
    );
    let rawStream: NativeMediaStream;
    try {
      rawStream = await openNativeByteStream(
        engine,
        contentType,
        async () => ({
          size,
          async read(start, end, write, activity) {
            const assertActive = () => {
              guard();
              if (released || activity?.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
            };
            assertActive();
            if (start < 0 || end < start || end >= size) throw new Error('LOCAL_MEDIA_RANGE_INVALID');
            const bytes = await readExactRange(file, start, end, assertActive);
            await write(bytes, 0);
          },
          async close() {
            release();
          },
        }),
        { assertCurrent: guard, signal: options.signal },
      );
    } catch (error) {
      release();
      await engine.destroy().catch(() => undefined);
      throw error;
    }
    const tracked: NativeMediaStream = {
      url: rawStream.url,
      size: rawStream.size,
      isOpen: () => rawStream.isOpen(),
      retain: rawStream.retain,
      close: async () => {
        activeStreams.delete(tracked);
        await rawStream.close();
      },
    };
    activeStreams.add(tracked);
    return tracked;
  } catch (error) {
    release();
    throw error;
  } finally {
    openingStreams -= 1;
  }
}
