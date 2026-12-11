import type { AnnotationStroke } from '@/session/imageAnnotationModel';
import type { RemoteSerializedAttachment } from '@/session/types';

const inbox = new Map<string, RemoteSerializedAttachment[]>();

export interface ComposerAnnotationSubmission {
  displayUri: string;
  strokes: AnnotationStroke[];
  mimeType?: string;
  naturalWidth?: number;
  naturalHeight?: number;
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

export function drainComposerAnnotationSubmissions(
  sessionId: string,
): ComposerAnnotationSubmission[] {
  const key = sessionId.trim();
  const list = annotationInbox.get(key) ?? [];
  annotationInbox.delete(key);
  return list;
}

export function queueComposerAttachment(sessionId: string, attachment: RemoteSerializedAttachment): void {
  const key = sessionId.trim();
  if (!key) return;
  const list = inbox.get(key) ?? [];
  if (list.some((item) => item.id === attachment.id)) return;
  list.push(attachment);
  inbox.set(key, list);
}

export function drainComposerAttachments(sessionId: string): RemoteSerializedAttachment[] {
  const key = sessionId.trim();
  const list = inbox.get(key) ?? [];
  inbox.delete(key);
  return list;
}
