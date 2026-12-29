import { remoteInputRefusal } from '@cindy/device-link';
import { composerDocumentFromSerializedMessage, composerDocumentProjectedText, reconcileComposerProjectedText, serializeComposerDocument } from './composerDocument';
import { isDurableOutboxUnsent, type DurableOutboxRecord } from './durableOutbox';
import { extractMobileSessionReferences } from './sessionReferences';

export function isMaintenanceDraft(record: DurableOutboxRecord): boolean {
  return record.state === 'failed' && !record.historyConfirmation && !record.cancelRequested
    && !record.suspended && isDurableOutboxUnsent(record)
    && remoteInputRefusal(record.error ?? '') === 'maintenanceRetry';
}

export function maintenanceDraftText(record: DurableOutboxRecord): string {
  return composerDocumentProjectedText(composerDocumentFromSerializedMessage(record.item.text, record.item));
}

export function editedMaintenanceDraft(record: DurableOutboxRecord, text: string,
  deviceForSession: Parameters<typeof extractMobileSessionReferences>[1]): Partial<DurableOutboxRecord> {
  if (!isMaintenanceDraft(record)) throw new Error('OUTBOX_STALE_WRITE');
  const before = composerDocumentFromSerializedMessage(record.item.text, record.item);
  const edited = serializeComposerDocument(reconcileComposerProjectedText(before, text, true));
  return {
    item: { ...record.item, ...edited, sessionRefs: extractMobileSessionReferences(edited.text, deviceForSession, record.item.sessionRefs) },
    prepared: undefined,
    template: undefined,
  };
}
