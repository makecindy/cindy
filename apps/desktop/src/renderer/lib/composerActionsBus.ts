import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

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

export interface InitialComposerSubmit {
  storageKey: string;
  text: string;
  attachmentIds: string[];
  take: () => boolean;
}

export interface ComposerSubmitRequest {
  storageKey: string;
  attachmentUrl: string;
  expiresAt: number;
}

const DEFAULT_SUBMIT_TTL_MS = 15_000;
const pendingSubmitRequests = new Map<string, ComposerSubmitRequest & { owner: DataOwnerGeneration }>();
const submitRequestHandlers = new Map<string, Set<() => void>>();

export function requestComposerSubmit(
  request: Omit<ComposerSubmitRequest, 'expiresAt'>,
  ttlMs = DEFAULT_SUBMIT_TTL_MS,
): void {
  pendingSubmitRequests.set(request.storageKey, { ...request, expiresAt: Date.now() + ttlMs, owner: getDataOwnerGeneration() });
  for (const handler of submitRequestHandlers.get(request.storageKey) ?? []) handler();
}

export function peekComposerSubmitRequest(storageKey: string): ComposerSubmitRequest | null {
  const request = pendingSubmitRequests.get(storageKey);
  if (!request) return null;
  if (request.expiresAt <= Date.now() || !isDataOwnerGenerationCurrent(request.owner)) {
    pendingSubmitRequests.delete(storageKey);
    return null;
  }
  return request;
}

export function takeComposerSubmitRequest(storageKey: string): ComposerSubmitRequest | null {
  const request = peekComposerSubmitRequest(storageKey);
  pendingSubmitRequests.delete(storageKey);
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
