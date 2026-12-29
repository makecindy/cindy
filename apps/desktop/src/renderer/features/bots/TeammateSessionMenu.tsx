import { useState, type ComponentProps } from 'react';
import { SessionTaskMenuBody } from '@/features/cc-agent/sidebar/SearchResultTaskMenu';
import { useRegisteredSessionMenuActions } from '@/features/cc-agent/sidebar/sessionMenuActionsStore';
import type { SearchResultTaskMenuActions } from '@/features/cc-agent/sidebar/searchResultTaskMenuModel';
import { SessionRenameDialog } from './SessionRenameDialog';

type Props = Omit<ComponentProps<typeof SessionTaskMenuBody>,
  'actions' | 'isLiveInStore' | 'onOutOfWindowPatch' | 'onStartRename' | 'teammateTask'> & {
  fallbackAction: SearchResultTaskMenuActions['onAction'];
  onStartRename?: () => void;
};

export function TeammateSessionMenu({ fallbackAction, onStartRename, ...props }: Props) {
  const actions = useRegisteredSessionMenuActions();
  const [renaming, setRenaming] = useState(false);
  const { session, returnFocus } = props;
  return (
    <>
      <SessionTaskMenuBody
        {...props}
        teammateTask
        isLiveInStore
        actions={actions ?? { onAction: fallbackAction }}
        onOutOfWindowPatch={() => {}}
        onStartRename={onStartRename ?? (() => setRenaming(true))}
      />
      <SessionRenameDialog
        open={renaming}
        sessionId={session.id}
        title={session.title ?? ''}
        onClose={() => setRenaming(false)}
        onRename={(title) => void actions?.onRename(session.id, title, session)}
        returnFocus={returnFocus}
      />
    </>
  );
}
