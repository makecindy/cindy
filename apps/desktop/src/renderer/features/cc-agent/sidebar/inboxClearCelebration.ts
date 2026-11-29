/**
 * 收件箱「待处理」清空礼花的触发依据（task-inbox.md「清空待处理」）。
 *
 * 只有用户亲手把任务移出待处理（完成、归档、稍后处理）才算清空；切换设备、筛选或后台状态
 * 变化让列表变空不算。行操作在发起时登记任务，TaskInbox 按任务数据观察到待处理从有到无时
 * （写入成功之后，取消或被拦截的操作不会走到这一步），只有离开的每一行都登记过才放礼花。
 * 礼花从用户最后一次按下鼠标的位置发出（完成按钮、稍后处理菜单项或确认弹窗的按钮），
 * 键盘操作由调用方回退到分区标题。
 */

/** 归档确认、远端写入都可能让任务稍后才离开待处理；超过这段时间的登记不再算数。 */
export const INBOX_DISPOSITION_TTL_MS = 30_000;
/** 按下鼠标后到登记之间允许的间隔；更早的按下属于别的操作（例如键盘完成）。 */
const POINTER_LEAD_MS = 2_000;

export interface InboxClearOrigin {
  x: number;
  y: number;
}

const dispositions = new Map<string, number>();
let lastPointer: (InboxClearOrigin & { at: number }) | null = null;

/** 用户显式把这一行移出待处理时登记（只在发起操作的那一刻调用）。 */
export function markInboxDisposition(rowKey: string, now = Date.now()): void {
  for (const [key, at] of dispositions) {
    if (now - at > INBOX_DISPOSITION_TTL_MS) dispositions.delete(key);
  }
  dispositions.set(rowKey, now);
}

/** 记录视口坐标下最近一次按下的位置；收件箱挂载期间由 window 捕获阶段监听调用。 */
export function recordInboxPointer(x: number, y: number, now = Date.now()): void {
  lastPointer = { x, y, at: now };
}

/**
 * 待处理刚从这些行变为空时调用。离开的每一行都是用户显式处理的才返回结果，并消费这些登记；
 * `origin` 为 null 表示没有可用的鼠标位置（键盘操作）。
 */
export function takeInboxClear(
  departedKeys: readonly string[],
  now = Date.now(),
): { origin: InboxClearOrigin | null } | null {
  if (departedKeys.length === 0) return null;
  let latest = -Infinity;
  for (const key of departedKeys) {
    const at = dispositions.get(key);
    if (at === undefined || now - at > INBOX_DISPOSITION_TTL_MS) return null;
    latest = Math.max(latest, at);
  }
  for (const key of departedKeys) dispositions.delete(key);
  const pointer = lastPointer && lastPointer.at >= latest - POINTER_LEAD_MS && lastPointer.at <= now ? lastPointer : null;
  return { origin: pointer ? { x: pointer.x, y: pointer.y } : null };
}

/** 测试专用：清空模块状态。 */
export function resetInboxClearCelebrationForTest(): void {
  dispositions.clear();
  lastPointer = null;
}
