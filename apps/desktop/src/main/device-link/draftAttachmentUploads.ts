import { COMPOSER_DRAFT_MUTATE_CHANNEL, DeviceLinkError, isInFlightDeviceLinkError } from '@cindy/device-link';

export interface DraftAttachmentRequest {
  op: 'addAttachment' | 'removeAttachment';
  sessionKey: string;
  attachmentId: string;
}

export function readDraftAttachmentRequest(channel: unknown, args: unknown): DraftAttachmentRequest | null {
  if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL || !Array.isArray(args)) return null;
  const mutation = args[0] as {
    op?: unknown; sessionKey?: unknown; attachmentId?: unknown; attachment?: { id?: unknown } | null;
  } | null | undefined;
  if (mutation?.op !== 'addAttachment' && mutation?.op !== 'removeAttachment') return null;
  const attachmentId = mutation.op === 'addAttachment' ? mutation.attachment?.id : mutation.attachmentId;
  if (typeof mutation.sessionKey !== 'string' || typeof attachmentId !== 'string' || !attachmentId) return null;
  return { op: mutation.op, sessionKey: mutation.sessionKey, attachmentId };
}

const INTERRUPTED_CODES = new Set(['NOT_CONNECTED', 'LINK_NOT_OPEN', 'PEER_RESET']);

export function reportInterruptedAdd(error: unknown): never {
  if (error instanceof DeviceLinkError && isInFlightDeviceLinkError(error) && INTERRUPTED_CODES.has(error.code)) {
    const uncertain = new DeviceLinkError('INVOKE_TIMEOUT', error.message);
    uncertain.inFlight = true;
    throw uncertain;
  }
  throw error;
}

export function createDraftAttachmentUploads() {
  const active = new Map<string, Map<AbortController, Promise<unknown>>>();
  const removals = new Map<string, Set<{ superseded: boolean }>>();
  const cancel = (key: string): Promise<unknown> | null => {
    const uploads = active.get(key);
    if (!uploads) return null;
    for (const controller of uploads.keys()) controller.abort();
    return Promise.allSettled(uploads.values());
  };
  return {
    markAddSent(key: string): void {
      for (const removal of removals.get(key) ?? []) removal.superseded = true;
    },
    async remove<T>(key: string, forward: (isSuperseded: () => boolean, waited: boolean) => Promise<T>): Promise<T> {
      const removal = { superseded: false };
      const pending = removals.get(key) ?? new Set<{ superseded: boolean }>();
      removals.set(key, pending.add(removal));
      try {
        const stopped = cancel(key);
        if (stopped) await stopped;
        return await forward(() => removal.superseded, stopped !== null);
      } finally {
        pending.delete(removal);
        if (pending.size === 0 && removals.get(key) === pending) removals.delete(key);
      }
    },
    run<T>(key: string, upload: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const controller = new AbortController();
      const uploads = active.get(key) ?? new Map<AbortController, Promise<unknown>>();
      active.set(key, uploads);
      const work = upload(controller.signal).finally(() => {
        uploads.delete(controller);
        if (uploads.size === 0 && active.get(key) === uploads) active.delete(key);
      });
      uploads.set(controller, work);
      return work;
    },
  };
}
