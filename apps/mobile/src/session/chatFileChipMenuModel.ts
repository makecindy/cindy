import { i18n } from '@/i18n';
import type { ChatFilePathTarget } from '@/session/chatFilePathContext';
import { pathDisplayName } from '@/session/chatPathCandidate';
import { lacksInlinePreview } from '@/session/pdfSystemOpen';

export type ChatFileChipMenuActionKey =
  | 'open'
  | 'revealInBrowser'
  | 'sendToSession'
  | 'copyPath'
  | 'share';

export interface ChatFileChipMenuRow {
  key: ChatFileChipMenuActionKey;
  label: string;
}

export function chatFileChipMenuTitle(target: ChatFilePathTarget): string {
  const source = target.relPath ?? target.absPath;
  return pathDisplayName(source) || source;
}

export function chatFileChipMenuRows(target: ChatFilePathTarget, platformOs: string): ChatFileChipMenuRow[] {
  if (target.kind === 'directory') {
    return [
      { key: 'open', label: i18n.t('composer.attachments.fileMenu.openBrowser') },
      { key: 'sendToSession', label: i18n.t('composer.attachments.fileMenu.sendToSession') },
      { key: 'copyPath', label: i18n.t('composer.attachments.fileMenu.copyPath') },
    ];
  }
  return [
    ...(lacksInlinePreview(target.absPath, platformOs)
      ? []
      : [{ key: 'open', label: i18n.t('composer.attachments.fileMenu.quickPreview') } as const]),
    ...(target.relPath !== null
      ? [{ key: 'revealInBrowser', label: i18n.t('composer.attachments.fileMenu.revealInBrowser') } as const]
      : []),
    { key: 'sendToSession', label: i18n.t('composer.attachments.fileMenu.sendToSession') },
    { key: 'copyPath', label: i18n.t('composer.attachments.fileMenu.copyPath') },
    { key: 'share', label: i18n.t('composer.attachments.fileMenu.share') },
  ];
}
