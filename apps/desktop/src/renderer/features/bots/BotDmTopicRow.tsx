import { useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { DM_TOPIC_TITLE_MAX_CHARS, renameDmTopic, useListedDmTopicTitle } from './dmTopicTitle';
import { SessionRenameDialog } from './SessionRenameDialog';
import { useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';

const log = createLogger('BotDmTopicRow');

function useTopicWriteBlocked(deviceId?: string): boolean {
  const devices = useRemoteDevices();
  if (!deviceId) return false;
  return isSharedTaskPeer(deviceId)
    || devices.some((device) => device.deviceId === deviceId && !device.connected);
}

export function BotDmTopicRow({ sessionId, deviceId, title: listedTitle, updatedAt, onOpen }: {
  sessionId: string;
  deviceId?: string;
  title: string;
  updatedAt: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const title = useListedDmTopicTitle(sessionId, deviceId, listedTitle);
  const writeBlocked = useTopicWriteBlocked(deviceId);
  const rowRef = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; open: boolean } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const pointerGuard = useTeammateMenuPointerGuard(menu?.open ? menu : null);
  const returnFocus = () => {
    if (document.activeElement === document.body) rowRef.current?.focus({ preventScroll: true });
  };
  const closeMenu = () => setMenu((current) => current && { ...current, open: false });
  const rename = (next: string) => {
    if (writeBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void renameDmTopic({ sessionId, deviceId, title: next }).catch((error) => {
      log.error('[topic rename]', error);
      toast.error(t('ccAgent.sidebar.renameFailed'));
    });
  };
  return (
    <>
      <button ref={rowRef} type="button"
        className="block w-full rounded-lg px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenu({ x: event.clientX, y: event.clientY, open: true });
        }}>
        <span className="block truncate text-13 text-[var(--text-primary)]">{title || t('bots.groupChat.server.topic')}</span>
        <span className="text-12 text-[var(--text-secondary)]">{new Date(updatedAt).toLocaleDateString()}</span>
      </button>
      {menu && (
        <DropdownMenu open={menu.open} onOpenChange={(open) => { if (!open) closeMenu(); }}>
          <DropdownMenuFixedAnchor x={menu.x} y={menu.y} />
          <DropdownMenuContent
            align="start"
            {...pointerGuard}
            onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}
          >
            <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={writeBlocked} onSelect={() => setRenaming(true)}>
              {t('ccAgent.sidebar.sessionMenu.rename')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <SessionRenameDialog
        open={renaming}
        sessionId={sessionId}
        title={title}
        allowAiRename={false}
        maxLength={DM_TOPIC_TITLE_MAX_CHARS}
        onClose={() => setRenaming(false)}
        onRename={rename}
        returnFocus={returnFocus}
      />
    </>
  );
}
