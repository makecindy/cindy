import { FILE_PEER_IDLE_MS, FILE_PEER_WRITE_BATCH_BYTES } from "./filePeer";

export const FILE_PEER_COMMAND_TIMEOUT_MS = 15_000;
export const FILE_PEER_RECEIVE_TIMEOUT_MS = 60_000;
export const FILE_PEER_PROGRESS_SAMPLE_MS = 1000;
export const FILE_PEER_STREAM_READS_DIRECT = 4;
export const FILE_PEER_STREAM_READS_RELAY = 2;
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

const DIRECT_STREAM_START_RTT_MS = 180;
const DIRECT_STREAM_GROW_MS = 2_500;
const DIRECT_STREAM_SHRINK_MS = 3_000;
const STREAM_STEPS = [
  { bytes: 64 * 1024, limit: 1 },
  { bytes: 128 * 1024, limit: 2 },
  { bytes: FILE_PEER_WRITE_BATCH_BYTES, limit: FILE_PEER_STREAM_READS_DIRECT },
] as const;

export function createFileStreamReadWindow(path: FileTransferPath | null, rttMs: number | null) {
  const direct = path === "direct";
  let step = direct && rttMs !== null && Number.isFinite(rttMs) && rttMs >= DIRECT_STREAM_START_RTT_MS
    ? 0 : STREAM_STEPS.length - 1;
  return {
    path,
    get bytes() { return STREAM_STEPS[step]!.bytes; },
    get limit() { return direct ? STREAM_STEPS[step]!.limit : filePeerStreamReadsInFlight(path); },
    observe(bytes: number, elapsedMs: number) {
      if (!direct || bytes !== STREAM_STEPS[step]!.bytes || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
      if (elapsedMs >= DIRECT_STREAM_SHRINK_MS) step = 0;
      else if (elapsedMs <= DIRECT_STREAM_GROW_MS) step = Math.min(STREAM_STEPS.length - 1, step + 1);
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
