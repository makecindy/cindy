/**
 * A task can move to another computer and continue there. Messages sent to its old id follow it;
 * the tool result tells the calling Agent where the task is now, so it sends there next time.
 */

/** The target task had moved to another computer; the message went (or was meant to go) here. */
export interface TaskMovedReceipt {
  /** Where the task continues: deviceId::sessionId, or a bare id when that is this computer. */
  targetSessionId: string;
  deviceName?: string;
}

/** Whether the message reached the task where it continues now. */
export type MovedDelivery = "delivered" | "not-delivered" | "unknown";

/** A failed send's code says whether the message may still have arrived. */
export function failedDelivery(errorCode: string): MovedDelivery {
  return errorCode === "DELIVERY_UNKNOWN" ? "unknown" : "not-delivered";
}

function movedNote(moved: TaskMovedReceipt, delivery: MovedDelivery): string {
  const where = moved.deviceName ? `「${moved.deviceName}」` : "另一台电脑";
  if (delivery === "delivered")
    return `原任务已移到${where}继续，这条消息已转发到那里的任务 ${moved.targetSessionId}。以后请直接发给 ${moved.targetSessionId}。`;
  return delivery === "unknown"
    ? `原任务已移到${where}继续，新地址是 ${moved.targetSessionId}。这条消息已转发过去，但没有收到确认，可能已经送达。`
    : `原任务已移到${where}继续，新地址是 ${moved.targetSessionId}，这条消息没有送达。`;
}

/** Fields added to a tool result when the target had moved. */
export function movedFields(
  moved: TaskMovedReceipt | undefined,
  delivery: MovedDelivery,
): { moved_to?: string; moved_note?: string } {
  return moved ? { moved_to: moved.targetSessionId, moved_note: movedNote(moved, delivery) } : {};
}
