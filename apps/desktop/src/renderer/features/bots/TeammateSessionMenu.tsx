import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { SessionRenameInput } from '@/features/cc-agent/SessionRenameInput';
import { SessionTaskMenuBody } from '@/features/cc-agent/sidebar/SearchResultTaskMenu';
import { useRegisteredSessionMenuActions } from '@/features/cc-agent/sidebar/sessionMenuActionsStore';
import type { SearchResultTaskMenuActions } from '@/features/cc-agent/sidebar/searchResultTaskMenuModel';

type Props = Omit<ComponentProps<typeof SessionTaskMenuBody>,
  'actions' | 'isLiveInStore' | 'onOutOfWindowPatch' | 'onStartRename' | 'teammateTask'> & {
  fallbackAction: SearchResultTaskMenuActions['onAction'];
  onStartRename?: () => void;
};

export function TeammateSessionMenu({ fallbackAction, onStartRename, ...props }: Props) {
  const { t } = useTranslation();
  const actions = useRegisteredSessionMenuActions();
  const [renameValue, setRenameValue] = useState<string | null>(null);
  const renameCommitted = useRef(false);
  const { session, returnFocus } = props;
  const finishRename = (value?: string) => {
    if (renameCommitted.current) return;
    renameCommitted.current = true;
    setRenameValue(null);
    const title = value?.trim();
    if (title && title !== session.title?.trim()) void actions?.onRename(session.id, title, session);
  };
  return (
    <>
      <SessionTaskMenuBody
        {...props}
        teammateTask
        isLiveInStore
        actions={actions ?? { onAction: fallbackAction }}
        onOutOfWindowPatch={() => {}}
        onStartRename={onStartRename ?? (() => {
          renameCommitted.current = false;
          setRenameValue(session.title ?? '');
        })}
      />
      {renameValue !== null && (
        <Dialog.Root open onOpenChange={(open) => { if (!open) finishRename(); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed left-1/2 top-1/2 z-modal w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 shadow-[shadow:var(--shadow-menu)]"
              onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}
            >
              <Dialog.Title className="mb-3 text-14 font-medium text-[var(--text-primary)]">
                {t('ccAgent.sidebar.sessionMenu.rename')}
              </Dialog.Title>
              <SessionRenameInput
                sessionId={session.id}
                value={renameValue}
                onValueChange={setRenameValue}
                onCancel={() => finishRename()}
                onCommit={finishRename}
                inputClassName="w-full"
              />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
