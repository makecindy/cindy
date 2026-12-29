import { Bell } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useLocalUnreadSource } from '@/components/sidebar/localUnread';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';

import { peerInboxHasNew } from './peerInboxView';
import { usePeerInbox } from './usePeerInbox';

export const PEER_INBOX_ROUTE = '/messages';

export function PeerInboxBell() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { snapshot } = usePeerInbox();
  const open = pathname === PEER_INBOX_ROUTE;
  const incoming = snapshot?.contacts.some(contact => contact.relation === 'incoming');
  const unread = !open && peerInboxHasNew(snapshot);
  const items = new Map<string, string | null>();
  if (unread && snapshot?.settings) {
    const ids = snapshot.messages.map(message => message.id);
    items.set('peer', !incoming && ids.length >= snapshot.settings.unseen && ids.every(Boolean)
      ? JSON.stringify([snapshot.settings.seenAt, snapshot.settings.unseen, ids]) : null);
  }
  const hidden = useLocalUnreadSource(items);
  if (!snapshot?.available) return null;
  const hasNew = unread && !hidden.has('peer');
  const label = t('peerInbox.title');
  return (
    <ChromeIconButton
      aria-label={label}
      aria-pressed={open}
      aria-description={hasNew ? t('peerInbox.bell.new') : undefined}
      tooltip={label}
      tooltipSide="bottom"
      data-peer-inbox-bell=""
      onClick={() => (open ? navigate(-1) : navigate(PEER_INBOX_ROUTE))}
      className="relative shrink-0 aria-pressed:text-[var(--text-primary)] aria-pressed:[--button-face-bg:var(--surface-hover)]"
    >
      <Bell size={15} aria-hidden="true" />
      {hasNew && (
        <span aria-hidden="true" className="pointer-events-none absolute right-1 top-1 flex">
          <AttentionDot tone="info" />
        </span>
      )}
    </ChromeIconButton>
  );
}
