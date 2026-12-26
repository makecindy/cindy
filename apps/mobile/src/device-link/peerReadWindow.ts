import {
  FILE_PEER_STREAM_READS_DIRECT, FILE_PEER_STREAM_READS_RELAY, filePeerStreamReadsInFlight,
  type FileTransferPath,
} from '@cindy/device-link';

const FIRST_INCREASE_MS = 1200;
const SECOND_INCREASE_MS = 1100;
const SLOW_BLOCK_MS = 1800;

export function createMediaReadWindow(path: FileTransferPath | null, largeFile = false) {
  let limit = filePeerStreamReadsInFlight(path);
  let fast = 0;
  let completed = 0;
  let firstMs = 0;
  return {
    path,
    get limit() { return limit; },
    observe(ms: number, background = false) {
      if (path !== 'relay') return;
      if (ms >= SLOW_BLOCK_MS || ms < 0) {
        limit = FILE_PEER_STREAM_READS_RELAY;
        completed = fast = 0;
        return;
      }
      if (limit >= (largeFile ? 3 : FILE_PEER_STREAM_READS_DIRECT)) return;
      completed++;
      if (largeFile) {
        if (completed >= 2) limit++;
        return;
      }
      if (completed === 1) firstMs = ms;
      const flowing = completed === 2 && background && firstMs < FIRST_INCREASE_MS &&
        ms > firstMs && ms < SLOW_BLOCK_MS;
      const threshold = limit === FILE_PEER_STREAM_READS_RELAY ? FIRST_INCREASE_MS : SECOND_INCREASE_MS;
      fast = ms < threshold ? fast + 1 : 0;
      if (flowing || (completed >= 4 && fast >= 2)) {
        limit++;
        fast = 0;
      }
    },
  };
}
