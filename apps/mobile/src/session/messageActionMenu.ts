import { i18n } from '@/i18n';

export type MobileMessageMenuActionId = 'read-aloud' | 'stop-read-aloud' | 'side-chat' | 'return-to-main' | 'add-to-chat' | 'copy-link' | 'edit' | 'rewind' | 'delete';

export interface MobileMessageMenuItem {
  id: MobileMessageMenuActionId;
  label: string;
  image: string;
  destructive?: boolean;
  separatorBefore?: boolean;
}

export function buildMobileMessageMenu(input: {
  readAction?: 'readAloud' | 'stopReadAloud';
  canSideChat?: boolean;
  canReturnToMain?: boolean;
  canAddToChat: boolean;
  canCopyLink: boolean;
  canDelete: boolean;
  canEditInMenu?: boolean;
  canRewind: boolean;
}): MobileMessageMenuItem[] {
  const items: MobileMessageMenuItem[] = [];
  if (input.readAction) {
    const stopping = input.readAction === 'stopReadAloud';
    items.push({ id: stopping ? 'stop-read-aloud' : 'read-aloud', label: i18n.t(`message.voiceCall.${input.readAction}`), image: stopping ? 'stop.fill' : 'speaker.wave.2' });
  }
  if (input.canSideChat) {
    items.push({ id: 'side-chat', label: i18n.t('session.sideChat.ask'), image: 'cindy-message-square-plus' });
  }
  if (input.canReturnToMain) {
    items.push({ id: 'return-to-main', label: i18n.t('session.sideChat.bringBack'), image: 'cindy-undo-2' });
  }
  if (input.canAddToChat) {
    items.push({ id: 'add-to-chat', label: i18n.t('session.messageMenu.addToChat'), image: 'cindy-message-square-plus' });
  }
  if (input.canCopyLink) {
    items.push({ id: 'copy-link', label: i18n.t('session.messageMenu.copyLink'), image: 'cindy-link-2' });
  }
  if (input.canEditInMenu) {
    items.push({ id: 'edit', label: i18n.t('message.renderer.controlEdit'), image: 'cindy-pencil' });
  }
  if (input.canRewind) items.push({ id: 'rewind', label: i18n.t('session.messageMenu.rewind'), image: 'cindy-undo-2' });
  if (input.canDelete) {
    items.push({
      id: 'delete',
      label: i18n.t('session.messageMenu.deleteOne'),
      image: 'cindy-trash-2',
      destructive: true,
      separatorBefore: items.length > 0,
    });
  }
  return items;
}
