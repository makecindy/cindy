import type { QueuedMessage } from '@/lib/makerChatStore';

export interface PendingQueueHoldRow {
  isHeld: boolean;
  isAfterStop: boolean;
  canSteer: boolean;
  canHold: boolean;
  canRelease: boolean;
  movable: boolean;
  dimmed: boolean;
}

export function findStopIndex(queue: readonly QueuedMessage[], perMessage = false): number {
  return perMessage ? -1 : queue.findIndex((entry) => entry.held === true);
}

export function clampReorderAcrossStop(
  queue: readonly QueuedMessage[],
  clientId: string,
  targetIndex: number,
  perMessage = false,
): number {
  const stopIndex = findStopIndex(queue, perMessage);
  if (stopIndex < 0) return targetIndex;
  const fromIndex = queue.findIndex((item) => item.clientId === clientId);
  if (fromIndex < 0 || fromIndex >= stopIndex) return targetIndex;
  return Math.min(targetIndex, stopIndex);
}

export function resolveQueueHoldRow(
  stopIndex: number,
  rowIndex: number,
  opts?: { canSteer?: boolean; held?: boolean; perMessage?: boolean },
): PendingQueueHoldRow {
  if (opts?.perMessage) {
    const isHeld = opts.held === true;
    return {
      isHeld,
      isAfterStop: false,
      canSteer: (opts.canSteer ?? true) && !isHeld,
      canHold: !isHeld,
      canRelease: isHeld,
      movable: true,
      dimmed: isHeld,
    };
  }
  const isHeld = stopIndex >= 0 && rowIndex === stopIndex;
  const isAfterStop = stopIndex >= 0 && rowIndex > stopIndex;
  return {
    isHeld,
    isAfterStop,
    canSteer: (opts?.canSteer ?? true) && !isHeld,
    canHold: !isHeld && !isAfterStop,
    canRelease: isHeld,
    movable: !isHeld && !isAfterStop,
    dimmed: isHeld || isAfterStop,
  };
}
