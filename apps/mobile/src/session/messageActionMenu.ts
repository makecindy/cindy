import { i18n } from '@/i18n';

export type MobileMessageMenuActionId = 'side-chat' | 'add-to-chat' | 'copy-link' | 'edit' | 'rewind' | 'delete';

export interface MobileMessageMenuItem {
  id: MobileMessageMenuActionId;
  label: string;
  image: string;
  destructive?: boolean;
  separatorBefore?: boolean;
}

export function buildMobileMessageMenu(input: {
  canSideChat?: boolean;
  canAddToChat: boolean;
  canCopyLink: boolean;
  canDelete: boolean;
  canEditInMenu?: boolean;
  canRewind: boolean;
}): MobileMessageMenuItem[] {
  const items: MobileMessageMenuItem[] = [];
  if (input.canSideChat) {
    items.push({ id: 'side-chat', label: i18n.t('session.sideChat.ask'), image: 'cindy-message-square-plus' });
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
