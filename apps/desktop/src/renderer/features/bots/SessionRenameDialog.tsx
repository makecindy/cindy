import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SessionRenameInput } from '@/features/cc-agent/SessionRenameInput';

interface SessionRenameDialogProps {
  open: boolean;
  sessionId: string;
  title: string;
  allowAiRename?: boolean;
  maxLength?: number;
  onClose: () => void;
  onRename: (title: string) => void;
}

function SessionRenameForm({ open, sessionId, title, allowAiRename, maxLength, onClose, onRename }: SessionRenameDialogProps) {
  const { t } = useTranslation();
  const [original] = useState(title);
  const [value, setValue] = useState(title);
  const commit = (raw: string) => {
    if (!open) return;
    onClose();
    const next = raw.trim();
    if (next && next !== original.trim()) onRename(next);
  };
  return (
    <>
      <SessionRenameInput
        sessionId={sessionId}
        value={value}
        onValueChange={setValue}
        onCancel={onClose}
        onCommit={commit}
        commitOnOutsideInteraction={false}
        allowAiRename={allowAiRename}
        maxLength={maxLength}
        inputClassName="w-full"
      />
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          {t('bots.cancel')}
        </Button>
        <Button type="button" variant="cta" size="sm" onClick={() => commit(value)}>
          {t('bots.save')}
        </Button>
      </div>
    </>
  );
}

export function SessionRenameDialog({ returnFocus, ...props }: SessionRenameDialogProps & { returnFocus: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog.Root open={props.open} onOpenChange={(next) => { if (!next) props.onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          className="modal-panel fixed left-1/2 top-1/2 z-modal w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 p-4 outline-none"
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) e.preventDefault();
          }}
          onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}
        >
          <Dialog.Title className="mb-3 text-14 font-medium text-[var(--text-primary)]">
            {t('ccAgent.sidebar.sessionMenu.rename')}
          </Dialog.Title>
          <SessionRenameForm {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
