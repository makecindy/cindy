/**
 * 跨屏 composer 附件信箱:文件浏览器等其它路由把附件投递给指定会话,
 * 会话页(栈下层保持挂载,不会因返回而重新 mount)在获得焦点时领取并
 * 合入自己的附件托盘。纯内存——附件引用的是被控端远程路径或 OSS ref,
 * 不需要跨启动持久化;进程重启信箱清空是可接受语义。
 */
import type { AnnotationStroke } from '@/session/imageAnnotationModel';
import type { RemoteSerializedAttachment } from '@/session/types';

const inbox = new Map<string, RemoteSerializedAttachment[]>();

/**
 * 圈点标注提交(文件浏览器 lightbox 画笔出口):只投递「图源 + 矢量笔迹」,
 * 烧录与上传由会话页的标注管线(useComposerImageAnnotations)统一执行,
 * 保证 annotated wire 标与托盘再编辑真相都走同一条链路。
 */
export interface ComposerAnnotationSubmission {
  /** 图源(file:// 取件缓存 / http presign / data:),会话页 materialize 时复制副本。 */
  displayUri: string;
  strokes: AnnotationStroke[];
  mimeType?: string;
  /** lightbox 已解码的图片尺寸(可选):仅供带笔迹 / 需光栅化时的烧录前预缩决策。 */
  naturalWidth?: number;
  naturalHeight?: number;
  /**
   * 发起投递时的账号代次（`userId:accountGeneration`）。设置后仅在同账号会话页
   * 领取，切账号时丢弃迟到投递。
   */
  accountKey?: string;
  /**
   * 处理失败后的回投次数(消费方维护):提交失败(槽满 / 读源失败 / 烧录失败)
   * 时把 submission 回投信箱等下次 focus 重试,用户画的笔迹不静默丢;达到上限
   * 后放弃(失败多为确定性原因,Alert 已提示,无限回投只会反复弹错)。
   */
  retryCount?: number;
}

const annotationInbox = new Map<string, ComposerAnnotationSubmission[]>();

export function queueComposerAnnotationSubmission(
  sessionId: string,
  submission: ComposerAnnotationSubmission,
): void {
  const key = sessionId.trim();
  if (!key) return;
  const list = annotationInbox.get(key) ?? [];
  list.push(submission);
  annotationInbox.set(key, list);
}

/**
 * 领取并清空该会话的待烧录标注提交(幂等:无货返回空数组)。
 * 当提交带有 `accountKey` 时，仅当调用方传入匹配的 `accountKey` 才返回，否则丢弃。
 */
export function drainComposerAnnotationSubmissions(
  sessionId: string,
  accountKey?: string,
): ComposerAnnotationSubmission[] {
  const key = sessionId.trim();
  const list = annotationInbox.get(key) ?? [];
  annotationInbox.delete(key);
  return list.filter((item) => !item.accountKey || (Boolean(accountKey) && item.accountKey === accountKey));
}

export function clearComposerAnnotationInbox(): void {
  annotationInbox.clear();
}

export function queueComposerAttachment(sessionId: string, attachment: RemoteSerializedAttachment): void {
  const key = sessionId.trim();
  if (!key) return;
  const list = inbox.get(key) ?? [];
  if (list.some((item) => item.id === attachment.id)) return;
  list.push(attachment);
  inbox.set(key, list);
}

/** 领取并清空该会话的待注入附件(幂等:无货返回空数组)。 */
export function drainComposerAttachments(sessionId: string): RemoteSerializedAttachment[] {
  const key = sessionId.trim();
  const list = inbox.get(key) ?? [];
  inbox.delete(key);
  return list;
}

export interface RemoteDesktopHandBackSignal {
  accountKey: string;
  text: string;
}

export interface QueuedRemoteDesktopHandBack extends RemoteDesktopHandBackSignal {
  readonly id: number;
}

let nextHandBackId = 1;
const handBackInbox = new Map<string, QueuedRemoteDesktopHandBack>();

/**
 * Queues a one-shot "manual operation complete, hand back to Agent" signal for
 * a mounted mobile session, scoped to the active signed-in account.
 */
export function queueRemoteDesktopHandBack(
  sessionId: string,
  signal: RemoteDesktopHandBackSignal,
): void {
  const key = sessionId.trim();
  if (!key || !signal.accountKey || !signal.text.trim()) return;
  handBackInbox.set(key, {
    id: nextHandBackId++,
    accountKey: signal.accountKey,
    text: signal.text,
  });
}

/**
 * Peeks the pending hand-back signal without removing it from the inbox.
 * Discards and returns `null` if the queued signal belongs to a different account.
 */
export function peekRemoteDesktopHandBack(
  sessionId: string,
  accountKey: string,
): QueuedRemoteDesktopHandBack | null {
  const key = sessionId.trim();
  const signal = handBackInbox.get(key) ?? null;
  if (!signal) return null;
  if (signal.accountKey !== accountKey) {
    handBackInbox.delete(key);
    return null;
  }
  return signal;
}

/**
 * Removes a specific queued hand-back signal once the target session's send pipeline
 * confirms acceptance. Matches by unique id so a newer signal is never discarded.
 */
export function consumeRemoteDesktopHandBack(
  sessionId: string,
  signalId: number,
): boolean {
  const key = sessionId.trim();
  const current = handBackInbox.get(key);
  if (!current || current.id !== signalId) return false;
  handBackInbox.delete(key);
  return true;
}

/** Drains the pending hand-back signal only if it matches the active account. */
export function drainRemoteDesktopHandBack(
  sessionId: string,
  accountKey: string,
): RemoteDesktopHandBackSignal | null {
  const key = sessionId.trim();
  const signal = handBackInbox.get(key) ?? null;
  handBackInbox.delete(key);
  if (!signal || signal.accountKey !== accountKey) return null;
  return signal;
}

export function clearRemoteDesktopHandBackInbox(): void {
  handBackInbox.clear();
}
