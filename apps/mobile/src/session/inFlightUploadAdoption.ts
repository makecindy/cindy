import type { DurableOutboxRecord } from './durableOutbox';
import type { RemoteSerializedAttachment } from './types';

export interface AdoptedInFlightUpload {
  promise: Promise<RemoteSerializedAttachment>;
  abort(): void;
  discard(attachment: RemoteSerializedAttachment): void;
}

interface RegisteredEntry {
  entry: AdoptedInFlightUpload;
  prefix: string;
  timer: ReturnType<typeof setTimeout>;
  resolved?: RemoteSerializedAttachment;
  cancelClaim?: () => void;
}

const ADOPTION_TTL_MS = 5 * 60_000;
const registry = new Map<string, RegisteredEntry>();

export function outboxUploadAdoptionPrefix(
  record: Pick<DurableOutboxRecord, 'accountId' | 'deviceId' | 'item'>,
): string {
  return JSON.stringify([record.accountId, record.deviceId, record.item.sessionId, record.item.clientId]);
}

export function outboxUploadAdoptionKey(
  record: Pick<DurableOutboxRecord, 'accountId' | 'deviceId' | 'item' | 'uploads'>,
  slot: number,
): string {
  const retainedFile = record.uploads.find(upload => upload.slot === slot)?.fileName;
  return JSON.stringify([record.accountId, record.deviceId, record.item.sessionId, record.item.clientId, slot, retainedFile]);
}

export function registerAdoptedInFlightUpload(
  key: string,
  prefix: string,
  entry: AdoptedInFlightUpload,
): void {
  cancelAdoptedInFlightUpload(key);
  const record: RegisteredEntry = {
    entry,
    prefix,
    timer: setTimeout(() => {
      if (registry.get(key) !== record) return;
      cancelAdoptedInFlightUpload(key);
    }, ADOPTION_TTL_MS),
  };
  registry.set(key, record);
  void entry.promise.then(
    (attachment) => {
      if (registry.get(key) === record) {
        record.resolved = attachment;
      }
    },
    () => undefined,
  );
}

export function claimAdoptedInFlightUpload(key: string): AdoptedInFlightUpload | null {
  const record = registry.get(key);
  if (!record || record.cancelClaim) return null;
  clearTimeout(record.timer);
  const cancellation = new Error('UPLOAD_CANCELLED');
  let aborted = false;
  const cancelled = new Promise<never>((_, reject) => {
    record.cancelClaim = () => {
      aborted = true;
      reject(cancellation);
    };
  });
  const promise = Promise.race([record.entry.promise, cancelled])
    .then((result) => {
      if (aborted) throw cancellation;
      return result;
    })
    .finally(() => {
      if (registry.get(key) === record) registry.delete(key);
    });
  return {
    promise,
    abort: () => {
      if (registry.get(key) === record) cancelAdoptedInFlightUpload(key);
    },
    discard: record.entry.discard,
  };
}

export function cancelAdoptedInFlightUpload(key: string): void {
  const record = registry.get(key);
  if (!record) return;
  registry.delete(key);
  clearTimeout(record.timer);
  record.cancelClaim?.();
  if (record.resolved) {
    record.entry.discard(record.resolved);
  } else {
    record.entry.abort();
    void record.entry.promise.then((late) => record.entry.discard(late), () => undefined);
  }
}

export function cancelAdoptedInFlightUploads(
  record: Pick<DurableOutboxRecord, 'accountId' | 'deviceId' | 'item'>,
): void {
  const prefix = outboxUploadAdoptionPrefix(record);
  for (const [key, entry] of registry) {
    if (entry.prefix === prefix) {
      cancelAdoptedInFlightUpload(key);
    }
  }
}

export function cancelAllAdoptedInFlightUploads(): void {
  for (const key of [...registry.keys()]) {
    cancelAdoptedInFlightUpload(key);
  }
}

export function clearAdoptedInFlightUploadsForTests(): void {
  cancelAllAdoptedInFlightUploads();
}
