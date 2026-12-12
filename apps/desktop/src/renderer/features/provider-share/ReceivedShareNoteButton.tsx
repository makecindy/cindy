import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import type { DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ProviderShareNoteDialog } from './ProviderShareMemberNoteDialog';
import { loadReceivedShareNote, saveReceivedShareNote, useReceivedShareNotes } from './receivedShareNotes';

export function ReceivedShareNoteButton({ owner, shareId }: {
  owner: DataOwnerGeneration;
  shareId: string;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const note = useReceivedShareNotes().get(shareId);
  const label = t(note ? 'providerShare.manage.memberNote.edit' : 'providerShare.manage.memberNote.add');
  return (
    <>
      <Button variant="secondary" size="sm" ref={trigger} onClick={() => {
        void loadReceivedShareNote(owner, shareId).then(setDraft).catch(() => toast.error(t('providerShare.manage.memberNote.saveFailed')));
      }}>
        {label}
      </Button>
      {draft !== null && (
        <ProviderShareNoteDialog
          title={label}
          initialNote={draft}
          returnFocusTo={trigger.current}
          onClose={() => setDraft(null)}
          onSaved={() => setDraft(null)}
          saveNote={(value) => saveReceivedShareNote(owner, shareId, value)}
        />
      )}
    </>
  );
}
