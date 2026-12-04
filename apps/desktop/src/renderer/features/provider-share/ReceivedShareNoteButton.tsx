import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import type { DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ProviderShareNoteDialog } from './ProviderShareMemberNoteDialog';
import { readReceivedShareNote, saveReceivedShareNote } from './receivedShareNotes';

export function ReceivedShareNoteButton({ owner, shareId }: {
  owner: DataOwnerGeneration;
  shareId: string;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const note = readReceivedShareNote(owner.dataOwnerId, shareId);
  const label = t(note ? 'providerShare.manage.memberNote.edit' : 'providerShare.manage.memberNote.add');
  return (
    <>
      <Button variant="secondary" size="sm" ref={trigger} onClick={() => setEditing(true)}>
        {label}
      </Button>
      {editing && (
        <ProviderShareNoteDialog
          title={label}
          initialNote={note}
          returnFocusTo={trigger.current}
          onClose={() => setEditing(false)}
          onSaved={() => setEditing(false)}
          saveNote={(value) => saveReceivedShareNote(owner, shareId, value)}
        />
      )}
    </>
  );
}
