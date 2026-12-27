import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { packRecoveryRecord, readRecoveryAttachmentDevices, savedRecoveryItem, unpackRecoveryRecord, type RecoveryAttachmentDevices } from './directAttachmentDevices.js';
import { isRestorableQueuedMessage } from '../localDb/agentInputQueueSnapshots.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { readSavedChildTaskFailureKind, type ChildTaskTerminalFailureKind } from './childTaskFailureReceiptCore.js';

export { USAGE_LIMIT_WAITS_FILENAME } from './recoveryWaitFiles.js';

export interface UsageLimitRecoverySnapshot {
  kind: 'active-turn' | 'queue-head';
  item: AgentInputQueuedMessage;
  error: string;
  childTaskFailureKind?: ChildTaskTerminalFailureKind | null;
  batch?: { source: string; followers: AgentInputQueuedMessage[] };
}

function readRecoveryBatch(value: unknown): UsageLimitRecoverySnapshot['batch'] {
  const batch = value as { source?: unknown; followers?: unknown } | null | undefined;
  if (!batch || typeof batch.source !== 'string' || !batch.source || !Array.isArray(batch.followers)
    || batch.followers.length === 0 || batch.followers.length > 16
    || !batch.followers.every(member => isRestorableQueuedMessage(member) && !member.sharedTaskAuthor)) return undefined;
  return { source: batch.source,
    followers: (batch.followers as AgentInputQueuedMessage[]).map(member => savedRecoveryItem(member)) };
}

export interface SavedUsageLimitWait extends UsageLimitRecoverySnapshot {
  id: string;
  sessionId: string;
  resumeAt: number;
  attempts: number;
  groupQuota?: boolean;
  accountSwitch?: boolean;
  savedAt: number;
  route: string;
  attachmentDevices?: RecoveryAttachmentDevices;
}

export function createUsageLimitRecoveryStore(options: {
  filePath(): string;
  scopeKey(): string;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}) {
  const writes = new Set<Promise<unknown>>();
  function track<T>(write: Promise<T>): Promise<T> {
    writes.add(write);
    void write.then(() => writes.delete(write), () => writes.delete(write));
    return write;
  }
  const file = createOverrideSettingsFile<{ waits: Record<string, SavedUsageLimitWait> }>({
    ...options,
    label: 'usage-limit-recovery',
    defaults: { waits: {} },
    maxBytes: 16 * 1024 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    normalize(raw) {
      const source = (raw as { waits?: unknown } | null)?.waits;
      const waits: Record<string, SavedUsageLimitWait> = {};
      if (source && typeof source === 'object' && !Array.isArray(source)) {
        for (const [sid, value] of Object.entries(source)) {
          const v = value as SavedUsageLimitWait | null;
          if (!v || v.sessionId !== sid || typeof v.id !== 'string' || !v.id ||
            !['active-turn', 'queue-head'].includes(v.kind) || typeof v.error !== 'string' ||
            typeof v.route !== 'string' || !Number.isFinite(v.resumeAt) || v.resumeAt <= 0 ||
            !Number.isFinite(v.savedAt) || !Number.isInteger(v.attempts) || v.attempts < 0 ||
            !isRestorableQueuedMessage(v.item) || v.item.sharedTaskAuthor) continue;
          const { batch: rawBatch, childTaskFailureKind: rawFailureKind, attachmentDevices: rawDevices, ...wait } = v;
          const attachmentDevices = readRecoveryAttachmentDevices(rawDevices);
          const batch = v.kind === 'active-turn' ? readRecoveryBatch(rawBatch) : undefined;
          const childTaskFailureKind = readSavedChildTaskFailureKind(rawFailureKind);
          Object.defineProperty(waits, sid, { enumerable: true, configurable: true, writable: true,
            value: { ...wait, item: savedRecoveryItem(v.item), ...(batch ? { batch } : {}),
              ...(attachmentDevices ? { attachmentDevices } : {}),
              ...(childTaskFailureKind !== undefined ? { childTaskFailureKind } : {}) } });
        }
      }
      return { waits };
    },
  });
  return {
    async flush() { await Promise.all([...writes]); },
    readAll() { file.invalidateIfChanged(); return Object.values(file.read().waits).map(unpackRecoveryRecord); },
    readAllStrict() { return Object.values(file.readStrict().waits).map(unpackRecoveryRecord); },
    blocksStartupQueueResume(sessionId: string): boolean {
      file.invalidateIfChanged();
      return file.isUnreadable() || Object.hasOwn(file.read().waits, sessionId);
    },
    async save(value: SavedUsageLimitWait, isCurrent = () => true): Promise<boolean> {
      let saved = false;
      await track(file.updateAtomic(current => {
        if (!isCurrent()) return { waits: current.value.waits };
        saved = true;
        return { waits: { ...current.value.waits,
          [value.sessionId]: packRecoveryRecord(value),
        } };
      }));
      return saved;
    },
    async take(sessionId: string, id: string, assertWritable?: () => void): Promise<boolean> {
      let taken = false;
      await track(file.updateAtomic(current => {
        const waits = { ...current.value.waits };
        if (waits[sessionId]?.id !== id) return null;
        delete waits[sessionId];
        taken = true;
        return { waits };
      }, { assertWritable }));
      return taken;
    },
  };
}
