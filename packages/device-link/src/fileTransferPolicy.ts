import { FILE_PEER_IDLE_MS } from "./filePeer";

export const FILE_PEER_COMMAND_TIMEOUT_MS = 15_000;
export const FILE_PEER_RECEIVE_TIMEOUT_MS = 60_000;
export const FILE_PEER_PROGRESS_SAMPLE_MS = 1000;
export const FILE_PEER_STREAM_READS_DIRECT = 4;
export const FILE_PEER_STREAM_READS_RELAY = 2;
export type FileTransferPath = "direct" | "relay" | "unknown";

export function filePeerStreamReadsInFlight(
  path: FileTransferPath | null | undefined,
): number {
  return path === "direct"
    ? FILE_PEER_STREAM_READS_DIRECT
    : FILE_PEER_STREAM_READS_RELAY;
}

export function fileTransferPath(stats: unknown): FileTransferPath {
  try {
    const value = typeof stats === "string" ? JSON.parse(stats) : stats;
    return value?.path === "relay"
      ? "relay"
      : value?.path === "direct"
        ? "direct"
        : "unknown";
  } catch {
    return "unknown";
  }
}

export function filePeerReuseMs(advertised: unknown, sessionBound?: unknown): number | null {
  if (sessionBound === true) return null;
  return typeof advertised === "number" &&
    Number.isFinite(advertised) &&
    advertised >= FILE_PEER_RECEIVE_TIMEOUT_MS
    ? Math.min(FILE_PEER_IDLE_MS, advertised) - FILE_PEER_COMMAND_TIMEOUT_MS
    : FILE_PEER_RECEIVE_TIMEOUT_MS / 2;
}

export function createFileTransferWatchdog(now = Date.now) {
  let lastBytes = 0,
    lastProgress = now();
  return (written: number): "stalled" | null => {
    const time = now();
    if (written > lastBytes) {
      lastBytes = written;
      lastProgress = time;
    }
    return time - lastProgress >= FILE_PEER_COMMAND_TIMEOUT_MS ? "stalled" : null;
  };
}

export function validFileVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
