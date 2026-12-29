import AsyncStorage from "@react-native-async-storage/async-storage";
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import {
  createDurableOutbox,
  isDurableOutboxSettled,
  isDurableOutboxUnsent,
  needsHostCreation,
  type DurableOutboxRecord,
  type DurableOutboxStore,
} from "./durableOutbox";
import { clearAllOutboxFiles, durableOutboxUploadUri, removeOutboxFiles } from "./durableOutboxFiles";
import { cancelAdoptedInFlightUploads, cancelAllAdoptedInFlightUploads } from "./inFlightUploadAdoption";
import { cancelNativeBackgroundUpload, listActiveNativeBackgroundUploadIds } from "./nativeBackgroundUpload";
import { buildAttachmentOssRef } from './attachmentOssRef';
import { outboxItemAttachments, type MobileOutboxItem } from "./sessionOutbox";
import { discardMobileUploadedAttachment } from "./mobileAttachmentUpload";
import type { RemoteSerializedAttachment } from "./types";
import { readDetachedComposerSend, reconcileCommittedComposerDraft } from './composerDraftStore';
import { withAsyncStorageFullRecovery } from './asyncStorageFull';
import { migrateLegacySessionMessageCache } from './mobileSessionMessageCache';
import { cancelledCreationDraft } from './cancelledCreationDraft';

const outboxStorage = withAsyncStorageFullRecovery(AsyncStorage, migrateLegacySessionMessageCache);
export const mobileDurableOutbox = createDurableOutbox(outboxStorage, async (record, guard) => {
  if (!record.draftHandoff) return;
  const owner = getMobileAuthOwner();
  const check = () => {
    guard();
    if (owner.accountKey !== record.accountId || !isMobileAuthOwnerCurrent(owner)) {
      throw new Error('OUTBOX_OWNER_CHANGED');
    }
  };
  await reconcileCommittedComposerDraft(
    record.item.sessionId, record.draftHandoff, check, record.draftHandoff.detached ? record.item.clientId : undefined,
  );
});

export async function suspendCreationDraftForCleanup(record: { sessionId: string; deviceId: string }): Promise<void> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  guard();
  await mobileDurableOutbox.activate(owner.accountKey);
  guard();
  for (const draft of getCurrentMobileOutboxRecords().filter(r =>
    r.deviceId === record.deviceId && r.item.sessionId === record.sessionId && r.creation)) {
    guard();
    cancelledCreationDraft(draft);
    if (!draft.suspended) await mobileDurableOutbox.update(draft, { suspended: true });
  }
  guard();
}

export async function persistCancelledCreationDraft(record: { sessionId: string; deviceId: string; originalWorkingDir?: string }): Promise<void> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  guard();
  await mobileDurableOutbox.activate(owner.accountKey);
  guard();
  const drafts = mobileDurableOutbox.getSnapshot().filter((r) =>
    r.deviceId === record.deviceId && r.item.sessionId === record.sessionId && r.creation);
  for (const draft of drafts) {
    guard();
    const next = record.originalWorkingDir !== undefined
      ? { ...draft, creation: { ...draft.creation!, originalWorkingDir: record.originalWorkingDir } }
      : draft;
    await mobileDurableOutbox.update(draft, cancelledCreationDraft(next));
  }
  guard();
}
export async function reconcileMobileOutboxDrafts(sessionId: string, deviceId: string | null | undefined, recoveryError: string): Promise<number | undefined> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  if (!owner.accountKey) return;
  await mobileDurableOutbox.activate(owner.accountKey);
  guard();
  await mobileDurableOutbox.reconcileDrafts(sessionId);
  if (!deviceId) return;
  const recovery = await readDetachedComposerSend(sessionId, owner.accountKey, deviceId, guard);
  guard();
  if (recovery) mobileDurableOutbox.restoreLocalSave(recovery, recoveryError);
  return recovery?.createdAt;
}

