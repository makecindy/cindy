import { buildDraftWorkerInitialTask } from '@cindy/maker-shared/orca-team';
import { buildOrcaEnableOptions, type OrcaWorkerFormValue } from './orcaTeam';
import type { NewSessionDraft } from './newSession';
import { creationEditorAttachment } from './newSessionAttachmentUploads';
import { i18n } from '@/i18n';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { DurableOutboxRecord } from './durableOutbox';
import type { MobileLocalAttachmentUploadCandidate, PreparedOutboxAttachment } from './mobileLocalAttachmentUpload';
import { durableOutboxUploadUri, outboxAttachmentNeedsLocalBytes, removeRetainedOutboxFiles, retainOutboxFile } from './durableOutboxFiles';
import { getCurrentMobileOutboxRecords, mobileDurableOutbox } from './mobileDurableOutbox';

export type NewSessionDraftEdit = Partial<Pick<NewSessionDraft, 'firstMessage' | 'selectedSkill'>> & {
  collabDraft?: OrcaWorkerFormValue | null;
  removeAttachmentId?: string;
};

export async function persistNewSessionDraftEdit(
  record: DurableOutboxRecord,
  edit: NewSessionDraftEdit,
  removedIds: readonly string[] = [],
): Promise<DurableOutboxRecord | null> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (owner.accountKey !== record.accountId || !isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  guard();
  let removed: DurableOutboxRecord | undefined;
  const saved = await mobileDurableOutbox.editCreationDraft(record, current => {
    guard();
    const slots = current.item.attachmentSlots.map((attachment, slot) => ({ attachment, slot }))
      .filter(({ slot }) => {
        const file = creationEditorAttachment(current, slot);
        return file && file.id !== edit.removeAttachmentId && !removedIds.includes(file.id);
      });
    const creation = current.creation!;
    const firstMessage = edit.firstMessage ?? creation.draft.firstMessage;
    const uploads = current.uploads.filter(upload => slots.some(({ slot }) => slot === upload.slot));
    removed = { ...current, uploads: current.uploads.filter(upload => !uploads.includes(upload)) };
    const collabDraft = edit.collabDraft === undefined ? creation.collabDraft : edit.collabDraft;
    if (!firstMessage.trim() && !slots.length && !collabDraft) return null;
    let orcaEnable = creation.orcaEnable;
    if (orcaEnable && !creation.collabApplied) {
      const delegateTask = buildDraftWorkerInitialTask(collabDraft?.initialTask, firstMessage);
      if (edit.collabDraft !== undefined) {
        orcaEnable = collabDraft ? buildOrcaEnableOptions(collabDraft, delegateTask) : undefined;
      } else if (collabDraft && edit.firstMessage !== undefined) {
        orcaEnable = { ...orcaEnable, delegateTask };
      }
    }
    return {
      ...current,
      creation: {
        ...creation,
        collabDraft,
        orcaEnable,
        draft: {
          ...creation.draft,
          firstMessage,
          ...(edit.selectedSkill !== undefined ? { selectedSkill: edit.selectedSkill } : {}),
        },
      },
      uploads: uploads.map(upload => ({ ...upload, slot: slots.findIndex(({ slot }) => slot === upload.slot) })),
      item: { ...current.item, text: firstMessage,
        attachmentSlots: slots.map(({ attachment }) => attachment),
        slotMeta: slots.map(({ slot }) => current.item.slotMeta[slot]),
        slotByLocalId: {}, waitingIds: [], failedIds: [],
        agentReferences: [], pastedTextRanges: [], slashCommandRanges: [], quotesEncoded: false,
      },
    };
  });
  if (removed?.uploads.length) await removeRetainedOutboxFiles(removed).catch(() => undefined);
  return saved;
}

export async function persistNewSessionCreationDraft({ record, recovering, getUploadedSource, pendingSources = [], isCurrent }: {
  record: DurableOutboxRecord;
  recovering: DurableOutboxRecord | null | undefined;
  getUploadedSource: (id: string) => MobileLocalAttachmentUploadCandidate | undefined;
  pendingSources?: readonly PreparedOutboxAttachment[];
  isCurrent: () => boolean;
}): Promise<DurableOutboxRecord | null> {
  let saved: DurableOutboxRecord = {
    ...record,
    timelineAnchor: record.timelineAnchor ?? { firstInSession: true },
    refreshUploads: !!recovering,
    uploads: [],
  };
  let committed = false;
  try {
    for (let slot = 0; slot < saved.item.attachmentSlots.length; slot++) {
      const attachment = saved.item.attachmentSlots[slot];
      if (!attachment) {
        const pending = pendingSources.find(source => saved.item.slotByLocalId[source.localId] === slot);
        if (!pending) throw new Error(i18n.t('session.screen.attachmentsNotCarriedBack', { count: 1 }));
        saved.uploads.push(await retainOutboxFile(saved, slot, pending.source));
        continue;
      }
      const source = getUploadedSource(attachment.id);
      const oldSlot = recovering?.item.attachmentSlots.findIndex((_, slot) => creationEditorAttachment(recovering, slot)?.id === attachment.id);
      const oldUpload = recovering?.uploads.find(u => u.slot === oldSlot);
      if (source) saved.uploads.push(await retainOutboxFile(saved, slot, source));
      else if (recovering && oldUpload) saved.uploads.push(await retainOutboxFile(saved, slot, {
        ...oldUpload, uri: durableOutboxUploadUri(recovering, oldUpload),
      }));
      else if (attachment.path.startsWith('file://') || outboxAttachmentNeedsLocalBytes(attachment)) {
        throw new Error(i18n.t('session.screen.attachmentsNotCarriedBack', { count: 1 }));
      }
    }
    if (!isCurrent()) return null;
    if (recovering) {
      const latest = getCurrentMobileOutboxRecords().find(r => r.item.clientId === saved.item.clientId
        && r.item.sessionId === recovering.item.sessionId);
      if (latest !== recovering || latest.prepared) throw new Error('OUTBOX_STALE_WRITE');
      saved = await mobileDurableOutbox.update(latest, saved);
    } else await mobileDurableOutbox.add(saved);
    committed = true;
    return saved;
  } finally {
    if (!committed) await removeRetainedOutboxFiles(saved).catch(() => undefined);
  }
}
