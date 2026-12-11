export interface TaskMovedReceipt {
  targetSessionId: string;
  deviceName?: string;
}

export type MovedDelivery = "delivered" | "not-delivered" | "unknown";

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

export function movedFields(
  moved: TaskMovedReceipt | undefined,
  delivery: MovedDelivery,
): { moved_to?: string; moved_note?: string } {
  return moved ? { moved_to: moved.targetSessionId, moved_note: movedNote(moved, delivery) } : {};
}
