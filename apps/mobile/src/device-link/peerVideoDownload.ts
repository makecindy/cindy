import { FILE_PEER_WRITE_BATCH_BYTES } from '@cindy/device-link';
import type { NativeMediaStream } from '@cindy/agent-net/portable';
import type { VideoRangeCache } from './videoRangeCache';

type Progress = (loaded: number, total: number) => void;
type Export = (signal: AbortSignal, progress: Progress, copy: (uri: string) => Promise<string | null>) => Promise<string | null>;
const downloads = new Map<string, Export>();

export function peerVideoDownload(url: string) {
  return downloads.get(url);
}

export function registerPeerVideoDownload(
  stream: NativeMediaStream, cache: VideoRangeCache, guard: () => void,
  playback: Set<Promise<unknown>>,
  fill: (start: number, end: number, signal: AbortSignal) => Promise<Uint8Array | null>,
) {
  const download: Export = async (signal, progress, copy) => {
    const release = stream.retain?.();
    const check = () => {
      guard();
      if (!stream.isOpen() || signal.aborted) throw new Error('FILE_PEER_CANCELLED');
    };
    try {
      let previous = -1;
      for (;;) {
        check();
        const state = cache.snapshot();
        if (!state || state.bytes <= previous) return await copy(stream.url);
        progress(state.bytes, stream.size);
        if (state.uri) {
          const result = await copy(state.uri);
          check();
          return result;
        }
        if (playback.size) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) { resolve(); return; }
            const finish = () => {
              signal.removeEventListener('abort', finish);
              resolve();
            };
            signal.addEventListener('abort', finish, { once: true });
            void Promise.allSettled([...playback]).then(finish);
          });
          continue;
        }
        previous = state.bytes;
        const end = Math.min(state.limit, state.start + FILE_PEER_WRITE_BATCH_BYTES) - 1;
        if (!await fill(state.start, end, signal)) throw new Error('FILE_PEER_UNAVAILABLE');
      }
    } finally {
      release?.();
    }
  };
  downloads.set(stream.url, download);
  return () => { if (downloads.get(stream.url) === download) downloads.delete(stream.url); };
}
