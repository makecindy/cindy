import { FILE_PEER_IDLE_MS, FILE_PEER_WRITE_BATCH_BYTES } from "./filePeer";

export const FILE_PEER_COMMAND_TIMEOUT_MS = 15_000;
export const FILE_PEER_RECEIVE_TIMEOUT_MS = 60_000;
export const FILE_PEER_PROGRESS_SAMPLE_MS = 1000;
export const FILE_PEER_STREAM_READS_DIRECT = 4;
export const FILE_PEER_STREAM_READS_RELAY = 2;
export const FILE_PEER_STREAM_READS_MAX = 6;
export const FILE_PEER_MIN_BYTES_PER_SECOND = 32 * 1024;
export const FILE_PEER_SLOW_REMAINING_BYTES = FILE_PEER_WRITE_BATCH_BYTES;
export type FileTransferPath = "direct" | "relay" | "unknown";

export interface FileTransferWatchdogOptions {
  totalBytes?: number;
  minBytesPerSecond?: number;
  windowMs?: number;
  minRemainingBytes?: number;
}

export function filePeerStreamReadsInFlight(
  path: FileTransferPath | null | undefined,
): number {
  return path === "direct"
    ? FILE_PEER_STREAM_READS_DIRECT
    : FILE_PEER_STREAM_READS_RELAY;
}

const FAR_DIRECT_RTT_MS = 180;
const STREAM_BLOCK_BUDGET_MS = 4_000;
const NARROW_LINE_BLOCK_BYTES = 64 * 1024;
const STREAM_MIN_WINDOW_BYTES = FILE_PEER_STREAM_READS_RELAY * FILE_PEER_WRITE_BATCH_BYTES;
const STREAM_MAX_WINDOW_BYTES = FILE_PEER_STREAM_READS_MAX * FILE_PEER_WRITE_BATCH_BYTES;

export function createFileStreamReadWindow(path: FileTransferPath | null, rttMs: number | null) {
  const measured = path === "direct" || path === "relay";
  const far = rttMs !== null && Number.isFinite(rttMs) && rttMs >= FAR_DIRECT_RTT_MS;
  let budget = path === "direct" && !far
    ? FILE_PEER_STREAM_READS_DIRECT * FILE_PEER_WRITE_BATCH_BYTES
    : path === "direct" ? FILE_PEER_STREAM_READS_RELAY * NARROW_LINE_BLOCK_BYTES : STREAM_MIN_WINDOW_BYTES;
  let completed = 0;
  const blockBytes = () => budget >= STREAM_MIN_WINDOW_BYTES ? FILE_PEER_WRITE_BATCH_BYTES : NARROW_LINE_BLOCK_BYTES;
  return {
    path,
    get bytes() { return blockBytes(); },
    get limit() { return Math.floor(budget / blockBytes()); },
    observe(bytes: number, elapsedMs: number, inFlight: number) {
      const whole = bytes === FILE_PEER_WRITE_BATCH_BYTES || bytes === NARROW_LINE_BLOCK_BYTES;
      if (!measured || !whole || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
      completed++;
      const concurrent = Math.max(1, Math.min(inFlight, completed));
      const deliverable = bytes * concurrent * STREAM_BLOCK_BUDGET_MS / Math.max(1, elapsedMs);
      budget = deliverable < STREAM_MIN_WINDOW_BYTES / 2
        ? Math.max(NARROW_LINE_BLOCK_BYTES, deliverable)
        : Math.min(STREAM_MAX_WINDOW_BYTES, Math.max(STREAM_MIN_WINDOW_BYTES, deliverable));
    },
  };
}

export function isInterruptedFileRead(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "DEVICE_OFFLINE" || code === "SESSION_REPLACED" || code === "PEER_RESET";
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

export function createFileTransferWatchdog(
  now = Date.now,
  options?: FileTransferWatchdogOptions,
) {
  let lastBytes = 0,
    lastProgress = now(),
    windowAt = lastProgress,
    windowBytes = 0;
  const totalBytes = options?.totalBytes;
  const minBytesPerSecond = options?.minBytesPerSecond ?? FILE_PEER_MIN_BYTES_PER_SECOND;
  const windowMs = options?.windowMs ?? FILE_PEER_COMMAND_TIMEOUT_MS;
  const minRemainingBytes = options?.minRemainingBytes ?? FILE_PEER_SLOW_REMAINING_BYTES;
  return (written: number): "stalled" | "slow" | null => {
    const time = now();
    if (written > lastBytes) {
      lastBytes = written;
      lastProgress = time;
    }
    if (time - lastProgress >= FILE_PEER_COMMAND_TIMEOUT_MS) return "stalled";
    if (
      totalBytes !== undefined &&
      Number.isFinite(totalBytes) &&
      minBytesPerSecond > 0 &&
      windowMs > 0
    ) {
      const elapsed = time - windowAt;
      if (elapsed >= windowMs) {
        const advanced = written - windowBytes;
        const remaining = totalBytes - written;
        windowAt = time;
        windowBytes = written;
        if (remaining > minRemainingBytes && advanced * 1000 < minBytesPerSecond * elapsed) {
          return "slow";
        }
      }
    }
    return null;
  };
}

export function validFileVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
