import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AttachedFile } from '@/lib/fileTypes';

const INSERT_SESSION_LINK_EVENT = 'cindy-composer-insert-session-link';

export interface InsertSessionLinkDetail {
  targetSessionId: string;
  href: string;
  messageText?: string;
}

export function insertSessionLinkIntoComposer(detail: InsertSessionLinkDetail): void {
  window.dispatchEvent(
    new CustomEvent<InsertSessionLinkDetail>(INSERT_SESSION_LINK_EVENT, { detail }),
  );
}

export function subscribeSessionLinkInsert(
  handler: (detail: InsertSessionLinkDetail) => void,
): () => void {
  const wrapped = (event: Event) => {
    handler((event as CustomEvent<InsertSessionLinkDetail>).detail);
  };
  window.addEventListener(INSERT_SESSION_LINK_EVENT, wrapped);
  return () => window.removeEventListener(INSERT_SESSION_LINK_EVENT, wrapped);
}

export type InsertPromptDetail =
  | { targetSessionId: string; text: string }
  | { targetSessionId: string; pluginInstanceId: string };

type PromptInsertHandler = (detail: InsertPromptDetail) => boolean;

const promptInsertHandlersBySession = new Map<string, Set<PromptInsertHandler>>();

export function insertPromptIntoComposer(detail: InsertPromptDetail): boolean {
  const handlers = promptInsertHandlersBySession.get(detail.targetSessionId);
  if (!handlers) return false;
  let accepted = false;
  for (const handler of handlers) {
    if (handler(detail)) accepted = true;
  }
  return accepted;
}

export function hasPromptInsertSubscriber(sessionId: string): boolean {
  return (promptInsertHandlersBySession.get(sessionId)?.size ?? 0) > 0;
}

export function subscribePromptInsert(
  sessionId: string,
  handler: PromptInsertHandler,
): () => void {
  let handlers = promptInsertHandlersBySession.get(sessionId);
  if (!handlers) {
    handlers = new Set();
    promptInsertHandlersBySession.set(sessionId, handlers);
  }
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) promptInsertHandlersBySession.delete(sessionId);
  };
}

export interface PromptInsertChain {
  focus: (pos: 'end') => PromptInsertChain;
  splitBlock: () => PromptInsertChain;
  insertContent: (text: string) => PromptInsertChain;
  run: () => void;
}

export function insertPromptIntoEditor(
  chain: PromptInsertChain,
  opts: { isEmpty: boolean; text: string },
): void {
  chain.focus('end');
  if (!opts.isEmpty) chain.splitBlock();
  chain.insertContent(opts.text).run();
}

export interface ComposerSubmitPayload {
  text: string;
  attachments: AttachedFile[];
}

export interface ComposerSubmitRequest {
  storageKey: string;
  payload: ComposerSubmitPayload;
  onUnsent: () => void;
}

const DEFAULT_SUBMIT_TTL_MS = 15_000;
const pendingSubmitRequests = new Map<
  string,
  ComposerSubmitRequest & { owner: DataOwnerGeneration; expiresAt: number; timer: ReturnType<typeof setTimeout> }
>();
const submitRequestHandlers = new Map<string, Set<() => void>>();
const pendingSubmitUrlListeners = new Set<() => void>();

function notifyPendingSubmitUrlListeners(): void {
  for (const listener of pendingSubmitUrlListeners) listener();
}

export function getPendingComposerSubmitAttachmentUrls(): string[] {
  return [...pendingSubmitRequests.values()].flatMap(({ payload }) =>
    payload.attachments.flatMap((file) => [file.url, file.annotationSourceUrl].filter((url) => url !== undefined)));
}

export function subscribePendingComposerSubmitUrls(listener: () => void): () => void {
  pendingSubmitUrlListeners.add(listener);
  return () => {
    pendingSubmitUrlListeners.delete(listener);
  };
}

export function requestComposerSubmit(request: ComposerSubmitRequest, ttlMs = DEFAULT_SUBMIT_TTL_MS): void {
  const { storageKey } = request;
  cancelComposerSubmitRequest(storageKey);
  pendingSubmitRequests.set(storageKey, {
    ...request,
    owner: getDataOwnerGeneration(),
    expiresAt: Date.now() + ttlMs,
    timer: setTimeout(() => cancelComposerSubmitRequest(storageKey), ttlMs),
  });
  notifyPendingSubmitUrlListeners();
  for (const handler of submitRequestHandlers.get(storageKey) ?? []) handler();
}

export function cancelComposerSubmitRequest(storageKey: string): void {
  const request = pendingSubmitRequests.get(storageKey);
  if (!request) return;
  clearTimeout(request.timer);
  pendingSubmitRequests.delete(storageKey);
  request.onUnsent();
  notifyPendingSubmitUrlListeners();
}

export function peekComposerSubmitRequest(storageKey: string): ComposerSubmitRequest | null {
  const request = pendingSubmitRequests.get(storageKey);
  if (!request) return null;
  if (request.expiresAt <= Date.now() || !isDataOwnerGenerationCurrent(request.owner)) {
    cancelComposerSubmitRequest(storageKey);
    return null;
  }
  return request;
}

export function takeComposerSubmitRequest(storageKey: string): ComposerSubmitRequest | null {
  if (!peekComposerSubmitRequest(storageKey)) return null;
  const request = pendingSubmitRequests.get(storageKey)!;
  clearTimeout(request.timer);
  pendingSubmitRequests.delete(storageKey);
  notifyPendingSubmitUrlListeners();
  return request;
}

export function subscribeComposerSubmitRequest(
  storageKey: string,
  handler: () => void,
): () => void {
  let handlers = submitRequestHandlers.get(storageKey);
  if (!handlers) {
    handlers = new Set();
    submitRequestHandlers.set(storageKey, handlers);
  }
  handlers.add(handler);
  if (peekComposerSubmitRequest(storageKey)) queueMicrotask(handler);
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) submitRequestHandlers.delete(storageKey);
  };
}
