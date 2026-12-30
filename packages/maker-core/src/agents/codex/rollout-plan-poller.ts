import { promises as fs } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_ROLLOUT_PLAN_POLL_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_ROLLOUT_PLAN_MAX_LINE_CHARS = 512 * 1024;

export interface RolloutPlanPollerFileHandle {
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
}

export interface RolloutPlanPollerFileOps {
  stat: (filePath: string) => Promise<{ size: number }>;
  open: (filePath: string, flags: string) => Promise<RolloutPlanPollerFileHandle>;
}

export interface CreateRolloutPlanPollerOptions {
  onLine: (line: string, allowFallbackTurnId: boolean) => void;
  onError?: (error: unknown) => void;
  chunkBytes?: number;
  maxLineChars?: number;
  fsOps?: RolloutPlanPollerFileOps;
  allocateBuffer?: (size: number) => Buffer;
}

export interface RolloutPlanPoller {
  setPath: (filePath: string) => void;
  poll: (allowFallbackTurnId: boolean) => Promise<void>;
  stop: () => void;
  isStopped: () => boolean;
}

const DEFAULT_FS_OPS: RolloutPlanPollerFileOps = {
  stat: (filePath) => fs.stat(filePath),
  open: (filePath, flags) => fs.open(filePath, flags),
};

export function createRolloutPlanPoller(
  options: CreateRolloutPlanPollerOptions,
): RolloutPlanPoller {
  const chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_ROLLOUT_PLAN_POLL_CHUNK_BYTES);
  const maxLineChars = Math.max(1, options.maxLineChars ?? DEFAULT_ROLLOUT_PLAN_MAX_LINE_CHARS);
  const fsOps = options.fsOps ?? DEFAULT_FS_OPS;
  const allocateBuffer = options.allocateBuffer ?? ((size: number) => Buffer.alloc(size));

  let stopped = false;
  let inFlight = false;
  let rolloutPath = '';
  let pathGeneration = 0;
  let offset = 0;
  let remainder = '';
  let discardingOversizedLine = false;
  let decoder = new StringDecoder('utf8');
  let readBuffer: Buffer | null = null;

  const resetParserState = (): void => {
    offset = 0;
    remainder = '';
    discardingOversizedLine = false;
    decoder = new StringDecoder('utf8');
  };

  const processText = (text: string, allowFallbackTurnId: boolean, isCurrent: () => boolean): void => {
    if (!text) return;
    let start = 0;
    while (start < text.length) {
      if (!isCurrent()) return;
      const newlineIndex = text.indexOf('\n', start);
      if (newlineIndex === -1) {
        const tail = text.slice(start);
        if (!discardingOversizedLine) {
          if (remainder.length + tail.length > maxLineChars) {
            remainder = '';
            discardingOversizedLine = true;
          } else {
            remainder += tail;
          }
        }
        return;
      }

      const segment = text.slice(start, newlineIndex);
      start = newlineIndex + 1;

      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        remainder = '';
        continue;
      }

      const effectiveLength = remainder.length + segment.length - (segment.endsWith('\r') ? 1 : 0);
      if (effectiveLength > maxLineChars) {
        remainder = '';
        continue;
      }

      const combined = remainder ? `${remainder}${segment}` : segment;
      remainder = '';
      const line = combined.endsWith('\r') ? combined.slice(0, -1) : combined;
      if (line.trim()) {
        options.onLine(line, allowFallbackTurnId);
      }
    }
  };

  const poll = async (allowFallbackTurnId: boolean): Promise<void> => {
    if (stopped || inFlight || !rolloutPath) return;
    const filePath = rolloutPath;
    const generation = pathGeneration;
    const isCurrent = () => !stopped && generation === pathGeneration;
    inFlight = true;
    let handle: RolloutPlanPollerFileHandle | null = null;
    try {
      let stat: { size: number };
      try {
        stat = await fsOps.stat(filePath);
      } catch {
        return;
      }
      if (!isCurrent()) return;
      if (stat.size < offset) {
        resetParserState();
      }
      if (stat.size <= offset) return;

      if (!readBuffer) {
        readBuffer = allocateBuffer(chunkBytes);
      }
      handle = await fsOps.open(filePath, 'r');
      while (isCurrent() && offset < stat.size) {
        const toRead = Math.min(chunkBytes, stat.size - offset);
        const { bytesRead } = await handle.read(readBuffer, 0, toRead, offset);
        if (!isCurrent() || bytesRead <= 0) break;
        offset += bytesRead;
        processText(decoder.write(readBuffer.subarray(0, bytesRead)), allowFallbackTurnId, isCurrent);
      }
    } catch (error) {
      if (isCurrent()) options.onError?.(error);
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      if (stopped) {
        readBuffer = null;
        remainder = '';
        discardingOversizedLine = false;
      }
      inFlight = false;
    }
  };

  return {
    setPath: (filePath: string) => {
      if (filePath !== rolloutPath) {
        rolloutPath = filePath;
        pathGeneration += 1;
        resetParserState();
      }
    },
    poll,
    stop: () => {
      stopped = true;
      if (!inFlight) {
        readBuffer = null;
        remainder = '';
        discardingOversizedLine = false;
      }
    },
    isStopped: () => stopped,
  };
}
