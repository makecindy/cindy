import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

export function LocallyHiddenChatGroupsDialog({ groups, onRestore, onClose }: {
  groups: readonly { id: string; name: string }[];
  onRestore(groupId: string): void;
  onClose(): void;
}) {
  const { t } = useTranslation();

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content onPointerDownOutside={event => event.preventDefault()} aria-describedby={undefined} className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col gap-4 p-5 outline-none">
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{t('bots.groupChat.lifecycle.locallyHiddenGroups')}</Dialog.Title>
          {!groups.length && (
            <p className="text-13 text-[var(--text-secondary)]">{t('bots.groupChat.lifecycle.locallyHiddenGroupsEmpty')}</p>
          )}
          {groups.length > 0 && (
            <ul className="min-h-0 overflow-auto">
              {groups.map(group => (
                <li key={group.id} className="flex items-center justify-between gap-3 py-1">
                  <span className="truncate text-13" title={group.name}>{group.name}</span>
                  <Button variant="secondary" aria-label={t('bots.list.unhideNamed', { name: group.name })}
                    onClick={() => onRestore(group.id)}>{t('bots.groupChat.lifecycle.unhide')}</Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <Dialog.Close asChild><Button variant="secondary">{t('commonUi.confirmDialog.cancel')}</Button></Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
