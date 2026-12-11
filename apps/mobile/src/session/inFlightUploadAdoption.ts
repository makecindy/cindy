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
  settled: boolean;
}

const ADOPTION_TTL_MS = 5 * 60_000;
const registry = new Map<string, RegisteredEntry>();

export function outboxUploadAdoptionPrefix(
  record: Pick<DurableOutboxRecord, 'accountId' | 'deviceId' | 'item'>,
): string {
  return JSON.stringify([record.accountId, record.deviceId, record.item.sessionId, record.item.clientId]);
}

export function outboxUploadAdoptionKey(
  record: Pick<DurableOutboxRecord, 'accountId' | 'deviceId' | 'item'>,
  slot: number,
): string {
  return JSON.stringify([record.accountId, record.deviceId, record.item.sessionId, record.item.clientId, slot]);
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
    settled: false,
    timer: setTimeout(() => {
      if (registry.get(key) !== record) return;
      registry.delete(key);
      if (record.resolved) {
        entry.discard(record.resolved);
      } else {
        entry.abort();
      }
    }, ADOPTION_TTL_MS),
  };
  registry.set(key, record);
  void entry.promise.then(
    (attachment) => {
      record.settled = true;
      if (registry.get(key) === record) {
        record.resolved = attachment;
      }
    },
    () => {
      record.settled = true;
    },
  );
}

export function claimAdoptedInFlightUpload(key: string): AdoptedInFlightUpload | null {
  const record = registry.get(key);
  if (!record) return null;
  registry.delete(key);
  clearTimeout(record.timer);
  return record.entry;
}

export function cancelAdoptedInFlightUpload(key: string): void {
  const record = registry.get(key);
  if (!record) return;
  registry.delete(key);
  clearTimeout(record.timer);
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

export function clearAdoptedInFlightUploadsForTests(): void {
  for (const key of [...registry.keys()]) {
    cancelAdoptedInFlightUpload(key);
  }
}