export async function cancelSideChatOutboxRecords(sessionId: string, deviceId: string): Promise<void> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  guard();
  await mobileDurableOutbox.activate(owner.accountKey);
  guard();
  const matches = (record: DurableOutboxRecord) =>
    !record.chat && record.deviceId === deviceId && record.item.sessionId === sessionId;
  const records = getCurrentMobileOutboxRecords().filter(matches);
  for (const record of records) {
    await mobileDurableOutbox.cancelPending(record, current => {
      guard();
      if (isDurableOutboxSettled(current) || current.historyConfirmed) return 'keep';
      if (current.cancelRequested && !record.cancelRequested && isDurableOutboxUnsent(current)) return 'keep';
      if (current.state === 'queued' || current.state === 'failed'
        || (current.state === 'confirming' && current.cancelRequested)) return 'settle';
      return 'keep';
    });
    guard();
  }
}
export async function cleanupOutboxResources(
  record: DurableOutboxRecord,
  owner: MobileAuthOwnerGeneration,
  getToken: () => Promise<string | null>,
  cancelled: boolean,
): Promise<void> {
  if (cancelled) {
    cancelAdoptedInFlightUploads(record);
    for (const upload of record.uploads) {
      const transfer = upload.pendingTransfer;
      if (transfer) {
        const cancellingTransfer = cancelNativeBackgroundUpload(transfer.transferId);
        if (transfer.kind === 'oss' && typeof transfer.key === 'string' && transfer.key && record.accountId === owner.accountKey) {
          const path = buildAttachmentOssRef({ ossKey: transfer.key, mimeType: transfer.mimeType });
          void cancellingTransfer.then(() => discardMobileUploadedAttachment({ path }, { getToken: async () => {
            if (!isMobileAuthOwnerCurrent(owner)) return null;
            const token = await getToken();
            return isMobileAuthOwnerCurrent(owner) ? token : null;
          } }));
        }
      }
    }
  }
  try {
    await removeOutboxFiles(record);
  } finally {
    if (cancelled) discardOutboxUploads(record, owner, getToken);
  }
}
export async function clearAllMobileDurableOutbox(): Promise<void> {
  cancelAllAdoptedInFlightUploads();
  const transferIds = new Set<string>();
  const collectTransfers = (records: readonly DurableOutboxRecord[]) => {
    for (const record of records) {
      if (!Array.isArray(record.uploads)) continue;
      for (const upload of record.uploads) {
        const transferId = upload?.pendingTransfer?.transferId;
        if (typeof transferId === 'string' && transferId) transferIds.add(transferId);
      }
    }
  };
  collectTransfers(mobileDurableOutbox.getSnapshot());
  let cleared = false;
  await mobileDurableOutbox.clearAll(async (persistedRecords) => {
    cleared = true;
    cancelAllAdoptedInFlightUploads();
    collectTransfers(persistedRecords);
    const activeIds = await listActiveNativeBackgroundUploadIds().catch(() => []);
    for (const transferId of activeIds) {
      if (transferId) transferIds.add(transferId);
    }
    await Promise.all(
      [...transferIds].map((transferId) =>
        cancelNativeBackgroundUpload(transferId).catch(() => undefined),
      ),
    );
  });
  if (cleared && !mobileDurableOutbox.getAccountId()) {
    await clearAllOutboxFiles().catch(() => undefined);
  }
}
export function getCurrentMobileOutboxRecords(): readonly DurableOutboxRecord[] {
  const key = getMobileAuthOwner().accountKey;
  return mobileDurableOutbox.getSnapshot().filter((record) => record.accountId === key && !isDurableOutboxSettled(record));
}
export function discardOutboxUploads(
  record: DurableOutboxRecord,
  owner: MobileAuthOwnerGeneration,
  getToken: () => Promise<string | null>,
  attachments: readonly RemoteSerializedAttachment[] = outboxItemAttachments(record.item),
): void {
  if (record.accountId !== owner.accountKey) return;
  for (const attachment of attachments) {
    discardMobileUploadedAttachment(attachment, { getToken: async () => {
      if (!isMobileAuthOwnerCurrent(owner)) return null;
      const token = await getToken();
      return isMobileAuthOwnerCurrent(owner) ? token : null;
    } });
  }
}
export function durableOutboxDisplayItem(
  record: DurableOutboxRecord,
): MobileOutboxItem {
  return {
    ...record.item,
    phase:
      record.state === "failed"
        ? "failed"
        : record.state === "sending" ||
            record.state === "confirming" ||
            record.state === "host-owned"
          ? "dispatching"
          : "uploading",
    enqueueError: record.error ?? null,
    ...(record.failedUploadSlot !== undefined ? { failedUploadSlot: record.failedUploadSlot } : {}),
    slotMeta: record.item.slotMeta.map((meta, slot) => {
      const upload = record.uploads.find((u) => u.slot === slot);
      return upload
        ? { ...meta, previewUri: durableOutboxUploadUri(record, upload) }
        : meta;
    }),
  };
}

