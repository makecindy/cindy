import type { AnnotationStroke } from '@/session/imageAnnotationModel';
import type { RemoteSerializedAttachment } from '@/session/types';

const inbox = new Map<string, RemoteSerializedAttachment[]>();

export interface ComposerAnnotationSubmission {
  displayUri: string;
  strokes: AnnotationStroke[];
  mimeType?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  accountKey?: string;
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
  readonly clientId: string;
}

export interface ClaimedRemoteDesktopHandBack {
  readonly signal: QueuedRemoteDesktopHandBack;
  readonly claimToken: number;
}

interface HandBackInboxEntry {
  readonly signal: QueuedRemoteDesktopHandBack;
  claimToken: number | null;
}

let nextHandBackId = 1;
let nextHandBackClaimToken = 1;
const handBackInbox = new Map<string, HandBackInboxEntry>();
const handBackListeners = new Set<{ owner?: symbol; listener: () => void }>();

function notifyHandBackListeners(excludeOwner?: symbol): void {
  for (const entry of [...handBackListeners]) {
    if (excludeOwner !== undefined && entry.owner === excludeOwner) continue;
    try {
      entry.listener();
    } catch {
    }
  }
}

export function subscribeRemoteDesktopHandBackInbox(
  listener: () => void,
  owner?: symbol,
): () => void {
  const record = { owner, listener };
  handBackListeners.add(record);
  return () => {
    handBackListeners.delete(record);
  };
}

export function queueRemoteDesktopHandBack(
  sessionId: string,
  signal: RemoteDesktopHandBackSignal,
): void {
  const key = sessionId.trim();
  if (!key || !signal.accountKey || !signal.text.trim()) return;
  const id = nextHandBackId++;
  handBackInbox.set(key, {
    signal: {
      id,
      clientId: `rdhb-${Date.now().toString(36)}-${id}`,
      accountKey: signal.accountKey,
      text: signal.text,
    },
    claimToken: null,
  });
  notifyHandBackListeners();
}

export function peekRemoteDesktopHandBack(
  sessionId: string,
  accountKey: string,
): QueuedRemoteDesktopHandBack | null {
  const key = sessionId.trim();
  const entry = handBackInbox.get(key) ?? null;
  if (!entry) return null;
  if (entry.signal.accountKey !== accountKey) {
    handBackInbox.delete(key);
    return null;
  }
  return entry.signal;
}

export function claimRemoteDesktopHandBack(
  sessionId: string,
  accountKey: string,
  options?: { skipSignalId?: number | null },
): ClaimedRemoteDesktopHandBack | null {
  const key = sessionId.trim();
  const entry = handBackInbox.get(key) ?? null;
  if (!entry) return null;
  if (entry.signal.accountKey !== accountKey) {
    handBackInbox.delete(key);
    return null;
  }
  if (entry.claimToken !== null) return null;
  if (options?.skipSignalId !== undefined && options.skipSignalId === entry.signal.id) return null;
  const claimToken = nextHandBackClaimToken++;
  entry.claimToken = claimToken;
  return { signal: entry.signal, claimToken };
}

export function releaseRemoteDesktopHandBackClaim(
  sessionId: string,
  signalId: number,
  claimToken: number,
  owner?: symbol,
): boolean {
  const key = sessionId.trim();
  const entry = handBackInbox.get(key);
  if (!entry || entry.signal.id !== signalId || entry.claimToken !== claimToken) return false;
  entry.claimToken = null;
  notifyHandBackListeners(owner);
  return true;
}

export function consumeRemoteDesktopHandBack(
  sessionId: string,
  signalId: number,
): boolean {
  const key = sessionId.trim();
  const entry = handBackInbox.get(key);
  if (!entry || entry.signal.id !== signalId) return false;
  handBackInbox.delete(key);
  return true;
}

export function drainRemoteDesktopHandBack(
  sessionId: string,
  accountKey: string,
): RemoteDesktopHandBackSignal | null {
  const key = sessionId.trim();
  const entry = handBackInbox.get(key) ?? null;
  handBackInbox.delete(key);
  if (!entry || entry.signal.accountKey !== accountKey) return null;
  return entry.signal;
}

export function clearRemoteDesktopHandBackInbox(): void {
  handBackInbox.clear();
}
