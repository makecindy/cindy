import {
  FILE_PEER_STREAM_READS_DIRECT, FILE_PEER_STREAM_READS_RELAY, filePeerStreamReadsInFlight,
  type FileTransferPath,
} from '@cindy/device-link';

const FIRST_INCREASE_MS = 1200;
const SECOND_INCREASE_MS = 1100;
const SLOW_BLOCK_MS = 1800;

export function createMediaReadWindow(path: FileTransferPath | null) {
  let limit = filePeerStreamReadsInFlight(path);
  let fast = 0;
  let completed = 0;
  return {
    path,
    get limit() { return limit; },
    observe(ms: number) {
      if (path !== 'relay') return;
      if (ms >= SLOW_BLOCK_MS || ms < 0) {
        limit = FILE_PEER_STREAM_READS_RELAY;
        completed = fast = 0;
        return;
      }
      if (limit >= FILE_PEER_STREAM_READS_DIRECT) return;
      completed++;
      const threshold = limit === FILE_PEER_STREAM_READS_RELAY ? FIRST_INCREASE_MS : SECOND_INCREASE_MS;
      fast = ms < threshold ? fast + 1 : 0;
      if (completed >= 4 && fast >= 2) {
        limit++;
        fast = 0;
      }
    },
  };
}
