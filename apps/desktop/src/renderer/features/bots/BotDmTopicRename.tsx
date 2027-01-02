import { useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { useDmTopicPinWriter, useTopicWriteBlocked } from './dmTopicActions';
import { useDmTopicPins } from './dmTopicPin';
import { DM_TOPIC_TITLE_MAX_CHARS, renameDmTopic, useListedDmTopics } from './dmTopicTitle';
import { SessionRenameDialog } from './SessionRenameDialog';
import { useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';

const log = createLogger('BotDmTopicRename');

export interface DmTopicPinControls {
  pins: ReadonlyMap<string, string>;
  pinDisabled: boolean;
  onTogglePin: (sessionId: string, pinned: boolean) => void;
}

export function BotDmTopicRename<T extends { sessionId: string; title: string }>({ topics: listed, deviceId, archive, children }: {
  topics: readonly T[];
  deviceId?: string;
  archive?: {
    disabled: (topic: T) => boolean;
    isArchived: (topic: T) => boolean;
    setArchived: (topic: T, archived: boolean) => boolean;
  };
  children: (topics: readonly T[], pinControls: DmTopicPinControls) => ReactNode;
}) {
  const { t } = useTranslation();
  const topics = useListedDmTopics(listed, deviceId);
  const pins = useDmTopicPins(useMemo(() => listed.map((topic) => topic.sessionId), [listed]), deviceId);
  const writeBlocked = useTopicWriteBlocked(deviceId);
  const writePin = useDmTopicPinWriter(deviceId);
  const rowRef = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; open: boolean } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const selected = topics.find((topic) => topic.sessionId === selectedId);
  if (renaming && !selected) setRenaming(false);
  const menuOpen = Boolean(menu?.open && selected);
  const pointerGuard = useTeammateMenuPointerGuard(menuOpen ? menu : null);
  const returnFocus = () => {
    if (document.activeElement === document.body) rowRef.current?.focus({ preventScroll: true });
  };
  const openMenu = (event: MouseEvent) => {
    const row = (event.target as Element).closest('[data-topic-row]')?.querySelector<HTMLElement>('[data-topic-session]');
    if (!row || !event.currentTarget.contains(row)) return;
    event.preventDefault();
    event.stopPropagation();
    rowRef.current = row;
    setSelectedId(row.dataset.topicSession ?? null);
    setMenu({ x: event.clientX, y: event.clientY, open: true });
  };
  const rename = (sessionId: string, title: string) => {
    if (writeBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void renameDmTopic({ sessionId, deviceId, title }).catch((error) => {
      log.error('[topic rename]', error);
      toast.error(t('ccAgent.sidebar.renameFailed'));
    });
  };
  return (
    <>
      <div className="contents" onContextMenu={openMenu}>{children(topics, { pins, pinDisabled: writeBlocked, onTogglePin: writePin })}</div>
      {menu && (
        <DropdownMenu open={menuOpen} onOpenChange={(open) => { if (!open) setMenu({ ...menu, open: false }); }}>
          <DropdownMenuFixedAnchor x={menu.x} y={menu.y} />
          <DropdownMenuContent
            align="start"
            {...pointerGuard}
            onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}
          >
            <DropdownMenuItem
              className={MENU_ITEM_CLASS}
              disabled={writeBlocked}
              onSelect={() => { if (selected) writePin(selected.sessionId, !pins.has(selected.sessionId)); }}
            >
              {t(selected && pins.has(selected.sessionId) ? 'ccAgent.sidebar.sessionMenu.unpin' : 'ccAgent.sidebar.sessionMenu.pin')}
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={writeBlocked} onSelect={() => setRenaming(true)}>
              {t('ccAgent.sidebar.sessionMenu.rename')}
            </DropdownMenuItem>
            {archive && selected && (
              <DropdownMenuItem
                className={MENU_ITEM_CLASS}
                disabled={writeBlocked || archive.disabled(selected)}
                onSelect={() => {
                  const restore = archive.isArchived(selected);
                  if (!archive.setArchived(selected, !restore)) {
                    toast.error(t(restore ? 'ccAgent.sidebar.unarchiveFailed' : 'ccAgent.sidebar.archiveFailed'));
                  }
                }}
              >
                {t(archive.isArchived(selected) ? 'ccAgent.sidebar.sessionMenu.unarchive' : 'ccAgent.sidebar.sessionMenu.archived')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {selected && (
        <SessionRenameDialog
          key={selected.sessionId}
          open={renaming}
          sessionId={selected.sessionId}
          title={selected.title}
          allowAiRename={false}
          maxLength={DM_TOPIC_TITLE_MAX_CHARS}
          onClose={() => setRenaming(false)}
          onRename={(title) => rename(selected.sessionId, title)}
          returnFocus={returnFocus}
        />
      )}
    </>
  );
}