const creationHolds = new Map<string, number>();
export function holdDurableOutboxCreation(sessionId: string): () => void {
  creationHolds.set(sessionId, (creationHolds.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (creationHolds.get(sessionId) ?? 1) - 1;
    if (count) creationHolds.set(sessionId, count);
    else creationHolds.delete(sessionId);
  };
}
export function isDurableOutboxCreationHeld(sessionId: string): boolean {
  return creationHolds.has(sessionId);
}

export interface SubmittedDialogueTarget {
  accountId: string;
  deviceId: string;
  sessionId: string;
  clientId: string;
}

const RETRACT_INITIAL_RETRY_MS = 500;
const RETRACT_MAX_RETRY_MS = 5_000;
const activeDialogueRetractions = new Map<string, () => void>();

const dialogueRetractionKey = (target: SubmittedDialogueTarget): string =>
  JSON.stringify([target.accountId, target.deviceId, target.sessionId, target.clientId]);

async function tryRetractSubmittedDialogueOnce(
  target: SubmittedDialogueTarget,
  store: DurableOutboxStore,
): Promise<boolean> {
  if (store.getAccountId() !== target.accountId) return false;
  try {
    await store.ready();
  } catch {
    return false;
  }
  if (store.getAccountId() !== target.accountId) return false;
  const find = () =>
    store.getSnapshot().find(
      (record) =>
        record.accountId === target.accountId &&
        record.deviceId === target.deviceId &&
        record.item.sessionId === target.sessionId &&
        record.item.clientId === target.clientId &&
        needsHostCreation(record),
    );
  const current = find();
  if (!current) return true;
  try {
    await store.remove(current);
    if (current.uploads.length > 0) {
      void removeOutboxFiles(current).catch(() => undefined);
    }
    return true;
  } catch {
  }
  if (store.getAccountId() !== target.accountId) return false;
  const latest = find();
  if (!latest) return true;
  try {
    await store.update(latest, {
      suspended: true,
      state: "host-owned",
      cleanupOutcome: "cancelled",
      cancelRequested: true,
      error: undefined,
      creation: { ...latest.creation!, needsHostCreation: undefined, cancelled: true },
    });
    return true;
  } catch {
    return false;
  }
}

export async function retractSubmittedDialogueCreation(
  target: SubmittedDialogueTarget,
  options?: {
    store?: DurableOutboxStore;
    holdCreation?: (sessionId: string) => () => void;
    initialRetryMs?: number;
    maxRetryMs?: number;
  },
): Promise<boolean> {
  const store = options?.store ?? mobileDurableOutbox;
  const holdCreation = options?.holdCreation ?? holdDurableOutboxCreation;
  const key = dialogueRetractionKey(target);

  if (activeDialogueRetractions.has(key)) return false;
  if (await tryRetractSubmittedDialogueOnce(target, store)) return true;
  if (activeDialogueRetractions.has(key)) return false;

  const releaseHold = holdCreation(target.sessionId);
  const initialDelay = options?.initialRetryMs ?? RETRACT_INITIAL_RETRY_MS;
  const maxDelay = options?.maxRetryMs ?? RETRACT_MAX_RETRY_MS;
  let delayMs = initialDelay;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerun = false;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unsubscribe();
    activeDialogueRetractions.delete(key);
    releaseHold();
  };

  const scheduleRetry = () => {
    if (done || timer !== null || store.getAccountId() !== target.accountId) return;
    const wait = delayMs;
    delayMs = Math.min(maxDelay, delayMs * 2);
    timer = setTimeout(() => {
      timer = null;
      void attempt();
    }, wait);
  };

  const attempt = async () => {
    if (done) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        if (done) return;
        if (store.getAccountId() !== target.accountId) {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          return;
        }
        if (await tryRetractSubmittedDialogueOnce(target, store)) {
          finish();
          return;
        }
      } while (rerun && !done);
      scheduleRetry();
    } finally {
      running = false;
    }
  };

  const unsubscribe = store.subscribe(() => {
    if (done) return;
    if (store.getAccountId() === target.accountId) {
      delayMs = initialDelay;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      queueMicrotask(() => {
        if (!done) void attempt();
      });
    } else if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });

  activeDialogueRetractions.set(key, finish);
  if (store.getAccountId() === target.accountId) {
    scheduleRetry();
  }
  return false;
}
